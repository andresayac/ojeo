import mysql from 'mysql2/promise';
import type { Connection as CoreConnection, FieldPacket } from 'mysql2';
import { UserError } from '../errors.js';
import { replacePlaceholders } from '../sql-guard.js';
import { Gate } from './pool.js';
import { exactDecimal, exactInteger, mysqlError, quoteName } from './sql-values.js';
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
 * MySQL and MariaDB. The team's databases are the server's databases it may
 * read; unqualified names resolve against the first. Every query runs in a
 * read-only transaction with a time limit, in a session whose SQL mode reads
 * quotes and backslashes the way the read-only checks read them. Rows are
 * streamed and the stream is cut past the limit, so the query keeps its own
 * order (MySQL drops ORDER BY inside a derived table).
 */

/** A statement still running this long after its time limit is killed from here. */
const STOP_AFTER_MS = 2_000;

/**
 * The SQL with each {name:Type} written as ?, and the values in order. A list
 * (Array(…)) becomes a comma-separated list where it goes, as in
 * IN ({channels:Array(String)}); an empty one becomes NULL, so IN (NULL)
 * matches nothing instead of failing.
 */
export function bindMysql(sql: string, params: Record<string, unknown> = {}): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const text = replacePlaceholders(sql, 'mysql', (name, type) => {
    let value = Object.hasOwn(params, name) ? params[name] : null;
    if (/^\s*(Nullable\s*\(\s*)?Array\s*\(/i.test(type)) value = Array.isArray(value) && value.length ? value : [null];
    if (typeof value === 'boolean') value = value ? 1 : 0;
    values.push(value);
    return '?';
  });
  return { text, values };
}

/** Type names the dashboards understand (numbers, dates and times), by MySQL column type. */
const TYPE_NAMES: Record<number, string> = {
  0: 'DECIMAL', 246: 'DECIMAL', 1: 'TINYINT', 2: 'SMALLINT', 3: 'INTEGER', 9: 'INTEGER', 8: 'BIGINT', 4: 'FLOAT', 5: 'DOUBLE',
  7: 'TIMESTAMP', 12: 'DATETIME', 10: 'DATE', 14: 'DATE', 11: 'TIME', 13: 'SMALLINT', 245: 'JSON', 16: 'BIT',
};

/** A value as the platform keeps it: exact numbers from their text, binary as hex, JSON as its text. */
function value(v: unknown, type: number | undefined): unknown {
  if (v === null || v === undefined) return null;
  if (type === 8) return exactInteger(v);
  if (type === 0 || type === 246) return exactDecimal(v);
  if (Buffer.isBuffer(v)) return `0x${v.subarray(0, 64).toString('hex')}${v.length > 64 ? '…' : ''}`;
  if (typeof v === 'object' && !(v instanceof Date)) return JSON.stringify(v);
  return v;
}

/** The parts of a mysql:// address, so the user and the password never come from it. */
function target(url: string): { host: string; port: number; database?: string; ssl?: { rejectUnauthorized: boolean } } {
  const u = new URL(url);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  const mode = (u.searchParams.get('ssl') ?? u.searchParams.get('sslmode') ?? '').toLowerCase();
  const ssl = ['true', 'require', 'required', 'prefer'].includes(mode) ? { rejectUnauthorized: false } : ['verify', 'verify-ca', 'verify-full', 'verify_identity'].includes(mode) ? { rejectUnauthorized: true } : undefined;
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 3306, ...(database ? { database } : {}), ...(ssl ? { ssl } : {}) };
}

/** The session's SQL mode without the two modes that change how quotes and backslashes read. */
const SAFE_SQL_MODE = `SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','), ',NO_BACKSLASH_ESCAPES,', ','), ',,', ','))`;

export function createMysqlConnector(settings: ConnectionSettings, password: string, context: ConnectorContext = {}): Connector {
  const where = target(settings.url);
  const databases = settings.databases ?? [];
  const pool = mysql.createPool({
    host: where.host,
    port: where.port,
    user: settings.username,
    password,
    ...(settings.defaultDatabase || databases[0] || where.database ? { database: settings.defaultDatabase || databases[0] || where.database } : {}),
    ...(where.ssl ? { ssl: where.ssl } : {}),
    connectionLimit: Math.max(1, settings.maxConcurrent),
    connectTimeout: 10_000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    multipleStatements: false,
    charset: 'utf8mb4',
  });
  const gate = new Gate(settings.maxConcurrent);
  /** MariaDB limits statements in seconds (max_statement_time); MySQL in milliseconds (max_execution_time). */
  let flavour: Promise<'mysql' | 'mariadb'> | undefined;
  const flavourOf = (conn: mysql.PoolConnection) => {
    flavour ??= conn.query('SELECT VERSION() AS v').then(([rows]) => (/mariadb/i.test(String((rows as { v: string }[])[0]?.v)) ? 'mariadb' : 'mysql'));
    flavour.catch(() => {
      flavour = undefined;
    });
    return flavour;
  };

  /** Stops one statement, from a connection of the pool. */
  const kill = async (threadId: number) => {
    try {
      const other = await pool.getConnection();
      try {
        await other.query(`KILL QUERY ${Math.floor(threadId)}`);
      } finally {
        other.release();
      }
    } catch {
      // The statement's own time limit stops it anyway.
    }
  };

  async function runOnce(sql: string, values: unknown[], options: QueryOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new UserError('The query was cancelled.');
    const conn = await pool.getConnection();
    let broken = false;
    let timedOut = false;
    let cancelled = false;
    const stop = () => {
      cancelled = true;
      void kill(conn.threadId);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      broken = true;
      void kill(conn.threadId);
    }, options.timeoutMs + STOP_AFTER_MS);
    options.signal?.addEventListener('abort', stop, { once: true });
    const started = performance.now();
    try {
      await conn.query(SAFE_SQL_MODE);
      if ((await flavourOf(conn)) === 'mariadb') await conn.query(`SET SESSION max_statement_time = ${Math.max(0.001, options.timeoutMs / 1000)}`);
      else await conn.query(`SET SESSION max_execution_time = ${Math.max(1, Math.ceil(options.timeoutMs))}`);
      await conn.query('START TRANSACTION READ ONLY');
      const maxBytes = options.maxBytes ?? RESULT_BYTES.dashboard;
      const statementStarted = performance.now();
      const result = await new Promise<{ fields: FieldPacket[]; rows: unknown[][]; truncated: boolean }>((resolve, reject) => {
        let fields: FieldPacket[] = [];
        const rows: unknown[][] = [];
        let bytes = 0;
        let done = false;
        const finish = (truncated: boolean) => {
          if (done) return;
          done = true;
          resolve({ fields, rows, truncated });
        };
        // The connection under the promise wrapper streams rows as events.
        const core = (conn as unknown as { connection: CoreConnection }).connection;
        const q = core.query({ sql, values, rowsAsArray: true });
        q.on('fields', (f: FieldPacket[]) => {
          fields = f;
        });
        q.on('result', (row: unknown) => {
          if (done) return;
          const cells = (row as unknown[]).map((v, i) => value(v, fields[i]?.columnType));
          bytes += JSON.stringify(cells).length;
          if (rows.length >= options.maxRows || bytes > maxBytes) {
            // Past the limit: the rest of the result is not read; the connection is closed rather than drained.
            broken = true;
            finish(true);
            core.destroy();
            return;
          }
          rows.push(cells);
        });
        q.on('error', (err: Error) => {
          if (done) return;
          done = true;
          reject(err);
        });
        q.on('end', () => finish(false));
      });
      // A stopped statement may still end with a row (BENCHMARK and SLEEP return one when the server's limit
      // or a KILL stops them): it was stopped all the same, and its row is not a result.
      if (cancelled || options.signal?.aborted) throw new UserError('The query was cancelled.');
      if (timedOut || performance.now() - statementStarted >= options.timeoutMs) {
        throw new UserError(`The query took longer than ${Math.round(options.timeoutMs / 1000)} s. Filter by date, aggregate more or read fewer columns.`);
      }
      if (!broken) await conn.query('ROLLBACK');
      const columns: ColumnInfo[] = result.fields.map((f) => ({ name: f.name, type: TYPE_NAMES[f.columnType ?? -1] ?? 'VARCHAR' }));
      return { columns, rows: result.rows, truncated: result.truncated, elapsedMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (!broken) {
        await conn.query('ROLLBACK').catch(() => {
          broken = true;
        });
      }
      if (cancelled || options.signal?.aborted) throw new UserError('The query was cancelled.');
      if (timedOut) throw new UserError(`The query took longer than ${Math.round(options.timeoutMs / 1000)} s. Filter by date, aggregate more or read fewer columns.`);
      throw mysqlError(err);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      if (broken) conn.destroy();
      else conn.release();
    }
  }

  const slotted = <T>(options: QueryOptions, fn: () => Promise<T>): Promise<T> =>
    context.slots && context.connectionId
      ? context.slots.run(context.connectionId, { size: settings.maxConcurrent, holdMs: options.timeoutMs + STOP_AFTER_MS, waitMs: options.timeoutMs, signal: options.signal }, fn)
      : fn();

  const run = (sql: string, options: QueryOptions) => {
    const bound = bindMysql(sql, options.params);
    return gate.run(() => slotted(options, () => runOnce(bound.text, bound.values, options)), options.signal, options.timeoutMs);
  };

  const internal = (sql: string, params: Record<string, unknown> = {}) => run(sql, { params, maxRows: 10_000, timeoutMs: settings.timeoutMs });

  return {
    dialect: 'mysql',
    async listDatabases() {
      const r = await internal(
        `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
          WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') ORDER BY 1`,
      );
      return r.rows.map((row) => String(row[0]));
    },
    async listTables(dbs: readonly string[]): Promise<TableInfo[]> {
      if (!dbs.length) return [];
      const r = await internal(
        `SELECT TABLE_SCHEMA, TABLE_NAME, CASE WHEN TABLE_TYPE = 'VIEW' THEN 'view' ELSE COALESCE(ENGINE, 'table') END, TABLE_ROWS, TABLE_COMMENT
           FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ({dbs:Array(String)}) ORDER BY 1, 2`,
        { dbs: [...dbs] },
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
        `SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_COMMENT FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = {db:String} AND TABLE_NAME = {table:String} ORDER BY ORDINAL_POSITION`,
        { db: database, table },
      );
      return r.rows.map((row) => ({ name: String(row[0]), type: String(row[1]), ...(row[2] ? { comment: String(row[2]) } : {}) }));
    },
    sampleRows(database, table, rows, options = {}) {
      return run(`SELECT * FROM ${quoteName(database, 'mysql')}.${quoteName(table, 'mysql')} LIMIT ${Math.max(0, Math.floor(rows))}`, {
        maxRows: rows,
        timeoutMs: settings.timeoutMs,
        ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },
    query(sql: string, options: QueryOptions) {
      return run(sql, options);
    },
    async close() {
      await pool.end();
    },
  };
}
