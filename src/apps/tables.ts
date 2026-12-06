import { createHash } from 'node:crypto';
import type { Principal } from '../auth.js';
import type { ColumnInfo } from '../connectors/types.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import type { AppRef } from '../sql-guard.js';
import { syncTools, unusable, type AppRow } from './apps.js';
import { endpointFor } from './accounts.js';
import { logCall, outcomeOf, readResult, silenceOf } from './calls.js';
import { AppError, openApp } from './client.js';
import { tableOf } from './toolbox.js';

/**
 * A tool of one of the team's applications read as a table, for a dataset on
 * the connection of imported files (MCP-10, live tiles): what it returns
 * becomes rows that the dataset's SQL selects, filters and joins like any
 * table. Only a tool a team lead enabled as read, in the version enabled:
 * never a sensitive one (dashboards are seen by others) or an action. The
 * same call reaches the application at most once every few seconds, however
 * many dashboards and people ask for it.
 */

/** The same call is answered from memory for this long: what a dashboard that refreshes itself asks for at most. */
export const APP_TABLE_FLOOR_MS = 10_000;
/** Rows a tool's answer may give a dataset. */
export const APP_TABLE_ROWS = 50_000;

/** A call as a dataset makes it: the application and tool, with its arguments' values bound. */
export interface AppTableCall {
  /** The table its rows are in, in the query. */
  table: string;
  app: string;
  tool: string;
  args: Record<string, unknown>;
}

/** The name of the table a reference's rows go in: the same call, the same table. */
export function appTableName(ref: Pick<AppRef, 'app' | 'tool' | 'args'>): string {
  const hash = createHash('sha256').update(JSON.stringify([ref.app, ref.tool, ref.args])).digest('hex').slice(0, 10);
  return `__app_${ref.app}_${ref.tool.replace(/[^A-Za-z0-9_]/g, '_')}_${hash}`;
}

/** Calls answered a moment ago, or still on their way, by tool version and arguments. */
const recent = new Map<string, { at: number; table: Promise<{ columns: ColumnInfo[]; rows: unknown[][] }> }>();

/** The tool as a dataset may read it, or why it may not. */
async function readableTool(db: Db, teamId: string, app: string, tool: string): Promise<AppRow & { hash: string }> {
  const [row] = await db.query<AppRow & { hash: string; class: string | null; approved_hash: string | null }>(
    `SELECT a.*, t.hash, t.class, t.approved_hash FROM apps a JOIN app_tools t ON t.app_id = a.id WHERE a.team_id = $1 AND a.name = $2 AND t.name = $3`,
    [teamId, app, tool],
  );
  if (!row) {
    throw new UserError(`The team has no application "${app}" with a tool "${tool}". Its leads add applications in Administration › Applications.`, 'invalid', 'dataset.app_missing', {
      p1: app,
      p2: tool,
    });
  }
  if (row.class !== 'read') {
    throw new UserError(
      `"${tool}" of "${app}" is not enabled as a read tool: a dataset only reads tools a team lead enabled as read, never sensitive or action ones.`,
      'invalid',
      'dataset.app_not_read',
      { p1: tool, p2: app },
    );
  }
  if (row.approved_hash !== row.hash) {
    throw new UserError(`"${tool}" of "${app}" changed since a team lead enabled it: it is off until they look at it again.`, 'invalid', 'dataset.app_changed', { p1: tool, p2: app });
  }
  return row;
}

/** Turns an application's answer into rows; one that is not records is one row with its text. */
function rowsOf(structured: unknown, text: string, call: AppTableCall): { columns: ColumnInfo[]; rows: unknown[][] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const table = tableOf(structured, APP_TABLE_ROWS) ?? tableOf(parsed, APP_TABLE_ROWS);
  if (!table) return { columns: [{ name: 'text', type: 'String' }], rows: [[text]] };
  if (table.truncated) {
    throw new UserError(`"${call.tool}" of "${call.app}" returns more than ${APP_TABLE_ROWS.toLocaleString('en-US')} rows: ask it for fewer with its arguments.`, 'invalid', 'dataset.app_too_many', {
      p1: call.tool,
      p2: call.app,
      p3: APP_TABLE_ROWS,
    });
  }
  return { columns: table.columns, rows: table.rows };
}

/** The rows a tool gives a dataset, with the person's call logged. */
export async function appTable(
  services: { db: Db; pool: { box: SecretBox }; publicUrl?: string | undefined },
  who: Principal,
  call: AppTableCall,
): Promise<{ name: string; columns: ColumnInfo[]; rows: unknown[][] }> {
  const { db } = services;
  const app = await readableTool(db, who.teamId, call.app, call.tool);
  // With each person's account, each person's rows: the same call is shared only between the same person's reads.
  const key = `${app.id}|${call.tool}|${app.hash}|${JSON.stringify(call.args)}${app.sign_in === 'team' ? '' : `|${who.userId}`}`;
  const now = Date.now();
  for (const [k, v] of recent) if (now - v.at > APP_TABLE_FLOOR_MS) recent.delete(k);
  let entry = recent.get(key);
  if (!entry) {
    entry = { at: now, table: fetchTable(services, who, app, call) };
    recent.set(key, entry);
    const mine = entry;
    // A failure is not kept: the next asking tries again (unless the application is taken as silent).
    entry.table.catch(() => {
      if (recent.get(key) === mine) recent.delete(key);
    });
  }
  return { name: call.table, ...(await entry.table) };
}

async function fetchTable(services: { db: Db; pool: { box: SecretBox }; publicUrl?: string | undefined }, who: Principal, app: AppRow & { hash: string }, call: AppTableCall) {
  const { db } = services;
  const base = { teamId: who.teamId, appId: app.id, app: call.app, tool: call.tool, userId: who.userId, conversationId: null, source: 'dataset' as const, args: call.args };
  const silence = silenceOf(app.id);
  const left = silence.left();
  if (left > 0) {
    await logCall(db, { ...base, outcome: 'unreachable', error: 'Not answering a moment ago.' });
    throw new UserError(`The application "${call.app}" did not answer a moment ago. The platform tries it again in ${left} s.`, 'invalid', 'app.not_answering', { p1: call.app, p2: left });
  }
  const started = performance.now();
  let session: Awaited<ReturnType<typeof openApp>> | null = null;
  try {
    session = await openApp(await endpointFor({ db, box: services.pool.box, publicUrl: services.publicUrl ?? '' }, app, who.userId));
    const listed = await session.tools();
    await syncTools(db, app.id, listed);
    if (listed.find((t) => t.name === call.tool)?.hash !== app.hash) {
      await logCall(db, { ...base, outcome: 'refused', error: 'The tool changed.' });
      throw new UserError(`"${call.tool}" of "${call.app}" changed since a team lead enabled it: it is off until they look at it again.`, 'invalid', 'dataset.app_changed', {
        p1: call.tool,
        p2: call.app,
      });
    }
    const result = await session.call(call.tool, call.args);
    silence.answered();
    const ms = Math.round(performance.now() - started);
    const { text, structured } = readResult(result);
    if (result.isError) {
      await logCall(db, { ...base, outcome: 'error', ms, error: text, bytes: Buffer.byteLength(text) });
      throw new UserError(`The application "${call.app}" answered "${call.tool}" with an error: ${text.slice(0, 300)}`, 'invalid', 'dataset.app_error', {
        p1: call.app,
        p2: call.tool,
        p3: text.slice(0, 300),
      });
    }
    await logCall(db, { ...base, outcome: 'ok', ms, bytes: Buffer.byteLength(text) });
    return rowsOf(structured, text, call);
  } catch (err) {
    if (err instanceof UserError) throw err;
    const failure = err instanceof AppError ? err : null;
    if (!failure) throw err;
    if (failure.failure === 'timeout' || failure.failure === 'unreachable') silence.missed();
    await logCall(db, { ...base, outcome: outcomeOf(failure), ms: Math.round(performance.now() - started), error: failure.message });
    throw unusable(failure, app.timeout_ms);
  } finally {
    await session?.close();
  }
}
