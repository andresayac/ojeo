import { randomUUID } from 'node:crypto';
import { DEFAULT_CURRENCY } from './shared/template.js';
import type { Db } from './db.js';
import type { ConnectionRow } from './admin.js';
import type { Principal } from './auth.js';
import type { ConnectorPool } from './connectors/pool.js';
import type { FileStore } from './connectors/files.js';
import { RESULT_BYTES, type QueryResult } from './connectors/types.js';
import { UserError } from './errors.js';
import { listGuides } from './guides.js';
import { checkParamDefs, resolveParams, type ParamDef } from './params.js';
import type { DatasetInfo } from './dashboards/validate.js';
import { cached, MemoryResults, RESULT_TTL_MS, type CachedResult, type ResultCache } from './results.js';
import { metrics } from './metrics.js';
import { accessOf, canQuery, type PersonAccess } from './connection-access.js';
import { filesConnection } from './imports.js';
import type { ColumnInfo } from './connectors/types.js';
import { checkFileSql, checkMysqlSql, checkPostgresSql, checkReadOnlySql, findAppRefs, findDatasetRefs, findPlaceholders, type AppRef, type SqlDialect } from './sql-guard.js';
import { appTable, appTableName } from './apps/tables.js';
import { pluginKind } from './connectors/kinds.js';

/** The SQL dialect of a kind of connection: imported files are read with DuckDB; a plugin's kind says whose it follows. */
export function dialectOf(kind: string): SqlDialect {
  const added = pluginKind(kind);
  if (added) return added.sql;
  return kind === 'files' ? 'duckdb' : kind === 'postgres' ? 'postgres' : kind === 'mysql' ? 'mysql' : 'clickhouse';
}

/** How a connection's SQL is named to the assistant: a plugin's kind by its own name, with how it differs. */
function dialectName(kind: string): string {
  const added = pluginKind(kind);
  if (!added) return DIALECT_NAMES[dialectOf(kind)];
  return `${added.title} (checked as ${DIALECT_NAMES[added.sql]})${added.notes ? `. ${added.notes}` : ''}`;
}

/** How a connection's SQL is named to the assistant. */
const DIALECT_NAMES: Record<SqlDialect, string> = {
  clickhouse: 'ClickHouse',
  duckdb: 'DuckDB (files the team imported)',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
};

/** The read-only checks of a connection's own SQL dialect. */
function checkSqlFor(conn: { kind: string; databases: string[] }, sql: string): string {
  switch (dialectOf(conn.kind)) {
    case 'duckdb':
      return checkFileSql(sql);
    case 'postgres':
      return checkPostgresSql(sql, conn.databases);
    case 'mysql':
      return checkMysqlSql(sql, conn.databases);
    default:
      return checkReadOnlySql(sql, conn.databases);
  }
}

/**
 * The operations a person (or an AI acting for them) can perform inside their
 * active team. The MCP server calls these today; the web interface and the
 * built-in chat will call the same ones. Messages are written for the model.
 */

export interface Services {
  db: Db;
  pool: ConnectorPool;
  /** Where the tables of files teams import live. */
  files?: FileStore | undefined;
  /**
   * Where dashboard results are kept between requests. Without it, in this
   * process's memory, as with the embedded database (see runtime.ts).
   */
  results?: ResultCache | undefined;
  /** The installation's regional settings, for teams that set none. */
  currency?: string | undefined;
  timeZone?: string | undefined;
  locale?: string | undefined;
}

/** Where a team works: the currency of its money, its "today" and how its numbers and dates read. */
export interface Region {
  currency: string;
  timeZone: string;
  locale: string;
}

/** A team's regional settings: its own, or the installation's. */
export async function teamRegion(s: Services, teamId: string): Promise<Region> {
  const rows = await s.db.query<{ currency: string | null; time_zone: string | null; locale: string | null }>(
    'SELECT currency, time_zone, locale FROM teams WHERE id = $1',
    [teamId],
  );
  const r = rows[0];
  return {
    currency: r?.currency ?? s.currency ?? DEFAULT_CURRENCY,
    timeZone: r?.time_zone ?? s.timeZone ?? 'UTC',
    locale: r?.locale ?? s.locale ?? 'en-US',
  };
}

/** Characters of a dataset's description in a list of datasets: enough to choose one. */
const BRIEF_DESCRIPTION = 200;

/** A dataset's description in a list: its start, cut at a word, on one line. */
export function briefDescription(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= BRIEF_DESCRIPTION) return flat;
  const cut = flat.slice(0, BRIEF_DESCRIPTION);
  const space = cut.lastIndexOf(' ');
  return `${(space > BRIEF_DESCRIPTION * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

/**
 * The database and table a person or the model named. A table may come as it
 * is written in SQL, database.table, quoted or not: the database part is taken
 * when it is one of the connection's, and a database given twice is given once.
 */
export function splitTableName(databases: readonly string[], database: string | undefined, table: string): { database: string | undefined; table: string } {
  const unquote = (s: string) => s.trim().replace(/^[`"](.*)[`"]$/, '$1');
  const name = table.trim();
  const dot = /^([`"]?)([^`".]+)\1\.(.+)$/.exec(name);
  if (dot) {
    const db = dot[2]!;
    if (databases.includes(db) && (database === undefined || database === db)) return { database: db, table: unquote(dot[3]!) };
  }
  return { database, table: unquote(name) };
}

export const TOOL_ROW_LIMIT = { default: 200, max: 2_000 };
/** Rows a dashboard data source may load. */
export const RENDER_ROW_LIMIT = 5_000;
/** Dashboard data of the processes whose services keep it nowhere else. */
const processResults = new MemoryResults();

/**
 * One query that several requests wait for. It is cancelled only when every
 * request that waits for it has gone, so one viewer closing the page does not
 * cancel it for the others.
 */
class SharedRun<T> {
  readonly #controller = new AbortController();
  #waiting = 0;
  #promise: Promise<T> | undefined;

  constructor(readonly run: () => Promise<T>) {}

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  join(signal?: AbortSignal): Promise<T> {
    this.#promise ??= this.run();
    if (signal?.aborted) return Promise.reject(new UserError('The query was cancelled.'));
    this.#waiting += 1;
    const leave = () => {
      this.#waiting -= 1;
      if (this.#waiting === 0) this.#controller.abort();
    };
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        leave();
        reject(new UserError('The query was cancelled.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#promise!.then(
        (value) => {
          signal?.removeEventListener('abort', onAbort);
          this.#waiting -= 1;
          resolve(value);
        },
        (err: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          this.#waiting -= 1;
          reject(err);
        },
      );
    });
  }
}

/** Dashboard queries running now in this process, by cache key. */
const inFlight = new Map<string, SharedRun<CachedResult>>();
export const DATASET_NAME = /^[a-z][a-z0-9_]{0,62}$/;
/**
 * Characters a query result may take in a tool's answer, whole. It stays
 * under what the assistant passes on to the model (60,000), with room for
 * the evidence number and a dataset's parameters.
 */
const MAX_RESULT_CHARS = 50_000;

interface DatasetRow {
  id: string;
  name: string;
  description: string;
  sql: string;
  parameters: ParamDef[];
  columns: { name: string; type: string }[];
  connection_id: string;
  connection_name: string;
  version: number;
  updated_at: Date | string;
  certified_at: Date | string | null;
  certified_by_name: string | null;
  bases: string[];
}

/** One saved version of a dataset, as it runs. */
interface DatasetVersionRow {
  id: string;
  name: string;
  version: number;
  sql: string;
  parameters: ParamDef[];
  /** Null when the connection was deleted (only possible for a version no published dashboard reads). */
  connection_id: string | null;
  connection_name: string | null;
  connection_at: Date | string | null;
  /** How long its results are served, as a team lead chose it; null: the platform's default. */
  cache_seconds: number | null;
}

/** The version of a dataset that a published dashboard was published with. */
export interface DatasetPin {
  id: string;
  version: number;
}

/** Per dataset name a published page reads, the version it was published with. */
export type DatasetPins = Record<string, DatasetPin>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pin of one dataset, if the published version has one. Names come from the page: only own entries count, never Object's. */
export function pinOf(pins: DatasetPins | null | undefined, name: string): DatasetPin | undefined {
  if (!pins || typeof pins !== 'object' || !Object.hasOwn(pins, name)) return undefined;
  const pin = pins[name];
  return pin && typeof pin.id === 'string' && UUID.test(pin.id) && Number.isInteger(pin.version) ? { id: pin.id, version: pin.version } : undefined;
}

/** How many datasets deep one can be built on others ({{dataset:name}} in its SQL). */
export const MAX_BASE_DEPTH = 5;

/** A version of a dataset another is built on, as it runs: what a cache key and a published dashboard's pins name. */
interface BaseVersion {
  id: string;
  name: string;
  version: number;
}

/** Rows a dataset of another connection gives at most to a dataset that combines it. */
export const COMBINE_ROW_LIMIT = 50_000;

/**
 * A dataset of another connection that a dataset on the connection of
 * imported files combines: it runs on its own connection, with its own
 * credential for this person, and its rows are a table of the query.
 */
interface ExternalBase extends BaseVersion {
  /** Its own parameters: the combining dataset's values of the same names go to it. */
  parameters: ParamDef[];
  /** The table its rows are in, in the query. */
  table: string;
  /** The credential it runs with for this person: part of the cache key of what combines it. */
  credential: string;
  pin: DatasetPin | undefined;
}

/** A query with the datasets it is built on written in, as it runs. */
interface Built {
  sql: string;
  /** Its bases' parameters, each with its base's default: bound at that default unless the query declares one of the same name. */
  inherited: ParamDef[];
  /** Every dataset version it is built on, however far down. */
  bases: BaseVersion[];
  /** Datasets of other connections it combines, as tables (only on the connection of imported files). */
  external: ExternalBase[];
  /** Tools of the team's applications it reads, as tables (only on the connection of imported files). */
  apps: AppTableRef[];
}

/** A tool of one of the team's applications a query reads, and the table its rows go in. */
type AppTableRef = Omit<AppRef, 'start' | 'end'> & { table: string };

/** Results of a dataset that reads an application are kept this long unless a lead chooses: dashboards with it stay live. */
export const APP_RESULT_TTL_MS = 30_000;

/** The parameters a query's application tools take their arguments from. */
const appParams = (apps: readonly AppTableRef[]) => apps.flatMap((a) => Object.values(a.args).flatMap((v) => ('param' in v ? [{ name: v.param, type: v.type }] : [])));

/** A dataset version ready to run: its connection, the credential it runs with, and its query with its bases written in. */
interface Prepared {
  ds: DatasetVersionRow;
  conn: ConnectionRow;
  /** The person's area's database user, or null for the team's. */
  access: PersonAccess | null;
  built: Built;
  /** The versions a published dashboard was published with, for the datasets it combines. */
  pins: DatasetPins | null | undefined;
}

/**
 * Values to bind for a dataset: its own parameters from what was given, and
 * its bases' parameters that it does not declare at their defaults. A
 * parameter it declares with a base's name sends its value to the base too.
 */
function bindValues(own: readonly ParamDef[], inherited: readonly ParamDef[], given: Record<string, unknown>): Record<string, unknown> {
  const names = new Set(own.map((p) => p.name));
  return { ...resolveParams(inherited.filter((p) => !names.has(p.name)), {}), ...resolveParams(own, given) };
}

/** A query as it is stored when it is built on others: as written, without a final ";". */
function asWritten(sql: string): string {
  return sql.trim().replace(/;\s*$/, '').trim();
}

/** In a dataset upsert: the stored row has the same query, parameters and connection as the one being saved. */
const SAME_QUERY = 'datasets.sql = EXCLUDED.sql AND datasets.connection_id = EXCLUDED.connection_id AND datasets.parameters = EXCLUDED.parameters';

export interface QueryOutput {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  row_count: number;
  truncated: boolean;
  elapsed_ms: number;
  note?: string;
}

function clampRows(requested: number | undefined, connectionMax: number): number {
  const max = Math.min(TOOL_ROW_LIMIT.max, connectionMax);
  return Math.max(1, Math.min(requested ?? TOOL_ROW_LIMIT.default, max));
}

/**
 * Keeps a result small enough for a model's context: whole rows, as many as
 * fit in a character budget, so the answer stays valid JSON that says it was
 * cut (truncated and a note) instead of being cut in the middle of a row.
 */
export function toOutput(result: QueryResult, budget = MAX_RESULT_CHARS): QueryOutput {
  const out: QueryOutput = {
    columns: result.columns.map(({ name, type }) => ({ name, type })),
    rows: result.rows,
    row_count: result.rows.length,
    truncated: result.truncated,
    elapsed_ms: result.elapsedMs,
  };
  // Room for the rows: the budget less everything else in the answer (and its note).
  let room = budget - JSON.stringify({ ...out, rows: [], note: CUT_NOTE }).length;
  let keep = 0;
  for (const row of result.rows) {
    const size = JSON.stringify(row).length + 1;
    if (size > room) break;
    room -= size;
    keep += 1;
  }
  if (keep < result.rows.length) {
    out.rows = result.rows.slice(0, keep);
    out.row_count = keep;
    out.truncated = true;
    out.note = keep ? CUT_NOTE : 'Not even one row fits in the answer: select fewer or shorter columns.';
  } else if (result.truncated) {
    out.note = 'There are more rows. Aggregate or filter instead of paging through raw rows.';
  }
  return out;
}

const CUT_NOTE = 'Rows were cut to keep the answer small. Aggregate, filter or select fewer columns.';

export class Workspace {
  readonly #s: Services;
  readonly who: Principal;

  constructor(services: Services, who: Principal) {
    this.#s = services;
    this.who = who;
  }

  async #connections(): Promise<ConnectionRow[]> {
    return this.#s.db.query<ConnectionRow>('SELECT * FROM connections WHERE team_id = $1 ORDER BY name', [this.who.teamId]);
  }

  async #connection(name?: string): Promise<ConnectionRow> {
    const all = await this.#connections();
    if (!all.length) {
      throw new UserError('Your team has no database connections yet. Ask your team lead to add one.');
    }
    const names = all.map((c) => `"${c.name}"`).join(', ');
    let conn: ConnectionRow | undefined;
    if (name) {
      conn = all.find((c) => c.name === name);
      if (!conn) throw new UserError(`There is no connection named "${name}" in your team. Available: ${names}.`);
    } else if (all.length === 1) {
      conn = all[0];
    } else {
      throw new UserError(`Your team has several connections (${names}). Say which one with "connection".`);
    }
    if (!conn!.databases.length) {
      throw new UserError(`Connection "${conn!.name}" has no databases enabled yet. Ask your team lead to choose them.`);
    }
    return conn!;
  }

  #database(conn: ConnectionRow, database?: string): string {
    if (database) {
      if (!conn.databases.includes(database)) {
        throw new UserError(
          `This team can only read the databases ${conn.databases.map((d) => `"${d}"`).join(', ')} on "${conn.name}". "${database}" is not one of them.`,
        );
      }
      return database;
    }
    if (conn.databases.length === 1) return conn.databases[0]!;
    throw new UserError(`Say which database: ${conn.databases.map((d) => `"${d}"`).join(', ')}.`);
  }

  async #logged<T extends QueryResult>(
    entry: { connectionId: string; datasetId?: string; source: string; sql: string; params?: Record<string, unknown> },
    run: () => Promise<T>,
  ): Promise<T> {
    const started = performance.now();
    let result: T | undefined;
    let error: string | undefined;
    try {
      result = await run();
      return result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const seconds = (performance.now() - started) / 1000;
      metrics.queries.inc({ source: entry.source, outcome: error ? 'error' : 'ok' });
      metrics.querySeconds.observe({ source: entry.source }, seconds);
      await this.#s.db
        .query(
          `INSERT INTO query_log (team_id, user_id, connection_id, dataset_id, source, sql, params, row_count, duration_ms, error)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            this.who.teamId,
            this.who.userId,
            entry.connectionId,
            entry.datasetId ?? null,
            entry.source,
            entry.sql,
            entry.params ? JSON.stringify(entry.params) : null,
            result ? result.rows.length : null,
            Math.round(performance.now() - started),
            error ? error.slice(0, 2000) : null,
          ],
        )
        .catch((err: unknown) => console.error('[query_log]', err));
    }
  }

  async info() {
    // A connection the person's area has no access to is not offered.
    const conns = [];
    for (const c of await this.#connections()) if (await canQuery(this.#s.db, c, this.who.userId)) conns.push(c);
    const datasets = await this.#s.db.query<{ name: string; certified: boolean; description: string }>(
      'SELECT name, certified_at IS NOT NULL AS certified, description FROM datasets WHERE team_id = $1 ORDER BY (certified_at IS NULL), name',
      [this.who.teamId],
    );
    return {
      you: { name: this.who.userName, email: this.who.email, role: this.who.role },
      team: { name: this.who.teamName, id: `${this.who.organizationSlug}/${this.who.teamSlug}` },
      can_save_datasets: this.who.role !== 'viewer',
      connections: conns.map((c) => ({
        name: c.name,
        kind: c.kind,
        // Placeholders are {name:Type} in every dialect.
        sql_dialect: dialectName(c.kind),
        databases: c.databases,
        query_timeout_s: Math.round(c.settings.timeoutMs / 1000),
      })),
      // In short, as list_datasets gives them: one in full comes by name.
      datasets: datasets.map((d) => ({ ...d, description: briefDescription(d.description) })),
      guides: await listGuides(this.#s.db, this.who.teamId),
      // The tools of the team's applications a dataset may read as a table ({{app:application.tool}}): those enabled as read.
      ...(await (async () => {
        const rows = await this.#s.db.query<{ app: string; about: string; tool: string; description: string }>(
          `SELECT a.name AS app, a.description AS about, t.name AS tool, t.description
             FROM apps a JOIN app_tools t ON t.app_id = a.id
            WHERE a.team_id = $1 AND t.class = 'read' AND t.approved_hash = t.hash
            ORDER BY a.name, t.name`,
          [this.who.teamId],
        );
        if (!rows.length) return {};
        const apps = new Map<string, { name: string; description: string; read_tools: { name: string; description: string }[] }>();
        for (const r of rows) {
          const app = apps.get(r.app) ?? { name: r.app, description: r.about, read_tools: [] };
          app.read_tools.push({ name: r.tool, description: briefDescription(r.description) });
          apps.set(r.app, app);
        }
        return { applications: [...apps.values()] };
      })()),
      ...(await (async () => {
        const region = await teamRegion(this.#s, this.who.teamId);
        return { currency: region.currency, time_zone: region.timeZone, locale: region.locale };
      })()),
    };
  }

  async listTables(input: { connection?: string; database?: string }) {
    const conn = await this.#connection(input.connection);
    const databases = input.database ? [this.#database(conn, input.database)] : conn.databases;
    const tables = await (await this.#connector(conn)).listTables(databases);
    return { connection: conn.name, tables };
  }

  async describeTable(input: { connection?: string; database?: string; table: string; sample_rows?: number }) {
    const conn = await this.#connection(input.connection);
    const named = splitTableName(conn.databases, input.database, input.table);
    const database = this.#database(conn, named.database);
    const table = named.table;
    const connector = await this.#connector(conn);
    const columns = await connector.describeTable(database, table);
    if (!columns.length) {
      throw new UserError(`Table "${database}.${table}" was not found. Use list_tables to see the available tables.`);
    }
    const n = Math.max(0, Math.min(input.sample_rows ?? 5, 20));
    // Sample rows are cut to size like any query result: wide or long values would fill the model's context.
    const sample = n > 0 ? toOutput(await connector.sampleRows(database, table, n, { maxBytes: RESULT_BYTES.tool })) : undefined;
    return {
      connection: conn.name,
      database,
      table,
      columns,
      ...(sample
        ? { sample_rows: sample.rows, ...(sample.truncated && sample.rows.length < n ? { sample_note: 'Some sample rows were left out to keep the answer small.' } : {}) }
        : {}),
    };
  }

  async runQuery(
    input: { connection?: string; sql: string; params?: Record<string, unknown>; max_rows?: number },
    signal?: AbortSignal,
  ): Promise<QueryOutput> {
    const conn = await this.#connection(input.connection ?? (await this.#baseConnection(input.sql)));
    // A saved dataset it selects from ({{dataset:name}}) runs inside it, its parameters at their defaults unless params name them.
    const built = await this.#expand(input.sql, dialectOf(conn.kind), conn.id, null, [], conn.kind === 'files');
    const sql = checkSqlFor(conn, built.sql);
    const given = input.params ?? {};
    const params = built.inherited.length ? { ...resolveParams(built.inherited.filter((p) => !Object.hasOwn(given, p.name)), {}), ...given } : input.params;
    const tables = built.external.length ? await this.#combined(built.external, given, null, signal) : undefined;
    const maxRows = clampRows(input.max_rows, conn.settings.maxRows);
    const connector = await this.#connector(conn);
    const result = await this.#logged(
      { connectionId: conn.id, source: 'run_query', sql, ...(params ? { params } : {}) },
      () =>
        connector.query(sql, {
          maxRows,
          maxBytes: RESULT_BYTES.tool,
          timeoutMs: conn.settings.timeoutMs,
          ...(params ? { params } : {}),
          ...(tables ? { tables } : {}),
          ...(signal ? { signal } : {}),
        }),
    );
    return toOutput(result);
  }

  /**
   * The team's datasets. The SQL comes only for the one asked for by name:
   * every dataset's SQL at once is long and rarely needed.
   */
  /**
   * The team's datasets, certified ones first (a team lead checked their
   * rules), in short: a team's list grows long, and every read of it goes into
   * the model's context. With a name, that one dataset in full.
   */
  async listDatasets(input: { name?: string | undefined } = {}) {
    if (input.name) return { datasets: [await this.datasetDetail(input.name)] };
    const rows = await this.#s.db.query<{ name: string; description: string; parameters: ParamDef[]; connection_name: string; certified: boolean; bases: string[] }>(
      `SELECT d.name, d.description, d.parameters, c.name AS connection_name, d.certified_at IS NOT NULL AS certified, d.bases
         FROM datasets d JOIN connections c ON c.id = d.connection_id
        WHERE d.team_id = $1 ORDER BY (d.certified_at IS NULL), d.name`,
      [this.who.teamId],
    );
    return {
      datasets: rows.map((d) => ({
        name: d.name,
        certified: d.certified,
        description: briefDescription(d.description),
        connection: d.connection_name,
        parameters: d.parameters.map((p) => p.name),
        ...(d.bases.length ? { built_on: d.bases } : {}),
      })),
      note: 'In short. Give a name to get one dataset in full: its description, parameters (types and defaults), output columns and SQL.',
    };
  }

  /** One dataset in full: who certified it, its description, parameters, output columns and SQL. */
  async datasetDetail(name: string) {
    const rows = await this.#s.db.query<DatasetRow>(
      `SELECT d.id, d.name, d.description, d.sql, d.parameters, d.columns, d.connection_id,
              c.name AS connection_name, d.version, d.updated_at, d.certified_at, u.name AS certified_by_name, d.bases
         FROM datasets d JOIN connections c ON c.id = d.connection_id LEFT JOIN users u ON u.id = d.certified_by
        WHERE d.team_id = $1 AND d.name = $2`,
      [this.who.teamId, name],
    );
    const d = rows[0];
    if (!d) {
      throw new UserError(`There is no dataset "${name}" in this team. Call list_datasets without a name to see them.`, 'not_found', 'dataset.not_found', { p1: name });
    }
    return {
      name: d.name,
      certified: d.certified_at !== null,
      ...(d.certified_at ? { certified_by: d.certified_by_name, certified_at: new Date(d.certified_at).toISOString() } : {}),
      description: d.description,
      connection: d.connection_name,
      parameters: d.parameters,
      columns: d.columns,
      sql: d.sql,
      // The datasets its SQL selects from, as {{dataset:name}}: their latest versions run inside it.
      ...(d.bases.length ? { built_on: d.bases } : {}),
      version: d.version,
      updated_at: new Date(d.updated_at).toISOString(),
    };
  }

  async saveDataset(
    input: { name: string; description?: string; connection?: string; sql: string; parameters?: ParamDef[] },
    signal?: AbortSignal,
  ) {
    if (this.who.role === 'viewer') {
      throw new UserError(
        'Your role in this team is viewer: you can read and run datasets but not create or change them. Ask your team lead for the editor role.',
      );
    }
    if (!DATASET_NAME.test(input.name)) {
      throw new UserError(
        `Invalid dataset name "${input.name}". Use lowercase letters, digits and underscores, starting with a letter (e.g. sales_by_campaign).`,
      );
    }
    const conn = await this.#connection(input.connection ?? (await this.#baseConnection(input.sql)));
    const dialect = dialectOf(conn.kind);
    // The datasets it is built on run inside it, as they are now: the whole query is what is checked and tried.
    const built = await this.#expand(input.sql, dialect, conn.id, null, [input.name], conn.kind === 'files');
    const runSql = checkSqlFor(conn, built.sql);
    const bases = [...new Set(findDatasetRefs(input.sql, dialect).map((r) => r.name))];
    // Stored as written, so a change to a base's rules reaches it, and an application's tool is called each time.
    const sql = bases.length || built.apps.length ? asWritten(input.sql) : runSql;
    const parameters = input.parameters ?? [];
    // Parameters of the datasets it combines from other connections: one declared with a name of theirs feeds them.
    const fed = new Map(built.external.flatMap((b) => b.parameters.map((p) => [p.name, p] as const)));
    // And the arguments of the application tools it reads: each names a parameter of this dataset or of one it is built on.
    for (const p of appParams(built.apps)) {
      const declared = parameters.find((d) => d.name === p.name) ?? built.inherited.find((d) => d.name === p.name);
      if (!declared) {
        throw new UserError(
          `An argument of an application's tool uses {${p.name}:${p.type}}, but "${p.name}" is not declared in parameters. Declare it with a type and a default.`,
          'invalid',
          'dataset.app_param',
          { p1: p.name, p2: p.type },
        );
      }
      // Its value goes to the tool as it is: the declaration says its type.
      if (!fed.has(p.name)) fed.set(p.name, declared);
    }
    for (const p of parameters) {
      const base = built.inherited.find((b) => b.name === p.name) ?? fed.get(p.name);
      if (base && base.type !== p.type) {
        throw new UserError(
          `Parameter "${p.name}" is ${base.type} in the dataset this one is built on. Declare it as ${base.type} too: its value goes to both.`,
          'invalid',
          'dataset.base_param_type',
          { p1: p.name, p2: base.type },
        );
      }
    }
    const own = new Set(parameters.map((p) => p.name));
    // One that only feeds a combined dataset is used there, not in this query's text.
    const written = findPlaceholders(runSql, dialect);
    // A base's parameter that only goes to an application's tool is not in the query's text either.
    const toApps = new Set(appParams(built.apps).map((p) => p.name));
    checkParamDefs(
      runSql,
      [...parameters.filter((p) => written.has(p.name) || !fed.has(p.name)), ...built.inherited.filter((p) => !own.has(p.name) && (written.has(p.name) || !toApps.has(p.name)))],
      dialect,
    );
    for (const p of parameters) {
      if (p.default === undefined && p.required !== false) {
        throw new UserError(
          `Give parameter "${p.name}" a default value (or mark it required: false with a Nullable placeholder) so the dataset can be checked and previewed.`,
        );
      }
    }
    const values = bindValues(parameters, built.inherited, {});
    const trialTables =
      built.external.length || built.apps.length
        ? [...(built.external.length ? await this.#combined(built.external, values, null, signal) : []), ...(await this.#appTables(built.apps, values))]
        : undefined;
    const before = await this.#s.db.query<{ version: number; certified: boolean }>(
      'SELECT version, certified_at IS NOT NULL AS certified FROM datasets WHERE team_id = $1 AND name = $2',
      [this.who.teamId, input.name],
    );
    const old = before[0];
    const trialConnector = await this.#connector(conn);
    const trial = await this.#logged(
      { connectionId: conn.id, source: 'save_dataset', sql: runSql, params: values },
      () =>
        trialConnector.query(runSql, {
          params: values,
          ...(trialTables ? { tables: trialTables } : {}),
          maxRows: 5,
          timeoutMs: conn.settings.timeoutMs,
          ...(signal ? { signal } : {}),
        }),
    );
    const columns = trial.columns.map(({ name, type }) => ({ name, type }));
    // A new query, parameters or connection is a new version, and certification covers one query: a new
    // version loses it. The same query keeps its version, with the columns it returns now. Compared on the
    // locked row, as the database stores it (jsonb ignores the order of keys).
    const saved = await this.#s.db.transaction(async (tx) => {
      const rows = await tx.query<{ id: string; version: number; created: boolean; certified: boolean }>(
        `INSERT INTO datasets (id, team_id, connection_id, name, description, sql, parameters, columns, created_by, updated_by, bases)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10::text[])
         ON CONFLICT (team_id, name) DO UPDATE SET
           connection_id = EXCLUDED.connection_id,
           bases = EXCLUDED.bases,
           description = EXCLUDED.description,
           sql = EXCLUDED.sql,
           parameters = EXCLUDED.parameters,
           columns = EXCLUDED.columns,
           updated_by = EXCLUDED.updated_by,
           updated_at = now(),
           version = CASE WHEN ${SAME_QUERY} THEN datasets.version ELSE datasets.version + 1 END,
           certified_at = CASE WHEN ${SAME_QUERY} THEN datasets.certified_at ELSE NULL END,
           certified_by = CASE WHEN ${SAME_QUERY} THEN datasets.certified_by ELSE NULL END
         RETURNING id, version, (xmax = 0) AS created, certified_at IS NOT NULL AS certified`,
        [
          randomUUID(),
          this.who.teamId,
          conn.id,
          input.name,
          input.description?.trim() ?? '',
          sql,
          JSON.stringify(parameters),
          JSON.stringify(columns),
          this.who.userId,
          bases,
        ],
      );
      const row = rows[0]!;
      await tx.query(
        `INSERT INTO dataset_versions (dataset_id, version, sql, parameters, columns, connection_id, created_by, bases)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[])
         ON CONFLICT (dataset_id, version) DO UPDATE SET columns = EXCLUDED.columns`,
        [row.id, row.version, sql, JSON.stringify(parameters), JSON.stringify(columns), conn.id, this.who.userId, bases],
      );
      return row;
    });
    const notes: string[] = [];
    if (old?.certified && !saved.certified) {
      notes.push('This dataset was certified by a team lead. Changing its query removed the certification: tell the person, so a lead can check it and certify it again.');
    }
    const kept = old && saved.version !== old.version ? await this.#publishedOnOlder(input.name, saved.id, saved.version) : [];
    if (kept.length) {
      const list = kept.map((t) => `"${t}"`).join(', ');
      notes.push(
        `Drafts read version ${saved.version} of this dataset now, but the published dashboards ${list} keep showing the version they were published with until a person publishes them again: tell the person.`,
      );
    }
    return {
      name: input.name,
      status: saved.created ? 'created' : 'updated',
      version: saved.version,
      certified: saved.certified,
      ...(bases.length ? { built_on: bases } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
      connection: conn.name,
      columns,
      preview_rows: trial.rows,
    };
  }

  /**
   * Titles of the published dashboards that read an older version of a
   * dataset: they show the new one only when a person publishes them again.
   */
  async #publishedOnOlder(name: string, id: string, version: number): Promise<string[]> {
    const rows = await this.#s.db.query<{ title: string }>(
      `SELECT v.doc->>'title' AS title
         FROM dashboards d JOIN dashboard_versions v ON v.dashboard_id = d.id AND v.version = d.published_version
        WHERE d.team_id = $1 AND d.archived_at IS NULL
          AND v.dataset_pins->$2::text->>'id' = $3::text
          AND (v.dataset_pins->$2::text->>'version')::int < $4
        ORDER BY title`,
      [this.who.teamId, name, id, version],
    );
    return rows.map((r) => r.title);
  }

  /** One version of a dataset: the one pinned, or else the latest. */
  #version<T>(select: string, name: string, pin?: DatasetPin): Promise<T[]> {
    return pin
      ? this.#s.db.query<T>(`${select} WHERE d.team_id = $1 AND d.id = $2::uuid AND v.version = $3`, [this.who.teamId, pin.id, pin.version])
      : this.#s.db.query<T>(`${select} WHERE d.team_id = $1 AND d.name = $2 AND v.version = d.version`, [this.who.teamId, name]);
  }

  /** A dataset as it runs: its latest version, or the version a published dashboard was published with. */
  async #datasetVersion(name: string, pin?: DatasetPin): Promise<DatasetVersionRow> {
    const rows = await this.#version<DatasetVersionRow>(
      `SELECT d.id, d.name, v.version, v.sql, v.parameters, c.id AS connection_id, c.name AS connection_name, c.updated_at AS connection_at, d.cache_seconds
         FROM datasets d
         JOIN dataset_versions v ON v.dataset_id = d.id
         LEFT JOIN connections c ON c.id = v.connection_id AND c.team_id = d.team_id`,
      name,
      pin,
    );
    const ds = rows[0];
    if (!ds) throw new UserError(`There is no dataset named "${name}" in your team. Use list_datasets.`);
    return ds;
  }

  /**
   * Where a dashboard's data source comes from, for the selection card: the
   * dataset's description, and the query and columns of the version that
   * runs. A certification covers the latest version only, so a published
   * dashboard that reads an older one does not show it. It also says how long
   * its results are kept, which is why a number may not have moved yet.
   */
  async datasetSource(name: string, pin?: DatasetPin) {
    const rows = await this.#version<{
      description: string;
      latest: number;
      version: number;
      sql: string;
      columns: { name: string; type: string }[];
      certified_at: Date | string | null;
      certified_by_name: string | null;
      cache_seconds: number | null;
      bases: string[];
    }>(
      `SELECT d.description, d.version AS latest, v.version, v.sql, v.columns, d.certified_at, u.name AS certified_by_name, d.cache_seconds, v.bases
         FROM datasets d
         JOIN dataset_versions v ON v.dataset_id = d.id
         LEFT JOIN users u ON u.id = d.certified_by`,
      name,
      pin,
    );
    const r = rows[0];
    if (!r) return null;
    const certified = r.certified_at !== null && r.version === r.latest;
    const bases = r.bases.length
      ? await this.#s.db.query<{ name: string; certified: boolean }>(
          'SELECT name, certified_at IS NOT NULL AS certified FROM datasets WHERE team_id = $1 AND name = ANY($2::text[])',
          [this.who.teamId, r.bases],
        )
      : [];
    return {
      description: r.description,
      version: r.version,
      latest_version: r.latest,
      certified,
      certified_by: certified ? r.certified_by_name : null,
      columns: r.columns,
      sql: r.sql,
      cache_seconds: r.cache_seconds,
      // The datasets its query is built on, and whether a lead certified them.
      based_on: r.bases.map((name) => ({ name, certified: bases.find((b) => b.name === name)?.certified ?? false })),
    };
  }

  /**
   * Where a query built on datasets reads when it names no connection: theirs
   * when they share one; the connection of imported files (made if the team
   * has none) when they read several, since that is where they are combined.
   */
  async #baseConnection(sql: string): Promise<string | undefined> {
    // An application's tool is read where rows are combined: the connection of imported files.
    if (/\{\{\s*app\s*:/i.test(sql)) return filesConnection(this.#s.db, this.#s.pool, this.who.teamId);
    const names = [...sql.matchAll(/\{\{\s*dataset\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gi)].map((m) => m[1]!);
    if (!names.length) return undefined;
    const rows = await this.#s.db.query<{ name: string }>(
      'SELECT DISTINCT c.name FROM datasets d JOIN connections c ON c.id = d.connection_id WHERE d.team_id = $1 AND d.name = ANY($2::text[])',
      [this.who.teamId, names],
    );
    if (rows.length > 1) return filesConnection(this.#s.db, this.#s.pool, this.who.teamId);
    return rows[0]?.name;
  }

  /**
   * The rows of the datasets of other connections a query combines, as the
   * tables it reads them from: each run on its own connection with this
   * person's credential (and served from the cache like any dashboard data),
   * with the values the combining query has for its parameters.
   */
  async #combined(external: readonly ExternalBase[], values: Record<string, unknown>, pins: DatasetPins | null | undefined, signal?: AbortSignal) {
    const tables: { name: string; columns: ColumnInfo[]; rows: unknown[][] }[] = [];
    for (const b of external) {
      const given = Object.fromEntries(b.parameters.filter((p) => Object.hasOwn(values, p.name) && values[p.name] !== undefined).map((p) => [p.name, values[p.name]]));
      const result = await this.datasetRows(b.name, given, signal, { pin: b.pin, pins, limit: COMBINE_ROW_LIMIT });
      if (result.truncated) {
        throw new UserError(
          `"${b.name}" gives more than ${COMBINE_ROW_LIMIT.toLocaleString('en-US')} rows (or bytes) to combine. Aggregate or filter it in its own query.`,
          'invalid',
          'dataset.combine_too_many',
          { p1: b.name, p2: COMBINE_ROW_LIMIT },
        );
      }
      tables.push({ name: b.table, columns: result.columns, rows: result.rows });
    }
    return tables;
  }

  /**
   * The query with each {{dataset:name}} replaced by that dataset's query, built
   * the same way, as a subquery. A published dashboard's bases run the version
   * it was published with (pins); otherwise their latest. A base reads the same
   * connection, and no dataset is built on itself, however far down.
   */
  async #expand(
    sql: string,
    dialect: SqlDialect,
    connectionId: string,
    pins: DatasetPins | null | undefined,
    chain: readonly string[],
    /** On the connection of imported files: bases of other connections are combined there, as tables. */
    combine = false,
  ): Promise<Built> {
    const refs = findDatasetRefs(sql, dialect);
    const appRefs = findAppRefs(sql, dialect);
    if (appRefs.length && !combine) {
      throw new UserError(
        "A dataset reads an application's tool ({{app:…}}) only on the connection of imported files, where its rows are a table to select from: save it there.",
        'invalid',
        'dataset.app_connection',
      );
    }
    if (!refs.length && !appRefs.length) return { sql, inherited: [], bases: [], external: [], apps: [] };
    const found = new Map<string, Built & { own: ParamDef[]; base: BaseVersion }>();
    const external = new Map<string, ExternalBase>();
    for (const name of new Set(refs.map((r) => r.name))) {
      const path = [...chain, name].join(' → ');
      if (chain.includes(name)) throw new UserError(`A dataset cannot be built on itself: ${path}.`, 'invalid', 'dataset.base_cycle', { p1: path });
      if (chain.length > MAX_BASE_DEPTH) {
        throw new UserError(`Datasets can be built on others at most ${MAX_BASE_DEPTH} deep: ${path}.`, 'invalid', 'dataset.base_depth', { p1: String(MAX_BASE_DEPTH), p2: path });
      }
      const rows = await this.#version<{ id: string; version: number; sql: string; parameters: ParamDef[]; connection_id: string | null; connection_name: string | null }>(
        `SELECT d.id, v.version, v.sql, v.parameters, v.connection_id, c.name AS connection_name
           FROM datasets d
           JOIN dataset_versions v ON v.dataset_id = d.id
           LEFT JOIN connections c ON c.id = v.connection_id AND c.team_id = d.team_id`,
        name,
        pinOf(pins, name),
      );
      const base = rows[0];
      if (!base) {
        throw new UserError(`There is no dataset "${name}" to build on in this team. Call list_datasets to see them.`, 'not_found', 'dataset.base_missing', { p1: name });
      }
      if (base.connection_id !== connectionId) {
        if (!combine || base.connection_id === null) {
          throw new UserError(
            `"${name}" reads the connection "${base.connection_name ?? '–'}": a dataset is built on datasets of its own connection. To combine datasets of several connections, save it on the connection of imported files.`,
            'invalid',
            'dataset.base_connection',
            { p1: name, p2: base.connection_name ?? '–' },
          );
        }
        // Combined here: it runs on its own connection, as this person may read it there (no access stops it).
        const access = await accessOf(this.#s.db, { id: base.connection_id, name: base.connection_name ?? '–' }, this.who.userId);
        external.set(name, {
          id: base.id,
          name,
          version: base.version,
          parameters: base.parameters,
          table: `__base_${name}`,
          credential: access ? `${access.id}@${access.stamp}` : 'team',
          pin: pinOf(pins, name),
        });
        continue;
      }
      const inner = await this.#expand(base.sql, dialect, connectionId, pins, [...chain, name], combine);
      found.set(name, { ...inner, own: base.parameters, base: { id: base.id, name, version: base.version } });
    }
    // From the end, so the positions of the earlier references hold. A new line before ")" ends a comment the base ends with.
    // An application's tool is the table its rows are loaded in.
    const pieces = [
      ...refs.map((r) => ({ start: r.start, end: r.end, text: external.has(r.name) ? `"${external.get(r.name)!.table}"` : `(\n${found.get(r.name)!.sql}\n)` })),
      ...appRefs.map((r) => ({ start: r.start, end: r.end, text: `"${appTableName(r)}"` })),
    ].sort((x, y) => y.start - x.start);
    let out = sql;
    for (const piece of pieces) out = `${out.slice(0, piece.start)}${piece.text}${out.slice(piece.end)}`;
    const apps = new Map<string, AppTableRef>(appRefs.map(({ start: _s, end: _e, ...r }) => [appTableName(r), { ...r, table: appTableName(r) }]));
    const inherited = new Map<string, ParamDef>();
    const bases = new Map<string, BaseVersion>();
    for (const b of found.values()) {
      // A base's own parameter first: it overrides one of the same name further down.
      for (const p of [...b.own, ...b.inherited]) if (!inherited.has(p.name)) inherited.set(p.name, p);
      for (const x of [b.base, ...b.bases]) if (!bases.has(x.name)) bases.set(x.name, x);
      for (const x of b.external) if (!external.has(x.name)) external.set(x.name, x);
      for (const x of b.apps) if (!apps.has(x.table)) apps.set(x.table, x);
    }
    return { sql: out, inherited: [...inherited.values()], bases: [...bases.values()], external: [...external.values()], apps: [...apps.values()] };
  }

  /** The rows of the application tools a query reads, each called with its arguments' values now. */
  async #appTables(apps: readonly AppTableRef[], values: Record<string, unknown>) {
    return Promise.all(
      apps.map((a) =>
        appTable(this.#s, this.who, {
          table: a.table,
          app: a.app,
          tool: a.tool,
          args: Object.fromEntries(Object.entries(a.args).flatMap(([k, v]) => ('param' in v ? (values[v.param] === undefined ? [] : [[k, values[v.param]]]) : [[k, v.value]]))),
        }),
      ),
    );
  }

  /** A dataset version ready to run: its connection, and its query with the datasets it is built on written in. */
  async #prepare(ds: DatasetVersionRow, pins?: DatasetPins | null): Promise<Prepared> {
    if (ds.connection_name === null || ds.connection_id === null) {
      throw new UserError(`The connection that version ${ds.version} of dataset "${ds.name}" read no longer exists.`);
    }
    const conn = await this.#connection(ds.connection_name);
    return {
      ds,
      conn,
      pins,
      access: await accessOf(this.#s.db, conn, this.who.userId),
      built: await this.#expand(ds.sql, dialectOf(conn.kind), conn.id, pins, [ds.name], conn.kind === 'files'),
    };
  }

  /**
   * The connector this person queries a connection with: their area's own
   * database user, or the team's. Asked every time, so a lead's change applies
   * to the next query, also in a long session.
   */
  async #connector(conn: ConnectionRow) {
    return this.#s.pool.get(conn, await accessOf(this.#s.db, conn, this.who.userId));
  }

  async #run(
    { ds, conn, access, built, pins }: Prepared,
    params: Record<string, unknown>,
    rowLimit: (connectionMax: number) => number,
    source: string,
    signal?: AbortSignal,
  ): Promise<{ values: Record<string, unknown>; result: QueryResult }> {
    // Checked every time against the team's databases now, whichever version runs, with its bases written in.
    const sql = checkSqlFor(conn, built.sql);
    const values = bindValues(ds.parameters, built.inherited, params);
    // The datasets of other connections it combines, read first (each through the cache), and the application tools it reads.
    const tables =
      built.external.length || built.apps.length
        ? [...(built.external.length ? await this.#combined(built.external, values, pins, signal) : []), ...(await this.#appTables(built.apps, values))]
        : undefined;
    const result = await this.#logged({ connectionId: conn.id, datasetId: ds.id, source, sql, params: values }, () =>
      this.#s.pool.get(conn, access).query(sql, {
        params: values,
        ...(tables ? { tables } : {}),
        maxRows: rowLimit(conn.settings.maxRows),
        timeoutMs: conn.settings.timeoutMs,
        // A tool's result goes to the model: it gets the tool budget, not a dashboard's.
        ...(source === 'run_dataset' ? { maxBytes: RESULT_BYTES.tool } : {}),
        ...(signal ? { signal } : {}),
      }),
    );
    return { values, result };
  }

  async runDataset(input: { name: string; params?: Record<string, unknown>; max_rows?: number }, signal?: AbortSignal) {
    const { values, result } = await this.#run(
      await this.#prepare(await this.#datasetVersion(input.name)),
      input.params ?? {},
      (max) => clampRows(input.max_rows, max),
      'run_dataset',
      signal,
    );
    return { dataset: input.name, params: values, ...toOutput(result) };
  }

  /**
   * Rows for a dashboard data source: more than a tool call returns, never
   * trimmed for size. A published dashboard passes the version it was
   * published with (pin); otherwise the latest runs. Results are reused for a
   * few minutes, counted from when their rows were fetched, for the same team,
   * dataset version and parameters, unless `fresh` is asked for: then the
   * query runs and its result replaces the one kept.
   */
  async datasetRows(
    name: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    options: { fresh?: boolean; limit?: number; pin?: DatasetPin | undefined; pins?: DatasetPins | null | undefined } = {},
  ): Promise<CachedResult> {
    // A dashboard reads up to RENDER_ROW_LIMIT rows; a dataset that combines this one may read more (COMBINE_ROW_LIMIT).
    const limit = Math.min(options.limit ?? RENDER_ROW_LIMIT, COMBINE_ROW_LIMIT);
    // The version read here is the one that runs and the one in the key, so one version's rows never
    // stand for another's. A connection whose data was replaced (an imported file) is not served from the cache.
    const ds = await this.#datasetVersion(name, options.pin);
    // The versions of the datasets it is built on are in the key too: a change to a base's rules is not served from before.
    const prepared = await this.#prepare(ds, options.pins);
    // And the datasets of other connections it combines, with the credential each runs with for this person.
    const bases = [...prepared.built.bases.map((b) => `${b.id}:${b.version}`), ...prepared.built.external.map((b) => `${b.id}:${b.version}:${b.credential}`)].join(',');
    const at = (v: Date | string | null) => (v === null ? '' : new Date(v).toISOString());
    // How long the dataset's results are kept is part of the key: a new choice applies at once.
    // One that reads an application keeps its rows briefly by default: a dashboard showing it stays live.
    const ttlMs = ds.cache_seconds === null ? (prepared.built.apps.length ? APP_RESULT_TTL_MS : RESULT_TTL_MS) : ds.cache_seconds * 1000;
    // So is the credential it runs with: rows an area's own database user reads are never served to others.
    // And an application read with each person's own account shows each one their own rows: never served to others.
    const ownAccounts = prepared.built.apps.length
      ? (
          await this.#s.db.query('SELECT 1 FROM apps WHERE team_id = $1 AND name = ANY($2) AND sign_in <> $3 LIMIT 1', [
            this.who.teamId,
            [...new Set(prepared.built.apps.map((a) => a.app))],
            'team',
          ])
        ).length > 0
      : false;
    const credential = `${prepared.access ? `${prepared.access.id}@${prepared.access.stamp}` : 'team'}${ownAccounts ? `|person:${this.who.userId}` : ''}`;
    const key = `${this.who.teamId}|${credential}|${ds.id}|${ds.version}|${bases}|${at(ds.connection_at)}|${limit}|${ttlMs}|${JSON.stringify(params)}`;
    const results = this.#s.results ?? processResults;
    if (!options.fresh) {
      const hit = ttlMs > 0 ? await results.get(key) : undefined;
      if (hit) {
        metrics.resultCache.inc({ result: 'hit' });
        return { ...hit, keepSeconds: ttlMs / 1000 };
      }
      // Many people opening the same dashboard at once share one query, also of a dataset that keeps nothing:
      // rows still being fetched are not old ones.
      const running = inFlight.get(key);
      if (running) {
        metrics.resultCache.inc({ result: 'shared' });
        return { ...(await running.join(signal)), keepSeconds: ttlMs / 1000 };
      }
    }
    metrics.resultCache.inc({ result: 'miss' });
    // The result is kept as soon as it arrives, also when the person who started the query has gone.
    const shared: SharedRun<CachedResult> = new SharedRun(async () => {
      const { result } = await this.#run(prepared, params, (max) => Math.min(limit, max), 'dashboard', shared.signal);
      // A dataset that keeps nothing: the rows go to whoever asked, and every view runs its query.
      return ttlMs > 0 ? results.set(key, this.who.teamId, result, ttlMs) : cached(result, new Date());
    });
    inFlight.set(key, shared);
    try {
      return { ...(await shared.join(signal)), keepSeconds: ttlMs / 1000 };
    } finally {
      if (inFlight.get(key) === shared) inFlight.delete(key);
    }
  }

  /** Columns and parameters of every dataset, for validating dashboards. */
  async datasetInfo(): Promise<Map<string, DatasetInfo>> {
    const rows = await this.#s.db.query<{ name: string; columns: DatasetInfo['columns']; parameters: ParamDef[] }>(
      'SELECT name, columns, parameters FROM datasets WHERE team_id = $1',
      [this.who.teamId],
    );
    return new Map(rows.map((r) => [r.name, { columns: r.columns, parameters: r.parameters }]));
  }
}
