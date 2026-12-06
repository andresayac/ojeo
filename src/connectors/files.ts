import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DuckDBInstance, LIST, listValue, StatementType, VARCHAR, type DuckDBConnection, type DuckDBPreparedStatement, type DuckDBResult } from '@duckdb/node-api';
import { UserError } from '../errors.js';
import { replacePlaceholders } from '../sql-guard.js';
import { Gate } from './pool.js';
import { RESULT_BYTES, type ColumnInfo, type ConnectionSettings, type Connector, type QueryOptions, type QueryResult, type TableInfo } from './types.js';

/**
 * Files a team imported (CSV, Excel, JSON), kept as tables in a DuckDB
 * database of its own: one file per team, so a team never reaches another's.
 * The database reads nothing from disk or network (external access off,
 * extensions off, settings locked), and people's queries must be a single
 * read statement, checked by DuckDB's own parser.
 */

/** The one database name file tables live under, as other connectors name theirs. */
export const FILES_DATABASE = 'files';
/** How a file store's connection row says which team it belongs to. */
export const FILES_URL_PREFIX = 'files:';
/** Tables an import fills before they become the team's table. */
export const STAGING_PREFIX = '__import_';

const SANDBOX = {
  enable_external_access: 'false',
  autoinstall_known_extensions: 'false',
  autoload_known_extensions: 'false',
  allow_community_extensions: 'false',
  lock_configuration: 'true',
  max_memory: '512MB',
  max_temp_directory_size: '2GB',
  threads: '2',
};

/** A team's database is closed after this long without use. */
const IDLE_MS = 10 * 60_000;

interface OpenStore {
  instance: Promise<DuckDBInstance>;
  /** Connections in use right now. */
  users: number;
  lastUsed: number;
}

export class FileStore {
  readonly #dir: string;
  readonly #idleMs: number;
  readonly #open = new Map<string, OpenStore>();
  #sweeper: NodeJS.Timeout | undefined;

  constructor(dir: string, options: { idleMs?: number } = {}) {
    this.#dir = dir;
    this.#idleMs = options.idleMs ?? IDLE_MS;
  }

  /** Teams whose database is open now. */
  get openTeams(): string[] {
    return [...this.#open.keys()];
  }

  #store(teamId: string): OpenStore {
    if (!/^[0-9a-f-]{36}$/i.test(teamId)) throw new Error('Invalid team for a file store.');
    let hit = this.#open.get(teamId);
    if (!hit) {
      mkdirSync(this.#dir, { recursive: true });
      const instance = DuckDBInstance.create(join(this.#dir, `${teamId}.duckdb`), SANDBOX).then(async (db) => {
        await dropLeftovers(db);
        return db;
      });
      const entry: OpenStore = { instance, users: 0, lastUsed: Date.now() };
      instance.catch(() => {
        if (this.#open.get(teamId) === entry) this.#open.delete(teamId);
      });
      this.#open.set(teamId, entry);
      hit = entry;
      this.#sweeper ??= setInterval(() => this.#sweep(), Math.max(10, Math.min(60_000, this.#idleMs / 2))).unref();
    }
    return hit;
  }

  /** Runs `fn` with a connection to the team's database, opened when needed and closed after. */
  async use<T>(teamId: string, fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    const entry = this.#store(teamId);
    entry.users += 1;
    try {
      const conn = await (await entry.instance).connect();
      try {
        return await fn(conn);
      } finally {
        conn.closeSync();
      }
    } finally {
      entry.users -= 1;
      entry.lastUsed = Date.now();
    }
  }

  /** Closes the databases nobody used for a while; the next use opens them again. */
  #sweep(): void {
    const now = Date.now();
    for (const [teamId, entry] of this.#open) {
      if (entry.users > 0 || now - entry.lastUsed < this.#idleMs) continue;
      this.#open.delete(teamId);
      void entry.instance.then((db) => db.closeSync()).catch(() => undefined);
    }
    if (!this.#open.size && this.#sweeper) {
      clearInterval(this.#sweeper);
      this.#sweeper = undefined;
    }
  }

  async closeAll(): Promise<void> {
    if (this.#sweeper) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
    const all = [...this.#open.values()];
    this.#open.clear();
    for (const entry of all) {
      try {
        (await entry.instance).closeSync();
      } catch {
        // Already closed.
      }
    }
  }
}

/** Staging tables left by an import that did not finish (the process stopped): they go when the store opens. */
async function dropLeftovers(db: DuckDBInstance): Promise<void> {
  const conn = await db.connect();
  try {
    const left = await conn.runAndReadAll(
      `SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' AND starts_with(table_name, '${STAGING_PREFIX}')`,
    );
    for (const [name] of left.getRowsJson() as [string][]) {
      await conn.run(`DROP TABLE IF EXISTS "${name.replace(/"/g, '""')}"`);
    }
  } finally {
    conn.closeSync();
  }
}

/** DuckDB's type for a placeholder written the platform's way ({from:Date}, {brands:Array(String)}). */
export function duckType(type: string): string {
  const t = type.replace(/\s+/g, '');
  const inner = /^(?:Nullable|LowCardinality)\((.*)\)$/i.exec(t);
  if (inner) return duckType(inner[1]!);
  const array = /^Array\((.*)\)$/i.exec(t);
  if (array) return `${duckType(array[1]!)}[]`;
  if (/^Date(32)?$/i.test(t)) return 'DATE';
  if (/^(DateTime|Timestamp)/i.test(t)) return 'TIMESTAMP';
  if (/^(U?Int(8|16|32|64|128|256)?|Integer|BigInt|SmallInt|TinyInt)$/i.test(t)) return 'BIGINT';
  if (/^(Float(32|64)?|Double|Real|Decimal)/i.test(t)) return 'DOUBLE';
  if (/^Bool(ean)?$/i.test(t)) return 'BOOLEAN';
  return 'VARCHAR';
}

/**
 * {name:Type} placeholders become typed DuckDB parameters ($name). Only a
 * placeholder whose type is a value type is one: a struct literal such as
 * {a: 1} or {a: x} stays as written, and so does text in strings and comments.
 */
export function translatePlaceholders(sql: string): string {
  return replacePlaceholders(sql, 'duckdb', (name, type) => `CAST($${name} AS ${duckType(type)})`);
}

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|DECIMAL|FLOAT|DOUBLE)/;

/** Numbers as numbers when they are exact; everything else as DuckDB writes it in JSON (dates as 2026-11-01). */
function plain(value: unknown, type: string): unknown {
  if (typeof value !== 'string' || !NUMERIC.test(type)) return value;
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  if (/^-?\d+$/.test(value)) return Number.isSafeInteger(n) ? n : value;
  if (n === 0) return 0;
  const scale = value.split('.')[1]?.length;
  // A decimal becomes a number when the number reads back as the same digits.
  return scale !== undefined && !/e/i.test(value) && scale <= 100 ? (n.toFixed(scale) === value ? n : value) : n;
}

/** DuckDB's message, without the "Parser Error: " kind in front, as an error the person can fix. */
function asUserError(err: unknown): Error {
  if (err instanceof UserError) return err;
  return new UserError(err instanceof Error ? err.message.replace(/^[A-Za-z ]+Error: /, '') : String(err));
}

/** Runs one read statement with a time limit, a row and byte limit and a way to stop it. */
async function runRead(conn: DuckDBConnection, sql: string, options: QueryOptions): Promise<QueryResult> {
  const started = Date.now();
  const maxBytes = options.maxBytes ?? RESULT_BYTES.dashboard;
  if (options.signal?.aborted) throw new UserError('The query was cancelled.');
  let timedOut = false;
  const stop = () => conn.interrupt();
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  options.signal?.addEventListener('abort', stop, { once: true });
  let result: DuckDBResult | undefined;
  try {
    // Parse and bind errors (an unknown column, a typo) are the person's to fix.
    let prepared: DuckDBPreparedStatement;
    try {
      const extracted = await conn.extractStatements(translatePlaceholders(sql));
      if (extracted.count !== 1) throw new UserError('Send one statement at a time.');
      prepared = await extracted.prepare(0);
    } catch (err) {
      throw asUserError(err);
    }
    if (prepared.statementType !== StatementType.SELECT) {
      throw new UserError('Only read queries are allowed (SELECT, WITH or FROM). Imported files cannot be changed with SQL.');
    }
    const params = options.params ?? {};
    for (let i = 1; i <= prepared.parameterCount; i++) {
      const name = prepared.parameterName(i);
      const value = params[name];
      if (value === undefined) {
        throw new UserError(`The query needs a value for the parameter "${name}". Pass one in params for every {name:Type} placeholder.`, 'invalid', 'query.missing_param', {
          p1: name,
        });
      }
      if (value === null) prepared.bindNull(i);
      else if (Array.isArray(value)) prepared.bindList(i, listValue(value.map(String)), LIST(VARCHAR));
      else prepared.bindVarchar(i, String(value));
    }
    // Streamed, so only the rows kept are ever held: the rest of the result is never built.
    result = await prepared.stream();
    const names = result.columnNames();
    const types = result.columnTypes().map((t) => t.toString());
    const rows: unknown[][] = [];
    let truncated = false;
    let bytes = 0;
    read: for await (const chunk of result.yieldRowsJson()) {
      for (const row of chunk) {
        const size = JSON.stringify(row).length + 1;
        if (rows.length >= options.maxRows || bytes + size > maxBytes) {
          truncated = true;
          break read;
        }
        bytes += size;
        rows.push(row.map((v, i) => plain(v, types[i]!)));
      }
    }
    return { columns: names.map((name, i) => ({ name, type: types[i]! })), rows, truncated, elapsedMs: Date.now() - started };
  } catch (err) {
    if (options.signal?.aborted) throw new UserError('The query was cancelled.');
    if (timedOut) throw new UserError(`The query took longer than ${Math.round(options.timeoutMs / 1000)} s and was stopped.`);
    throw asUserError(err);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
    try {
      result?.closeSync();
    } catch {
      // Already closed.
    }
  }
}

/** A value as the appender takes it: DuckDB casts the text to the column's type. Lists and objects go as JSON text. */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/** Rows read elsewhere, as a temporary table: each column typed as its source said (lists as text). */
async function loadTable(conn: DuckDBConnection, table: NonNullable<QueryOptions['tables']>[number]): Promise<void> {
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const types = table.columns.map((c) => {
    const t = duckType(c.type);
    return t.endsWith('[]') ? 'VARCHAR' : t;
  });
  await conn.run(`CREATE TEMP TABLE ${quote(table.name)} (${table.columns.map((c, i) => `${quote(c.name)} ${types[i]}`).join(', ')})`);
  const appender = await conn.createAppender(table.name, 'main', 'temp');
  try {
    for (const row of table.rows) {
      for (let i = 0; i < table.columns.length; i++) {
        const v = row[i];
        if (v === null || v === undefined) appender.appendNull();
        else appender.appendVarchar(asText(v));
      }
      appender.endRow();
    }
    appender.flushSync();
  } catch (err) {
    throw new UserError(`The rows of "${table.name}" could not be combined: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    appender.closeSync();
  }
}

/** A team's imported files, seen as one more connection with one database named "files". */
export function fileConnector(store: FileStore, settings: ConnectionSettings): Connector {
  const teamId = settings.url.startsWith(FILES_URL_PREFIX) ? settings.url.slice(FILES_URL_PREFIX.length) : '';
  const gate = new Gate(settings.maxConcurrent);
  const withConnection = <T>(run: (conn: DuckDBConnection) => Promise<T>, signal?: AbortSignal): Promise<T> =>
    gate.run(() => store.use(teamId, run), signal, settings.timeoutMs);
  return {
    dialect: 'duckdb',
    async listDatabases() {
      return [FILES_DATABASE];
    },
    async listTables(): Promise<TableInfo[]> {
      return withConnection(async (conn) => {
        const r = await conn.runAndReadAll(
          "SELECT table_name, estimated_size, comment FROM duckdb_tables() WHERE schema_name = 'main' AND NOT internal ORDER BY table_name",
        );
        // Tables starting with "__" are an import in progress.
        return (r.getRowsJson() as [string, string | number, string | null][]).filter(([name]) => !name.startsWith('__')).map(([name, size, comment]) => ({
          database: FILES_DATABASE,
          name,
          engine: 'DuckDB',
          rows: Number(size),
          comment: comment ?? '',
        }));
      });
    },
    async describeTable(_database, table): Promise<ColumnInfo[]> {
      return withConnection(async (conn) => {
        const r = await conn.runAndReadAll(
          "SELECT column_name, data_type, comment FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = $1 ORDER BY column_index",
          [table],
        );
        return (r.getRowsJson() as [string, string, string | null][]).map(([name, type, comment]) => ({ name, type, ...(comment ? { comment } : {}) }));
      });
    },
    async sampleRows(_database, table, n, options = {}) {
      return withConnection(
        (conn) =>
          runRead(conn, `SELECT * FROM "${table.replace(/"/g, '""')}"`, {
            maxRows: n,
            timeoutMs: settings.timeoutMs,
            ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          }),
        options.signal,
      );
    },
    async query(sql, options) {
      return withConnection(async (conn) => {
        // Rows from other connections, as temporary tables of this connection only: they go when it closes.
        for (const table of options.tables ?? []) await loadTable(conn, table);
        return runRead(conn, sql, options);
      }, options.signal);
    },
    async close() {
      // The store keeps each team's database open while it is in use.
    },
  };
}
