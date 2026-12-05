import pg from 'pg';
import { UserError } from '../errors.js';
import { checkPostgresPlan, replacePlaceholders } from '../sql-guard.js';
import { Gate } from './pool.js';
import { exactDecimal, exactInteger, postgresError, quoteName } from './sql-values.js';
import {
  RESULT_BYTES,
  type ColumnInfo,
  type ConnectionSettings,
  type Connector,
  type ConnectorContext,
  type QueryOptions,
  type QueryResult,
  type TableInfo,
} from './types.js';

/**
 * PostgreSQL. A connection is to one database; the team's "databases" are the
 * schemas it may read, and unqualified names resolve against them (the search
 * path). Every query runs in a read-only transaction with a time limit; a
 * query a person wrote is planned first (EXPLAIN), and every table and
 * function of the plan must be in the team's schemas (checkPostgresPlan).
 * Rows are read through a cursor, so a query of millions of rows sends only
 * the ones shown, in its own order.
 */

/** A statement still running this long after its time limit is cancelled from here. */
const STOP_AFTER_MS = 2_000;

/** The PostgreSQL type of a {name:Type} placeholder, from the types the platform's parameters use. */
export function postgresType(type: string): string {
  const t = type.replace(/\s+/g, '');
  const m = /^([A-Za-z][A-Za-z0-9]*)(?:\((.*)\))?$/.exec(t);
  const name = (m?.[1] ?? '').toLowerCase();
  const args = m?.[2] ?? '';
  if (name === 'nullable' || name === 'lowcardinality') return postgresType(args);
  if (name === 'array') return `${postgresType(args)}[]`;
  if (name === 'date' || name === 'date32') return 'date';
  if (name === 'datetime' || name === 'datetime64' || name === 'timestamp') return 'timestamp';
  if (name === 'bool' || name === 'boolean') return 'boolean';
  if (name === 'uuid') return 'uuid';
  if (/^(float32|float64|float|double|real)$/.test(name)) return 'double precision';
  if (/^decimal/.test(name) || /^(u?int(128|256)|uint64)$/.test(name)) return 'numeric';
  if (/^(u?int(8|16|32|64)|int|integer|bigint|smallint|tinyint)$/.test(name)) return 'bigint';
  return 'text';
}

/** The SQL with each {name:Type} written as $n::type, and the values in that order. */
export function bindPostgres(sql: string, params: Record<string, unknown> = {}): { text: string; values: unknown[] } {
  const order: string[] = [];
  const text = replacePlaceholders(sql, 'postgres', (name, type) => {
    let at = order.indexOf(name);
    if (at < 0) at = order.push(name) - 1;
    return `$${at + 1}::${postgresType(type)}`;
  });
  return { text, values: order.map((n) => (Object.hasOwn(params, n) ? params[n] : null)) };
}

/** Type names the dashboards understand (numbers, dates and times), by PostgreSQL type id. */
const TYPE_NAMES: Record<number, string> = {
  16: 'BOOLEAN', 20: 'BIGINT', 21: 'SMALLINT', 23: 'INTEGER', 26: 'BIGINT', 700: 'REAL', 701: 'DOUBLE', 1700: 'NUMERIC',
  18: 'VARCHAR', 19: 'VARCHAR', 25: 'VARCHAR', 1042: 'VARCHAR', 1043: 'VARCHAR', 2950: 'UUID', 114: 'JSON', 3802: 'JSON',
  1082: 'DATE', 1114: 'TIMESTAMP', 1184: 'TIMESTAMPTZ', 1083: 'TIME', 1266: 'TIME', 1186: 'INTERVAL', 17: 'BLOB',
};

/**
 * How values arrive: big integers and decimals as numbers when exact (text
 * otherwise), dates and times as they are written (never moved to another
 * time zone), JSON as its text.
 */
const asText = (v: string) => v;
const parsers: Record<number, (v: string) => unknown> = {
  20: exactInteger,
  1700: exactDecimal,
  1082: asText,
  1114: asText,
  1184: asText,
  1083: asText,
  1266: asText,
  1186: asText,
  114: asText,
  3802: asText,
};
const types = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    const own = parsers[oid];
    return own ?? (pg.types.getTypeParser as (oid: number, format?: 'text' | 'binary') => (v: string) => unknown)(oid, format);
  },
};

/** The parts of a postgres:// address, so the user and the password never come from it. */
function target(url: string): { host: string; port: number; database: string; ssl: pg.ClientConfig['ssl'] } {
  const u = new URL(url);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  const mode = u.searchParams.get('sslmode') ?? '';
  // require: encrypted, any certificate; verify-ca / verify-full: the certificate must be trusted.
  const ssl = mode === 'require' || mode === 'prefer' ? { rejectUnauthorized: false } : mode === 'verify-ca' || mode === 'verify-full' ? { rejectUnauthorized: true } : undefined;
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 5432, database: database || 'postgres', ssl };
}

export function createPostgresConnector(settings: ConnectionSettings, password: string, context: ConnectorContext = {}): Connector {
  const where = target(settings.url);
  const config: pg.PoolConfig = {
    host: where.host,
    port: where.port,
    database: where.database,
    user: settings.username,
    password,
    ...(where.ssl ? { ssl: where.ssl } : {}),
    max: Math.max(1, settings.maxConcurrent),
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: 'dashboard-platform',
    types,
  };
  const pool = new pg.Pool(config);
  // A connection dropped while idle must not take the server down.
  pool.on('error', (err) => console.error('[postgres] an idle connection was lost:', err.message));
  const gate = new Gate(settings.maxConcurrent);
  const schemas = settings.databases ?? [];
  /** Type names looked up once, for types outside TYPE_NAMES (citext, geometry, domains…). */
  const looked = new Map<number, string>();

  /** Asks the server to stop one statement, from a connection of its own. */
  const cancel = async (pid: number | undefined) => {
    if (!pid) return;
    const killer = new pg.Client({ ...config, types: undefined });
    try {
      await killer.connect();
      await killer.query('SELECT pg_cancel_backend($1)', [pid]);
    } catch {
      // The statement's own time limit stops it anyway.
    } finally {
      await killer.end().catch(() => undefined);
    }
  };

  async function typeNames(client: pg.PoolClient, fields: { dataTypeID: number }[]): Promise<string[]> {
    const unknown = [...new Set(fields.map((f) => f.dataTypeID).filter((id) => !TYPE_NAMES[id] && !looked.has(id)))];
    if (unknown.length) {
      const r = await client.query<{ oid: number; name: string }>('SELECT oid::int AS oid, format_type(oid, NULL) AS name FROM pg_type WHERE oid = ANY($1::oid[])', [unknown]);
      for (const row of r.rows) looked.set(row.oid, row.name);
    }
    return fields.map((f) => TYPE_NAMES[f.dataTypeID] ?? looked.get(f.dataTypeID) ?? 'VARCHAR');
  }

  /**
   * One statement in a read-only transaction: the search path on the team's
   * schemas, a time limit, the plan checked when a person wrote the query, and
   * at most maxRows rows (and maxBytes of them) read through a cursor.
   */
  async function runOnce(sql: string, values: unknown[], options: QueryOptions, checkPlan: boolean): Promise<QueryResult> {
    if (options.signal?.aborted) throw new UserError('The query was cancelled.');
    const client = await pool.connect();
    const pid = (client as unknown as { processID?: number }).processID;
    let broken = false;
    let timedOut = false;
    const stop = () => void cancel(pid);
    const timer = setTimeout(() => {
      timedOut = true;
      broken = true;
      stop();
    }, options.timeoutMs + STOP_AFTER_MS);
    options.signal?.addEventListener('abort', stop, { once: true });
    const started = performance.now();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.ceil(options.timeoutMs))}`);
      // The checks read '…' without backslash escapes, as PostgreSQL does with this setting on.
      await client.query('SET LOCAL standard_conforming_strings = on');
      if (schemas.length) await client.query(`SET LOCAL search_path = ${schemas.map((s) => quoteName(s, 'postgres')).join(', ')}`);
      if (checkPlan && schemas.length) {
        const plan = await client.query({ text: `EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, values });
        // JSON comes as its text (see parsers): the plan is read as the structure it describes.
        const raw: unknown = plan.rows[0]?.['QUERY PLAN'];
        checkPostgresPlan(typeof raw === 'string' ? JSON.parse(raw) : raw, schemas);
      }
      await client.query({ text: `DECLARE pt_rows NO SCROLL CURSOR FOR ${sql}`, values });
      const fetched = await client.query({ text: `FETCH FORWARD ${options.maxRows + 1} FROM pt_rows`, rowMode: 'array' });
      const names = await typeNames(client, fetched.fields);
      const columns: ColumnInfo[] = fetched.fields.map((f, i) => ({ name: f.name, type: names[i]! }));
      const maxBytes = options.maxBytes ?? RESULT_BYTES.dashboard;
      const rows: unknown[][] = [];
      let bytes = 0;
      let truncated = false;
      for (const row of fetched.rows as unknown[][]) {
        if (rows.length >= options.maxRows) {
          truncated = true;
          break;
        }
        bytes += JSON.stringify(row).length;
        if (bytes > maxBytes) {
          truncated = true;
          break;
        }
        rows.push(row.map((v) => (Buffer.isBuffer(v) ? `0x${v.subarray(0, 64).toString('hex')}${v.length > 64 ? '…' : ''}` : v)));
      }
      await client.query('ROLLBACK');
      return { columns, rows, truncated, elapsedMs: Math.round(performance.now() - started) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      if (options.signal?.aborted) throw new UserError('The query was cancelled.');
      if (timedOut) throw new UserError(`The query took longer than ${Math.round(options.timeoutMs / 1000)} s. Filter by date, aggregate more or read fewer columns.`);
      throw postgresError(err);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      client.release(broken);
    }
  }

  /** With slots shared by every server process, a query also takes one of the connection's there. */
  const slotted = <T>(options: QueryOptions, fn: () => Promise<T>): Promise<T> =>
    context.slots && context.connectionId
      ? context.slots.run(context.connectionId, { size: settings.maxConcurrent, holdMs: options.timeoutMs + STOP_AFTER_MS, waitMs: options.timeoutMs, signal: options.signal }, fn)
      : fn();

  const run = (sql: string, options: QueryOptions, checked: boolean) => {
    const bound = bindPostgres(sql, options.params);
    return gate.run(() => slotted(options, () => runOnce(bound.text, bound.values, options, checked)), options.signal, options.timeoutMs);
  };

  const internal = (sql: string, params: Record<string, unknown> = {}, maxRows = 10_000) =>
    run(sql, { params, maxRows, timeoutMs: settings.timeoutMs }, false);

  return {
    dialect: 'postgres',
    async listDatabases() {
      const r = await internal(
        `SELECT nspname FROM pg_catalog.pg_namespace
          WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND has_schema_privilege(nspname, 'USAGE')
          ORDER BY 1`,
      );
      return r.rows.map((row) => String(row[0]));
    },
    async listTables(databases: readonly string[]): Promise<TableInfo[]> {
      if (!databases.length) return [];
      const r = await internal(
        `SELECT n.nspname, c.relname,
                CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'foreign table' END,
                CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END,
                coalesce(obj_description(c.oid, 'pg_class'), '')
           FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY({schemas:Array(String)}) AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_table_privilege(c.oid, 'SELECT')
          ORDER BY 1, 2`,
        { schemas: [...databases] },
      );
      return r.rows.map((row) => ({
        database: String(row[0]),
        name: String(row[1]),
        engine: String(row[2]),
        rows: row[3] === null || row[3] === undefined ? null : Number(row[3]),
        comment: String(row[4] ?? ''),
      }));
    },
    async describeTable(database: string, table: string): Promise<ColumnInfo[]> {
      const r = await internal(
        `SELECT a.attname, format_type(a.atttypid, a.atttypmod), coalesce(col_description(a.attrelid, a.attnum), '')
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = {schema:String} AND c.relname = {table:String} AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        { schema: database, table },
      );
      return r.rows.map((row) => ({ name: String(row[0]), type: String(row[1]), ...(row[2] ? { comment: String(row[2]) } : {}) }));
    },
    sampleRows(database, table, rows, options = {}) {
      return run(`SELECT * FROM ${quoteName(database, 'postgres')}.${quoteName(table, 'postgres')} LIMIT ${Math.max(0, Math.floor(rows))}`, {
        maxRows: rows,
        timeoutMs: settings.timeoutMs,
        ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }, false);
    },
    query(sql: string, options: QueryOptions) {
      return run(sql, options, true);
    },
    async close() {
      await pool.end();
    },
  };
}
