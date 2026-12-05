import { z } from 'zod';
import type { Principal } from '../auth.js';
import { Dashboards, type PlatformServices } from '../dashboards/service.js';
import { splitBlocks, validateDashboard } from '../dashboards/validate.js';
import { UserError } from '../errors.js';
import { PARAM_TYPES, type ParamDef, type ParamType } from '../params.js';
import { parseCondition } from '../shared/template.js';
import type { SqlDialect } from '../sql-guard.js';
import { dialectOf, Workspace } from '../workspace.js';
import type { Conversations } from './conversations.js';

/**
 * Pins a table or chart of an analysis answer to a dashboard: its query
 * becomes a dataset (with the answer's columns, conditions, order and
 * limit), and a block that draws it is added to the dashboard's draft.
 */

export const PinSchema = z.object({
  dashboard: z.string().min(1).max(60),
  tab: z.string().max(60).optional(),
  visual: z.object({
    evidence: z.string().regex(/^E\d{1,4}$/),
    kind: z.enum(['table', 'bar', 'line']),
    title: z.string().min(1).max(200),
    x: z.string().max(120).default(''),
    y: z.array(z.string().max(120)).max(6).default([]),
    columns: z.array(z.string().max(120)).max(8).default([]),
    where: z.array(z.string().max(160)).max(3).default([]),
    sort_by: z.string().max(120).default(''),
    order: z.enum(['desc', 'asc']).default('desc'),
    limit: z.number().int().min(0).max(200).default(0),
  }),
});
export type PinInput = z.infer<typeof PinSchema>;

/** The SQL dialect of the connection the query runs on: ClickHouse, PostgreSQL, MySQL, or DuckDB for imported files. */
export type Dialect = SqlDialect;

/** Dialects that quote names with "…" and double a quote inside a text (standard SQL). */
const standard = (dialect: Dialect) => dialect === 'duckdb' || dialect === 'postgres';

/** A column name quoted for the dialect: `name` in ClickHouse and MySQL, "name" in DuckDB and PostgreSQL. */
function ident(name: string, dialect: Dialect): string {
  return standard(dialect) ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``;
}

/** A text value: ClickHouse and MySQL escape with backslashes, DuckDB and PostgreSQL (standard SQL) double the quote. */
function literal(value: string, dialect: Dialect): string {
  return standard(dialect) ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** A neutral parameter type for a ClickHouse placeholder type, or null when there is none. */
export function paramTypeOf(clickhouse: string): { type: ParamType; nullable: boolean } | null {
  let t = clickhouse.trim();
  let nullable = false;
  const inner = /^Nullable\((.+)\)$/i.exec(t);
  if (inner) {
    nullable = true;
    t = inner[1]!.trim();
  }
  const array = /^Array\((.+)\)$/i.exec(t);
  const base = (array ? array[1]! : t).trim();
  let type: ParamType | null = null;
  if (/^(Date|Date32)$/i.test(base)) type = 'date';
  else if (/^DateTime(64)?(\(.*\))?$/i.test(base)) type = 'datetime';
  else if (/^(LowCardinality\()?(String|FixedString\(\d+\))\)?$/i.test(base)) type = 'string';
  else if (/^U?Int(8|16|32|64|128|256)$/i.test(base)) type = 'int';
  else if (/^(Float(32|64)|Decimal.*)$/i.test(base)) type = 'float';
  else if (/^Bool(ean)?$/i.test(base)) type = 'bool';
  if (!type) return null;
  if (array) {
    if (type === 'string' || type === 'int' || type === 'float') return { type: `${type}[]` as ParamType, nullable };
    return null;
  }
  return PARAM_TYPES.includes(type) ? { type, nullable } : null;
}

/** The columns the pinned query returns: the visual's, or all of the evidence's. */
function pinnedColumns(v: PinInput['visual']): string[] {
  return v.kind === 'table' ? v.columns : [v.x, ...v.y].filter(Boolean);
}

/** The query with the visual's columns, conditions, order and limit around it, in the connection's dialect. */
export function wrapQuery(sql: string, v: PinInput['visual'], dialect: Dialect = 'clickhouse'): string {
  const q = (name: string) => ident(name, dialect);
  const columns = pinnedColumns(v);
  const select = columns.length ? columns.map(q).join(', ') : '*';
  const conditions = v.where.map((w) => {
    const c = parseCondition(w);
    if (!c) throw new UserError(`"${w}" is not a condition.`);
    const op = c.op === '==' ? '=' : c.op;
    const right = c.right.kind === 'path' ? q(c.right.value[0] ?? '') : c.right.kind === 'number' ? String(c.right.value) : literal(String(c.right.value), dialect);
    return `${q(c.left[0] ?? '')} ${op} ${right}`;
  });
  const body = sql.trim().replace(/;\s*$/, '');
  return [
    `SELECT ${select}`,
    `FROM (\n${body}\n) AS pinned`,
    conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    v.sort_by ? `ORDER BY ${q(v.sort_by)} ${v.order === 'asc' ? 'ASC' : 'DESC'}` : '',
    v.limit ? `LIMIT ${v.limit}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function slug(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'chart'
  );
}

export async function pinVisual(services: PlatformServices, who: Principal, conversations: Conversations, conversationId: string, input: PinInput) {
  const v = input.visual;
  const evidence = await conversations.evidence(conversationId, v.evidence);
  const known = new Set(evidence.columns.map((c) => c.name));
  for (const col of [...(v.kind === 'table' ? v.columns : [v.x, ...v.y]), v.sort_by].filter(Boolean)) {
    if (!known.has(col)) throw new UserError(`${v.evidence} has no column "${col}".`, 'invalid', 'pin.no_column', { p1: v.evidence, p2: col });
  }
  if (v.kind !== 'table' && (!v.x || !v.y.length)) throw new UserError('A chart needs its x and y columns.', 'invalid', 'pin.chart_columns');

  const ws = new Workspace(services, who);
  const boards = new Dashboards(services, who);
  const draft = await boards.get(input.dashboard, 'draft');
  if (!draft.can_edit) throw new UserError(`You cannot edit "${input.dashboard}".`, 'forbidden', 'dashboard.cannot_edit', { p1: input.dashboard });

  // The query behind the evidence, and its parameters with the values the analysis used.
  const used = (evidence.input['params'] && typeof evidence.input['params'] === 'object' ? evidence.input['params'] : {}) as Record<string, unknown>;
  let sql: string;
  let parameters: ParamDef[];
  let connection: string | undefined;
  if (evidence.tool === 'run_dataset') {
    const name = String(evidence.input['name'] ?? '');
    const ds = await ws.datasetDetail(name).catch(() => null);
    if (!ds) throw new UserError(`The dataset "${name}" no longer exists.`, 'not_found', 'pin.no_dataset', { p1: name });
    sql = ds.sql;
    connection = ds.connection;
    parameters = (ds.parameters as ParamDef[]).map((p) => (Object.hasOwn(used, p.name) ? { ...p, default: used[p.name] as ParamDef['default'] } : p));
  } else {
    sql = String(evidence.input['sql'] ?? '');
    connection = typeof evidence.input['connection'] === 'string' ? evidence.input['connection'] : undefined;
    parameters = [];
    for (const m of sql.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^}]+?)\s*\}/g)) {
      const name = m[1]!;
      if (parameters.some((p) => p.name === name)) continue;
      const t = paramTypeOf(m[2]!);
      if (!t) {
        throw new UserError(`The query has a parameter of a type that cannot be kept ({${name}:${m[2]}}). Ask the assistant to save it as a dataset.`, 'invalid', 'pin.param_type', {
          p1: name,
        });
      }
      parameters.push({ name, type: t.type, default: ((Object.hasOwn(used, name) ? used[name] : null) ?? null) as ParamDef['default'], ...(t.nullable ? { required: false } : {}) });
    }
  }

  // The dialect of the connection the query runs on: column names and texts are quoted its way.
  const conns = await services.db.query<{ name: string; kind: string }>('SELECT name, kind FROM connections WHERE team_id = $1', [who.teamId]);
  const conn = connection ? conns.find((c) => c.name === connection) : conns.length === 1 ? conns[0] : undefined;
  const dialect: Dialect = dialectOf(conn?.kind ?? 'clickhouse');

  // A new dataset for this pin: the same query, shaped like the visual.
  const base = `pin_${slug(v.title)}`;
  const taken = new Set((await ws.listDatasets()).datasets.map((d) => d.name));
  let datasetName = base;
  for (let i = 2; taken.has(datasetName); i++) datasetName = `${base}_${i}`;

  // A block that draws it, at the end of the tab (or of the page).
  const doc = draft.doc;
  const tabs = doc.tabs ?? [];
  const tab = tabs.length ? (tabs.some((t) => t.id === input.tab) ? input.tab! : tabs[0]!.id) : undefined;
  const blocks = splitBlocks(doc.html);
  const names = new Set(blocks.map((b) => b.name));
  let block = v.title.slice(0, 60);
  for (let i = 2; names.has(block); i++) block = `${v.title.slice(0, 55)} (${i})`;
  const sources = Object.keys(doc.data ?? {});
  let source = datasetName.slice(0, 40);
  for (let i = 2; sources.includes(source); i++) source = `${datasetName.slice(0, 36)}_${i}`;
  const component =
    v.kind === 'table'
      ? `<pt-table data="${attr(source)}" title="${attr(v.title)}" dense></pt-table>`
      : v.kind === 'bar'
        ? `<pt-bar-chart data="${attr(source)}" title="${attr(v.title)}" x="${attr(v.x)}" y="${attr(v.y.join(','))}" orientation="horizontal"></pt-bar-chart>`
        : `<pt-line-chart data="${attr(source)}" title="${attr(v.title)}" x="${attr(v.x)}" y="${attr(v.y.join(','))}"></pt-line-chart>`;
  const html = `<section data-block="${attr(block)}" data-width="full"${tab ? ` data-tab="${attr(tab)}"` : ''}>\n  ${component}\n</section>`;
  const params = Object.fromEntries(parameters.map((p) => [p.name, p.default ?? null]));
  const after = [...blocks].reverse().find((b) => !tab || doc.html.slice(b.start, b.end).includes(`data-tab="${tab}"`)) ?? blocks.at(-1);
  if (!after) throw new UserError('The dashboard has no blocks to add to.');
  const entry = { dataset: datasetName, label: v.title, params };

  // The draft with the block is checked before anything is saved, with the dataset as it will be.
  const chosen = pinnedColumns(v);
  const columns = chosen.length ? evidence.columns.filter((c) => chosen.includes(c.name)) : evidence.columns;
  const ctx = await boards.context();
  ctx.datasets.set(datasetName, { columns, parameters });
  const check = validateDashboard(
    { ...doc, html: `${doc.html.slice(0, after.end)}\n${html}\n${doc.html.slice(after.end)}`, data: { ...(doc.data ?? {}), [source]: entry } },
    ctx,
  );
  if (!check.ok) {
    throw new UserError(`This cannot be pinned to "${input.dashboard}": ${check.errors.join(' ')}`, 'invalid', 'pin.invalid', {
      p1: input.dashboard,
      p2: check.errors.join(' '),
    });
  }

  await ws.saveDataset({
    name: datasetName,
    description: `Pinned from an analysis: ${v.title}.`,
    ...(connection ? { connection } : {}),
    sql: wrapQuery(sql, v, dialect),
    parameters,
  });
  try {
    const saved = await boards.editBlock({
      name: input.dashboard,
      action: 'insert_after',
      block: after.name,
      html,
      data: { [source]: entry },
      source: 'web',
      baseVersion: draft.version.number,
    });
    return { dashboard: input.dashboard, version: saved.version, from: draft.version.number, block, dataset: datasetName };
  } catch (err) {
    // The block was not added (for example, someone saved the draft meanwhile): its dataset goes too.
    await services.db
      .query('DELETE FROM datasets WHERE team_id = $1 AND name = $2 AND NOT EXISTS (SELECT 1 FROM query_log WHERE dataset_id = datasets.id)', [who.teamId, datasetName])
      .catch((e: unknown) => console.error('[pin] could not remove the dataset of a pin that failed', e));
    throw err;
  }
}
