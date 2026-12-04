import { ClickHouseError, ClickHouseLogLevel, createClient, type ClickHouseSettings, type Row } from '@clickhouse/client';
import { UserError } from '../errors.js';
import type { ColumnInfo, ConnectionSettings, Connector, QueryOptions, QueryResult, TableInfo } from './types.js';

const HINTS: Record<string, string> = {
  '47': 'Use describe_table to check the column names.',
  '60': 'Use list_tables to see the tables this team can read.',
  '62': 'Check the SQL syntax (ClickHouse dialect).',
  '81': 'Use get_workspace to see the databases of this connection.',
  '159': 'Filter by date, aggregate, or read fewer columns.',
  '164': 'Only read queries are allowed.',
  '181': 'This table engine does not support FINAL; remove it.',
  '184': 'An aggregate function cannot be nested inside another or used in WHERE; use HAVING or a subquery.',
  '215': 'Every selected column must be aggregated or listed in GROUP BY.',
  '241': 'The query needs too much memory: filter by date or aggregate more.',
  '456': 'Pass a value in params for every {name:Type} placeholder.',
  '457': 'A parameter value does not match the type in its {name:Type} placeholder.',
  '497': "The connection's credential has no access to that object.",
};

const NUMERIC_TYPE = /^(Nullable\()?(LowCardinality\()?(U?Int(8|16|32|64|128|256)|Float(32|64)|Decimal)/;

class Semaphore {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = Math.max(1, size);
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free += 1;
    }
  }
}

function translate(err: unknown): Error {
  if (err instanceof ClickHouseError) {
    const text = (err.message.split('\n')[0] ?? '')
      .replace(/\s*\(version [^)]*\)\.?\s*$/, '')
      .replace(/^Code: \d+\.\s*/, '')
      .replace(/^DB::Exception:\s*/, '')
      .slice(0, 600);
    const hint = HINTS[err.code];
    return new UserError(`ClickHouse error ${err.code}${err.type ? ` (${err.type})` : ''}: ${text}${hint ? ` ${hint}` : ''}`);
  }
  if (err instanceof Error && /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ECONNRESET|socket hang up/i.test(err.message)) {
    return new UserError(`Cannot reach the database server (${err.message}). Check the address, the network or the VPN.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function createClickHouseConnector(settings: ConnectionSettings, password: string): Connector {
  const client = createClient({
    url: settings.url,
    username: settings.username,
    password,
    ...(settings.defaultDatabase ? { database: settings.defaultDatabase } : {}),
    application: 'plataforma-tableros',
    request_timeout: settings.timeoutMs + 15_000,
    max_open_connections: Math.max(1, settings.maxConcurrent),
    // Errors are translated and stored in query_log; the client's own log
    // would print every failed query, with its settings, to the console.
    log: { level: ClickHouseLogLevel.OFF },
  });
  const gate = new Semaphore(settings.maxConcurrent);
  // A credential whose profile is readonly=1 rejects any per-query setting.
  // Then limits rely on the client side: row cap and abort on timeout.
  let sendSettings = true;

  const querySettings = (timeoutMs: number): ClickHouseSettings => ({
    readonly: '2',
    max_execution_time: Math.ceil(timeoutMs / 1000),
    cancel_http_readonly_queries_on_client_close: 1,
    output_format_json_quote_64bit_integers: 0,
  });

  async function runOnce(sql: string, options: QueryOptions): Promise<QueryResult> {
    const { params, maxRows, timeoutMs, signal } = options;
    if (signal?.aborted) throw new UserError('The query was cancelled.');
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs + 2_000);
    const started = performance.now();
    let resultSet: { close(): void } | undefined;
    try {
      const rs = await client.query({
        query: sql,
        format: 'JSONCompactEachRowWithNamesAndTypes',
        abort_signal: ctrl.signal,
        ...(params && Object.keys(params).length ? { query_params: params } : {}),
        ...(sendSettings ? { clickhouse_settings: querySettings(timeoutMs) } : {}),
      });
      resultSet = rs;
      let names: string[] | undefined;
      let types: string[] | undefined;
      const rows: unknown[][] = [];
      let truncated = false;
      read: for await (const batch of rs.stream()) {
        for (const row of batch as Row[]) {
          const values = row.json() as unknown[];
          if (!names) {
            names = values as string[];
            continue;
          }
          if (!types) {
            types = values as string[];
            continue;
          }
          if (rows.length >= maxRows) {
            truncated = true;
            break read;
          }
          rows.push(values);
        }
      }
      const columns: ColumnInfo[] = (names ?? []).map((name, i) => ({ name, type: types?.[i] ?? '' }));
      // 64-bit integers and decimals come quoted when the profile ignores our settings.
      const numeric = columns.map((c) => NUMERIC_TYPE.test(c.type));
      if (numeric.some(Boolean)) {
        for (const row of rows) {
          for (let i = 0; i < row.length; i++) {
            const v = row[i];
            if (numeric[i] && typeof v === 'string' && v !== '') {
              const n = Number(v);
              if (Number.isFinite(n)) row[i] = n;
            }
          }
        }
      }
      return { columns, rows, truncated, elapsedMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (timedOut) {
        throw new UserError(
          `The query took longer than ${Math.round(timeoutMs / 1000)} s and was stopped. Filter by date, aggregate, or read fewer columns.`,
        );
      }
      if (signal?.aborted) throw new UserError('The query was cancelled.');
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resultSet?.close();
    }
  }

  async function run(sql: string, options: QueryOptions): Promise<QueryResult> {
    return gate.run(async () => {
      try {
        return await runOnce(sql, options);
      } catch (err) {
        // Only the "cannot modify setting" flavour of READONLY means the profile
        // forbids settings; a write attempt also returns 164 and must not retry.
        if (
          sendSettings &&
          err instanceof ClickHouseError &&
          err.code === '164' &&
          /Cannot modify '[^']+' setting in readonly mode/i.test(err.message)
        ) {
          sendSettings = false;
          try {
            return await runOnce(sql, options);
          } catch (retryErr) {
            throw translate(retryErr);
          }
        }
        throw translate(err);
      }
    });
  }

  const internal = (sql: string, params?: Record<string, unknown>) =>
    run(sql, { maxRows: 100_000, timeoutMs: settings.timeoutMs, ...(params ? { params } : {}) });

  return {
    dialect: 'clickhouse',
    async listDatabases() {
      const r = await internal(
        "SELECT name FROM system.databases WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema') ORDER BY name",
      );
      return r.rows.map((row) => String(row[0]));
    },

    async listTables(databases) {
      if (!databases.length) return [];
      const r = await internal(
        `SELECT database, name, engine, total_rows, comment
         FROM system.tables
         WHERE database IN {dbs:Array(String)} AND NOT is_temporary
         ORDER BY database, name`,
        { dbs: [...databases] },
      );
      return r.rows.map(
        ([database, name, engine, rows, comment]): TableInfo => ({
          database: String(database),
          name: String(name),
          engine: String(engine),
          rows: rows === null || rows === undefined ? null : Number(rows),
          comment: String(comment ?? ''),
        }),
      );
    },

    async describeTable(database, table) {
      const r = await internal(
        `SELECT name, type, comment FROM system.columns
         WHERE database = {db:String} AND table = {t:String}
         ORDER BY position`,
        { db: database, t: table },
      );
      return r.rows.map(([name, type, comment]) => ({
        name: String(name),
        type: String(type),
        ...(comment ? { comment: String(comment) } : {}),
      }));
    },

    async sampleRows(database, table, rows) {
      return run('SELECT * FROM {db:Identifier}.{t:Identifier} LIMIT {n:UInt32}', {
        params: { db: database, t: table, n: rows },
        maxRows: rows,
        timeoutMs: settings.timeoutMs,
      });
    },

    query: run,

    async close() {
      await client.close();
    },
  };
}
