import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DuckDBInstance, LIST, listValue, StatementType, VARCHAR, type DuckDBConnection } from '@duckdb/node-api';
import { UserError } from '../errors.js';
import type { ColumnInfo, ConnectionSettings, Connector, QueryOptions, QueryResult, TableInfo } from './types.js';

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

const SANDBOX = {
  enable_external_access: 'false',
  autoinstall_known_extensions: 'false',
  autoload_known_extensions: 'false',
  allow_community_extensions: 'false',
  lock_configuration: 'true',
  max_memory: '512MB',
  threads: '2',
};

export class FileStore {
  readonly #dir: string;
  readonly #open = new Map<string, Promise<DuckDBInstance>>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** The team's database, opened once per process. */
  instance(teamId: string): Promise<DuckDBInstance> {
    if (!/^[0-9a-f-]{36}$/i.test(teamId)) throw new Error('Invalid team for a file store.');
    let hit = this.#open.get(teamId);
    if (!hit) {
      mkdirSync(this.#dir, { recursive: true });
      hit = DuckDBInstance.create(join(this.#dir, `${teamId}.duckdb`), SANDBOX);
      hit.catch(() => this.#open.delete(teamId));
      this.#open.set(teamId, hit);
    }
    return hit;
  }

  async connect(teamId: string): Promise<DuckDBConnection> {
    return (await this.instance(teamId)).connect();
  }

  async closeAll(): Promise<void> {
    const all = [...this.#open.values()];
    this.#open.clear();
    for (const p of all) {
      try {
        (await p).closeSync();
      } catch {
        // Already closed.
      }
    }
  }
}

/** DuckDB's type for a placeholder written the platform's way ({from:Date}, {brands:Array(String)}). */
export function duckType(type: string): string {
  const t = type.replace(/\s+/g, '');
  const inner = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(t);
  if (inner) return duckType(inner[1]!);
  const array = /^Array\((.*)\)$/.exec(t);
  if (array) return `${duckType(array[1]!)}[]`;
  if (/^Date(32)?$/.test(t)) return 'DATE';
  if (/^DateTime/.test(t)) return 'TIMESTAMP';
  if (/^U?Int(8|16|32|64|128|256)$/.test(t)) return 'BIGINT';
  if (/^(Float(32|64)|Decimal)/.test(t)) return 'DOUBLE';
  if (/^Bool(ean)?$/.test(t)) return 'BOOLEAN';
  return 'VARCHAR';
}

/** {name:Type} placeholders become typed DuckDB parameters ($name). Text inside quotes is left alone. */
export function translatePlaceholders(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"') {
      const end = sql.indexOf(ch, i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '{') {
      const m = /^\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{}]+?)\s*\}/.exec(sql.slice(i));
      if (m) {
        out += `CAST($${m[1]} AS ${duckType(m[2]!)})`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|DECIMAL|FLOAT|DOUBLE)/;

/** Numbers as numbers when they fit; everything else as DuckDB writes it in JSON (dates as 2026-11-01). */
function plain(value: unknown, type: string): unknown {
  if (typeof value === 'string' && NUMERIC.test(type)) {
    const n = Number(value);
    return Number.isFinite(n) && (Math.abs(n) <= Number.MAX_SAFE_INTEGER || !/^-?\d+$/.test(value)) ? n : value;
  }
  return value;
}

/** Runs one read statement with a time limit, a row limit and a way to stop it. */
async function runRead(conn: DuckDBConnection, sql: string, options: QueryOptions): Promise<QueryResult> {
  const started = Date.now();
  const extracted = await conn.extractStatements(translatePlaceholders(sql));
  if (extracted.count !== 1) throw new UserError('Send one statement at a time.');
  const prepared = await extracted.prepare(0);
  if (prepared.statementType !== StatementType.SELECT) {
    throw new UserError('Only read queries are allowed (SELECT, WITH or FROM). Imported files cannot be changed with SQL.');
  }
  const params = options.params ?? {};
  for (let i = 1; i <= prepared.parameterCount; i++) {
    const name = prepared.parameterName(i);
    const value = params[name];
    if (value === undefined || value === null) prepared.bindNull(i);
    else if (Array.isArray(value)) prepared.bindList(i, listValue(value.map(String)), LIST(VARCHAR));
    else prepared.bindVarchar(i, String(value));
  }
  const stop = () => conn.interrupt();
  const timer = setTimeout(stop, options.timeoutMs);
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    const reader = await prepared.runAndReadUntil(options.maxRows + 1);
    const names = reader.columnNames();
    const types = reader.columnTypes().map((t) => t.toString());
    const all = reader.getRowsJson() as unknown[][];
    const rows = all.slice(0, options.maxRows).map((r) => r.map((v, i) => plain(v, types[i]!)));
    return {
      columns: names.map((name, i) => ({ name, type: types[i]! })),
      rows,
      truncated: all.length > options.maxRows,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    if (options.signal?.aborted) throw new UserError('The query was cancelled.');
    if (Date.now() - started >= options.timeoutMs) throw new UserError(`The query took longer than ${Math.round(options.timeoutMs / 1000)} s and was stopped.`);
    throw new UserError(err instanceof Error ? err.message.replace(/^[A-Za-z ]+Error: /, '') : String(err));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
  }
}

/** A team's imported files, seen as one more connection with one database named "files". */
export function fileConnector(store: FileStore, settings: ConnectionSettings): Connector {
  const teamId = settings.url.startsWith(FILES_URL_PREFIX) ? settings.url.slice(FILES_URL_PREFIX.length) : '';
  const withConnection = async <T>(run: (conn: DuckDBConnection) => Promise<T>): Promise<T> => {
    const conn = await store.connect(teamId);
    try {
      return await run(conn);
    } finally {
      conn.closeSync();
    }
  };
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
    async sampleRows(_database, table, n) {
      return withConnection((conn) => runRead(conn, `SELECT * FROM "${table.replace(/"/g, '""')}"`, { maxRows: n, timeoutMs: settings.timeoutMs }));
    },
    async query(sql, options) {
      return withConnection((conn) => runRead(conn, sql, options));
    },
    async close() {
      // The store keeps the database open for the whole process.
    },
  };
}
