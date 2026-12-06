import { randomUUID } from 'node:crypto';
import type { DuckDBConnection } from '@duckdb/node-api';
import { principalFor, type Principal } from './auth.js';
import { asText, duckType, STAGING_PREFIX, type FileStore } from './connectors/files.js';
import type { ColumnInfo } from './connectors/types.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { filesConnection, MAX_TABLES_PER_TEAM, TABLE_NAME } from './imports.js';
import { metrics } from './metrics.js';
import { COMBINE_ROW_LIMIT, teamRegion, Workspace, type Services } from './workspace.js';

/**
 * Scheduled extracts (FUE-13): a dataset of the team, of any connection or of
 * an application's tool, runs on a schedule as the lead who set it may read
 * it, and its rows are saved in a table of imported files. Appended, each run
 * with its time (extracted_at), they are a history of what only exists "now"
 * (queues, agents); replacing the table, they are a fast copy of a slow
 * source. The table is read like any imported one.
 */

export const EXTRACT_EVERY = [15, 30, 60, 360, 1440] as const;
export const EXTRACT_KEEP = [7, 30, 90, 365] as const;
/** Rows an extract's table holds at most; past it, a run is refused. */
export const MAX_EXTRACT_ROWS = 1_000_000;
/** The column with the time of each run. */
export const STAMP_COLUMN = 'extracted_at';
/** A run that stopped halfway is taken as over after this long. */
const RUN_LIMIT_MS = 15 * 60_000;

export type ExtractMode = 'append' | 'replace';

interface ExtractRow {
  id: string;
  team_id: string;
  dataset_id: string;
  dataset: string;
  table_name: string;
  mode: ExtractMode;
  every_minutes: number;
  keep_days: number | null;
  created_by: string | null;
  created_by_name: string | null;
  next_run_at: string | Date;
  last_run_at: string | Date | null;
  last_status: 'ok' | 'failed' | null;
  last_error: string | null;
  last_rows: number | null;
  paused: boolean;
}

const SELECT = `SELECT e.*, d.name AS dataset, u.name AS created_by_name
  FROM dataset_extracts e JOIN datasets d ON d.id = e.dataset_id LEFT JOIN users u ON u.id = e.created_by`;

const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());

function view(r: ExtractRow) {
  return {
    id: r.id,
    dataset: r.dataset,
    table: r.table_name,
    mode: r.mode,
    every_minutes: r.every_minutes,
    keep_days: r.keep_days,
    created_by: r.created_by_name,
    next_run_at: iso(r.next_run_at),
    last_run_at: iso(r.last_run_at),
    last_status: r.last_status,
    last_error: r.last_error,
    last_rows: r.last_rows,
    paused: r.paused,
  };
}
export type ExtractView = ReturnType<typeof view>;

export async function listExtracts(db: Db, teamId: string): Promise<ExtractView[]> {
  return (await db.query<ExtractRow>(`${SELECT} WHERE e.team_id = $1 ORDER BY d.name, e.table_name`, [teamId])).map(view);
}

function every(v: unknown): number {
  if (!(EXTRACT_EVERY as readonly unknown[]).includes(v)) {
    throw new UserError(`How often must be one of ${EXTRACT_EVERY.join(', ')} minutes.`, 'invalid', 'extract.bad_every', { p1: EXTRACT_EVERY.join(', ') });
  }
  return v as number;
}

function keep(v: unknown, mode: ExtractMode): number | null {
  if (mode === 'replace') return null;
  if (!(EXTRACT_KEEP as readonly unknown[]).includes(v)) {
    throw new UserError(`An extract that adds its rows keeps them ${EXTRACT_KEEP.join(', ')} days.`, 'invalid', 'extract.bad_keep', { p1: EXTRACT_KEEP.join(', ') });
  }
  return v as number;
}

/** A lead sets a dataset to be saved on a schedule into a new table; its first run is at once. */
export async function createExtract(
  db: Db,
  who: Principal,
  input: { dataset: unknown; table: unknown; mode: unknown; every_minutes: unknown; keep_days?: unknown },
): Promise<ExtractView> {
  const mode = input.mode === 'append' || input.mode === 'replace' ? input.mode : null;
  if (!mode) throw new UserError('Choose append (a history) or replace (a copy).', 'invalid', 'extract.bad_mode');
  const table = typeof input.table === 'string' ? input.table.trim() : '';
  if (!TABLE_NAME.test(table)) {
    throw new UserError('Name the table with lowercase letters, digits and underscores, starting with a letter.', 'invalid', 'import.table_name');
  }
  const [ds] = await db.query<{ id: string }>('SELECT id FROM datasets WHERE team_id = $1 AND name = $2', [who.teamId, input.dataset]);
  if (!ds) throw new UserError(`There is no dataset "${String(input.dataset)}" in this team.`, 'not_found', 'dataset.not_found', { p1: String(input.dataset) });
  if ((await db.query('SELECT 1 FROM file_tables WHERE team_id = $1 AND name = $2', [who.teamId, table])).length) {
    throw new UserError(`There is already a table "${table}". Choose another name for the extract's.`, 'invalid', 'import.table_exists', { p1: table });
  }
  const [count] = await db.query<{ n: number }>(
    `SELECT (SELECT count(*) FROM file_tables WHERE team_id = $1) + (SELECT count(*) FROM dataset_extracts e WHERE e.team_id = $1
       AND NOT EXISTS (SELECT 1 FROM file_tables f WHERE f.team_id = e.team_id AND f.name = e.table_name))::int AS n`,
    [who.teamId],
  );
  if ((count?.n ?? 0) >= MAX_TABLES_PER_TEAM) {
    throw new UserError(`A team can keep ${MAX_TABLES_PER_TEAM} imported tables. Delete one first.`, 'invalid', 'import.too_many_tables', { max: MAX_TABLES_PER_TEAM });
  }
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO dataset_extracts (id, team_id, dataset_id, table_name, mode, every_minutes, keep_days, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, who.teamId, ds.id, table, mode, every(input.every_minutes), keep(input.keep_days, mode), who.userId],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new UserError(`Another extract already fills "${table}".`, 'invalid', 'import.table_exists', { p1: table });
    throw err;
  }
  return (await listExtracts(db, who.teamId)).find((e) => e.id === id)!;
}

async function findExtract(db: Db, teamId: string, id: string): Promise<ExtractRow> {
  const rows = /^[0-9a-f-]{36}$/i.test(id) ? await db.query<ExtractRow>(`${SELECT} WHERE e.team_id = $1 AND e.id = $2`, [teamId, id]) : [];
  if (!rows[0]) throw new UserError('This extract does not exist.', 'not_found', 'extract.not_found');
  return rows[0];
}

/** How often it runs, how long it keeps rows, and whether it is paused. Taking it back from a pause runs it at once. */
export async function updateExtract(db: Db, teamId: string, id: string, input: { every_minutes?: unknown; keep_days?: unknown; paused?: unknown }): Promise<ExtractView> {
  const e = await findExtract(db, teamId, id);
  const minutes = input.every_minutes === undefined ? e.every_minutes : every(input.every_minutes);
  const days = input.keep_days === undefined ? e.keep_days : keep(input.keep_days, e.mode);
  const paused = typeof input.paused === 'boolean' ? input.paused : e.paused;
  await db.query(
    `UPDATE dataset_extracts SET every_minutes = $3, keep_days = $4, paused = $5,
            next_run_at = CASE WHEN paused AND NOT $5 THEN now() ELSE next_run_at END
      WHERE team_id = $1 AND id = $2`,
    [teamId, id, minutes, days, paused],
  );
  return (await listExtracts(db, teamId)).find((x) => x.id === id)!;
}

/** Deletes an extract; its table stays (it is the history) unless asked to go too. */
export async function deleteExtract(db: Db, store: FileStore, teamId: string, id: string, dropTable: boolean): Promise<void> {
  const e = await findExtract(db, teamId, id);
  await db.query('DELETE FROM dataset_extracts WHERE id = $1', [e.id]);
  if (dropTable) {
    await store.use(teamId, (conn) => conn.run(`DROP TABLE IF EXISTS ${quote(e.table_name)}`));
    await db.query('DELETE FROM file_tables WHERE team_id = $1 AND name = $2', [teamId, e.table_name]);
    await db.query("UPDATE connections SET updated_at = now() WHERE team_id = $1 AND kind = 'files'", [teamId]);
  }
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** A moment as the team reads it (its time zone), the way DuckDB takes a timestamp, to the millisecond: each run its own. */
function localStamp(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(at);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p['year']}-${p['month']}-${p['day']} ${p['hour'] === '24' ? '00' : p['hour']}:${p['minute']}:${p['second']}.${String(at.getMilliseconds()).padStart(3, '0')}`;
}

/** The columns of a table of the team's files, as DuckDB has them. */
async function columnsOf(conn: DuckDBConnection, table: string): Promise<{ name: string; type: string }[]> {
  const r = await conn.runAndReadAll("SELECT column_name, data_type FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = $1 ORDER BY column_index", [table]);
  return (r.getRowsJson() as [string, string][]).map(([name, type]) => ({ name, type }));
}

/**
 * Writes a run's rows into the extract's table, with the time of the run:
 * appended (and rows older than it keeps dropped) or replacing it. An
 * appended table keeps its columns: a dataset whose columns changed is
 * refused instead of mixing two shapes.
 */
async function writeRows(
  store: FileStore,
  teamId: string,
  e: Pick<ExtractRow, 'table_name' | 'mode' | 'keep_days' | 'dataset'>,
  columns: ColumnInfo[],
  rows: unknown[][],
  stamp: string,
  cutoff: string | null,
): Promise<{ rows: number; columns: { name: string; type: string }[] }> {
  if (columns.some((c) => c.name === STAMP_COLUMN)) {
    throw new UserError(`The dataset has a column "${STAMP_COLUMN}", which the extract adds with the time of each run: rename it in the dataset.`, 'invalid', 'extract.stamp_taken', {
      p1: STAMP_COLUMN,
    });
  }
  return store.use(teamId, async (conn) => {
    const staging = `${STAGING_PREFIX}${randomUUID().replace(/-/g, '')}`;
    const types = columns.map((c) => {
      const t = duckType(c.type);
      return t.endsWith('[]') ? 'VARCHAR' : t;
    });
    await conn.run(`CREATE TABLE ${quote(staging)} (${[...columns.map((c, i) => `${quote(c.name)} ${types[i]}`), `${quote(STAMP_COLUMN)} TIMESTAMP`].join(', ')})`);
    try {
      const appender = await conn.createAppender(staging);
      try {
        for (const row of rows) {
          for (let i = 0; i < columns.length; i++) {
            const v = row[i];
            if (v === null || v === undefined) appender.appendNull();
            else appender.appendVarchar(asText(v));
          }
          appender.appendVarchar(stamp);
          appender.endRow();
        }
        appender.flushSync();
      } finally {
        appender.closeSync();
      }
      const existing = await columnsOf(conn, e.table_name);
      await conn.run('BEGIN TRANSACTION');
      try {
        if (e.mode === 'replace' || !existing.length) {
          await conn.run(`CREATE OR REPLACE TABLE ${quote(e.table_name)} AS SELECT * FROM ${quote(staging)}`);
        } else {
          const fresh = await columnsOf(conn, staging);
          const same = fresh.length === existing.length && fresh.every((c, i) => c.name === existing[i]!.name && c.type === existing[i]!.type);
          if (!same) {
            throw new UserError(
              `The columns of "${e.dataset}" changed since its extract began (${existing.map((c) => c.name).join(', ')}): start a new extract into another table.`,
              'invalid',
              'extract.columns_changed',
              { p1: e.dataset },
            );
          }
          await conn.run(`INSERT INTO ${quote(e.table_name)} SELECT * FROM ${quote(staging)}`);
          if (cutoff) await conn.run(`DELETE FROM ${quote(e.table_name)} WHERE ${quote(STAMP_COLUMN)} < ${literal(cutoff)}::TIMESTAMP`);
        }
        const counted = Number((await conn.runAndReadAll(`SELECT count(*) FROM ${quote(e.table_name)}`)).getRowsJson()[0]![0]);
        if (counted > MAX_EXTRACT_ROWS) {
          throw new UserError(`"${e.table_name}" would hold more than ${MAX_EXTRACT_ROWS.toLocaleString('en-US')} rows: keep fewer days, or aggregate the dataset.`, 'invalid', 'extract.too_many_rows', {
            p1: e.table_name,
            p2: MAX_EXTRACT_ROWS,
          });
        }
        await conn.run(`COMMENT ON TABLE ${quote(e.table_name)} IS ${literal(`Extract of ${e.dataset}`.slice(0, 200))}`);
        await conn.run('COMMIT');
        return { rows: counted, columns: await columnsOf(conn, e.table_name) };
      } catch (err) {
        await conn.run('ROLLBACK').catch(() => undefined);
        throw err;
      }
    } finally {
      await conn.run(`DROP TABLE IF EXISTS ${quote(staging)}`).catch(() => undefined);
    }
  });
}

export type ExtractServices = Services & { files: FileStore };

/**
 * Runs one extract now, as the person who set it: their dataset rows, read
 * fresh, into the table. Returns how it went; a person no longer in the team
 * pauses it.
 */
export async function runExtract(services: ExtractServices, id: string, teamId: string): Promise<ExtractView> {
  const { db } = services;
  const e = await findExtract(db, teamId, id);
  const finish = async (status: 'ok' | 'failed', error: string | null, rows: number | null, pause = false) => {
    metrics.extracts.inc({ outcome: status });
    await db.query(
      `UPDATE dataset_extracts SET last_run_at = now(), last_status = $2, last_error = $3, last_rows = COALESCE($4, last_rows), paused = paused OR $5 WHERE id = $1`,
      [e.id, status, error, rows, pause],
    );
    return (await listExtracts(db, teamId)).find((x) => x.id === e.id)!;
  };
  const who = e.created_by ? await principalFor(db, e.created_by, teamId) : null;
  if (!who) return finish('failed', 'The person who set this extract is no longer in the team: a lead sets it again.', null, true);
  try {
    const region = await teamRegion(services, teamId);
    const now = new Date();
    const stamp = localStamp(now, region.timeZone);
    const cutoff = e.keep_days ? localStamp(new Date(now.getTime() - e.keep_days * 86_400_000), region.timeZone) : null;
    const result = await new Workspace(services, who).datasetRows(e.dataset, {}, undefined, { fresh: true, limit: COMBINE_ROW_LIMIT });
    if (result.truncated) {
      throw new UserError(`"${e.dataset}" gives more than ${COMBINE_ROW_LIMIT.toLocaleString('en-US')} rows in a run: aggregate or filter it.`, 'invalid', 'extract.run_too_many', {
        p1: e.dataset,
        p2: COMBINE_ROW_LIMIT,
      });
    }
    // The table belongs to the connection of imported files, made if the team has none yet.
    await filesConnection(db, services.pool, teamId);
    const written = await writeRows(services.files, teamId, e, result.columns, result.rows, stamp, cutoff);
    await db.query(
      `INSERT INTO file_tables (team_id, name, file_name, rows, columns, imported_by, imported_at) VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (team_id, name) DO UPDATE SET file_name = EXCLUDED.file_name, rows = EXCLUDED.rows, columns = EXCLUDED.columns, imported_by = EXCLUDED.imported_by, imported_at = now()`,
      [teamId, e.table_name, `${e.dataset} (extract)`, written.rows, JSON.stringify(written.columns), who.userId],
    );
    // The connection's tables changed: the next query sees them, not a cached result.
    await db.query("UPDATE connections SET updated_at = now() WHERE team_id = $1 AND kind = 'files'", [teamId]);
    return finish('ok', null, result.rows.length);
  } catch (err) {
    const message = err instanceof UserError ? err.message : 'The extract stopped with an unexpected error.';
    if (!(err instanceof UserError)) console.error('[extracts]', err);
    return finish('failed', message.slice(0, 1000), null);
  }
}

/** Runs the extracts whose time came; each claimed first, so two server processes never run the same one. */
export async function runDueExtracts(services: ExtractServices, now = new Date()): Promise<number> {
  const { db } = services;
  const due = await db.query<{ id: string; team_id: string; every_minutes: number }>(
    'SELECT id, team_id, every_minutes FROM dataset_extracts WHERE NOT paused AND next_run_at <= $1 ORDER BY next_run_at LIMIT 5',
    [now],
  );
  let ran = 0;
  for (const e of due) {
    // Claimed by moving its next run past now: another process that read it as due finds it is not any more.
    const claimed = await db.query('UPDATE dataset_extracts SET next_run_at = $2 WHERE id = $1 AND next_run_at <= $3 AND NOT paused RETURNING id', [
      e.id,
      new Date(now.getTime() + e.every_minutes * 60_000),
      now,
    ]);
    if (!claimed.length) continue;
    await Promise.race([runExtract(services, e.id, e.team_id), new Promise((resolve) => setTimeout(resolve, RUN_LIMIT_MS).unref())]);
    ran += 1;
  }
  return ran;
}

/** Checks for extracts whose time came every so often (a minute by default). The timer never keeps the process alive. */
export function startExtracts(services: ExtractServices, everyMs = 60_000): NodeJS.Timeout {
  let running = false;
  const once = async () => {
    if (running) return;
    running = true;
    try {
      await runDueExtracts(services);
    } catch (err) {
      console.error('[extracts]', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  void once();
  const timer = setInterval(() => void once(), everyMs);
  timer.unref();
  return timer;
}
