import { ClickHouseError, ClickHouseLogLevel, createClient, type ClickHouseSettings, type ResultSet, type Row } from '@clickhouse/client';
import { UserError } from '../errors.js';
import { checkParsedQuery } from '../sql-guard.js';
import { Gate, notAnswering, Silence } from './pool.js';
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

/** Lines of EXPLAIN AST read at most: a query whose tree is longer is not run. */
const MAX_AST_LINES = 20_000;
/** A statement still running this long after its time limit is stopped from here. */
const STOP_AFTER_MS = 2_000;

function cleanServerText(text: string): string {
  return (text.split('\n')[0] ?? '')
    .replace(/\s*\(version [^)]*\)\.?\s*$/, '')
    .replace(/^Code: \d+\.\s*/, '')
    .replace(/^DB::Exception:\s*/, '')
    .slice(0, 600);
}

function translate(err: unknown): Error {
  if (err instanceof UserError) return err;
  if (err instanceof ClickHouseError) {
    const hint = HINTS[err.code];
    return new UserError(`ClickHouse error ${err.code}${err.type ? ` (${err.type})` : ''}: ${cleanServerText(err.message)}${hint ? ` ${hint}` : ''}`);
  }
  if (err instanceof Error && /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ECONNRESET|socket hang up/i.test(err.message)) {
    return new UserError(`Cannot reach the database server (${err.message}). Check the address, the network or the VPN.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** An error the server wrote into the body after the result had started, instead of a row. */
function brokenResult(text: string): UserError {
  const shown = cleanServerText(text) || text.slice(0, 600);
  return new UserError(`ClickHouse stopped while sending the result: ${shown}`, 'invalid', 'query.broken_result', { p1: shown });
}

const SERVER_ERROR = /^Code: \d+\. DB::Exception: /;

type Convert = (value: unknown) => unknown;

/** A decimal written as text becomes a number when the number reads back as the same text. */
const decimal: Convert = (v) => {
  if (typeof v !== 'string') return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (n === 0) return 0;
  const scale = v.split('.')[1]?.length ?? 0;
  return scale <= 100 && n.toFixed(scale) === v.replace(/^\+/, '') ? n : v;
};
/** A 64-bit or larger integer, quoted by the server, becomes a number when it is exact. */
const bigInteger: Convert = (v) => (typeof v === 'string' && /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : v);
const float: Convert = (v) => (typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : v);

/** How to turn a column's values into numbers, by its ClickHouse type; undefined when they stay as they come. */
function converter(type: string): Convert | undefined {
  const t = type.trim();
  const wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(t);
  if (wrapped) return converter(wrapped[1]!);
  const array = /^Array\((.*)\)$/.exec(t);
  if (array) {
    const inner = converter(array[1]!);
    return inner ? (v) => (Array.isArray(v) ? v.map(inner) : v) : undefined;
  }
  if (/^U?Int(64|128|256)$/.test(t)) return bigInteger;
  if (/^Decimal/.test(t)) return decimal;
  if (/^(Float(32|64)|U?Int(8|16|32))$/.test(t)) return float;
  return undefined;
}

/** Which settings the credential's profile lets queries send. */
type SettingsMode = 'all' | 'base' | 'none';

export function createClickHouseConnector(settings: ConnectionSettings, password: string, context: ConnectorContext = {}): Connector {
  const client = createClient({
    url: settings.url,
    username: settings.username,
    password,
    ...(settings.defaultDatabase ? { database: settings.defaultDatabase } : {}),
    application: 'dashboard-platform',
    request_timeout: settings.timeoutMs + 15_000,
    max_open_connections: Math.max(1, settings.maxConcurrent),
    // Errors are translated and stored in query_log; the client's own log
    // would print every failed query, with its settings, to the console.
    log: { level: ClickHouseLogLevel.OFF },
  });
  const gate = new Gate(settings.maxConcurrent);
  // Taken as not answering for about one time limit (5 to 15 s): no sooner could a query tell otherwise.
  const silence = new Silence(2, Math.min(15_000, Math.max(5_000, settings.timeoutMs)));
  /** Errors that mean nothing answered at that address: no server, no route, a dropped connection. */
  const unreachable = (err: unknown) => err instanceof Error && /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|socket hang up/i.test(err.message);

  const settingsFor = (mode: SettingsMode, timeoutMs: number, maxRows: number, maxBytes: number): ClickHouseSettings | undefined => {
    if (mode === 'none') return undefined;
    const base: ClickHouseSettings = {
      readonly: '2',
      max_execution_time: Math.ceil(timeoutMs / 1000),
      cancel_http_readonly_queries_on_client_close: 1,
      // 64-bit integers and decimals come quoted, so no digit is lost: they become numbers below when exact.
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
    };
    if (mode === 'base') return base;
    // The server stops building the result past the limits; the rows read here are counted again below.
    // Its bytes are counted in memory, which can be several times the text: the text budget stops first.
    return { ...base, max_result_rows: String(maxRows + 1), max_result_bytes: String(maxBytes * 10), result_overflow_mode: 'break' };
  };

  // Decided once, with a query the platform writes, before the first query of a person:
  // a credential whose profile is readonly=1 rejects any setting; one with constraints may
  // reject the result limits. Afterwards an error 164 from a query is an ordinary error.
  let mode: Promise<SettingsMode> | undefined;
  const settingsMode = (): Promise<SettingsMode> => {
    if (!mode) {
      const decided = (async (): Promise<SettingsMode> => {
        for (const candidate of ['all', 'base'] as const) {
          try {
            const rs = await client.query({
              query: 'SELECT 1',
              format: 'JSONCompactEachRow',
              clickhouse_settings: settingsFor(candidate, settings.timeoutMs, 1, RESULT_BYTES.tool)!,
            });
            await rs.json();
            return candidate;
          } catch (err) {
            // 164: settings cannot change in readonly mode; 452: a constraint of the profile.
            if (err instanceof ClickHouseError && (err.code === '164' || err.code === '452')) continue;
            throw err;
          }
        }
        return 'none';
      })();
      // A server that cannot be reached decides nothing: the next query asks again.
      decided.catch(() => {
        if (mode === decided) mode = undefined;
      });
      mode = decided;
    }
    return mode;
  };

  async function runOnce(sql: string, options: QueryOptions, settingsMode: SettingsMode): Promise<QueryResult> {
    const { params, maxRows, timeoutMs, signal } = options;
    const maxBytes = options.maxBytes ?? RESULT_BYTES.dashboard;
    if (signal?.aborted) throw new UserError('The query was cancelled.');
    const ctrl = new AbortController();
    let resultSet: ResultSet<'JSONCompactEachRowWithNamesAndTypes'> | undefined;
    // Before the answer starts, aborting the request stops it; once rows are streaming the
    // client no longer listens to that signal, and closing the result set stops the reading.
    const stop = () => {
      ctrl.abort();
      resultSet?.close();
    };
    signal?.addEventListener('abort', stop, { once: true });
    let timedOut = false;
    let heard = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs + STOP_AFTER_MS);
    const started = performance.now();
    try {
      const clickhouseSettings = settingsFor(settingsMode, timeoutMs, maxRows, maxBytes);
      const rs = await client.query({
        query: sql,
        format: 'JSONCompactEachRowWithNamesAndTypes',
        abort_signal: ctrl.signal,
        ...(params && Object.keys(params).length ? { query_params: params } : {}),
        ...(clickhouseSettings ? { clickhouse_settings: clickhouseSettings } : {}),
      });
      resultSet = rs;
      heard = true;
      if (timedOut || signal?.aborted) rs.close();
      let names: string[] | undefined;
      let types: string[] | undefined;
      const rows: unknown[][] = [];
      let truncated = false;
      let bytes = 0;
      read: for await (const batch of rs.stream()) {
        for (const row of batch as Row[]) {
          // Before 25.x, a query WITH TOTALS (or with extremes) adds a blank line and then
          // the totals row. Later versions leave them out of this format: stopping at the
          // blank line gives the same rows on every version.
          if (names && types && row.text.trim() === '') break read;
          let values: unknown;
          try {
            values = JSON.parse(row.text);
          } catch {
            throw brokenResult(row.text);
          }
          if (!Array.isArray(values) || (names && values.length !== names.length)) throw brokenResult(row.text);
          if (!names || !types) {
            if (!values.every((v) => typeof v === 'string')) throw brokenResult(row.text);
            if (!names) names = values as string[];
            else types = values as string[];
            continue;
          }
          bytes += row.text.length + 1;
          if (rows.length >= maxRows || bytes > maxBytes) {
            truncated = true;
            break read;
          }
          rows.push(values);
        }
      }
      // A server that writes errors in the output format ends the body with ["Code: …"]:
      // with one column it reads like a row.
      if (!truncated && names?.length === 1 && rows.length && typeof rows.at(-1)![0] === 'string' && SERVER_ERROR.test(rows.at(-1)![0] as string)) {
        throw brokenResult(rows.at(-1)![0] as string);
      }
      const columns: ColumnInfo[] = (names ?? []).map((name, i) => ({ name, type: types?.[i] ?? '' }));
      const convert = columns.map((c) => converter(c.type));
      if (convert.some(Boolean)) {
        for (const row of rows) {
          for (let i = 0; i < row.length; i++) {
            const f = convert[i];
            if (f && row[i] !== null) row[i] = f(row[i]);
          }
        }
      }
      return { columns, rows, truncated, elapsedMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (err instanceof ClickHouseError) heard = true;
      if (timedOut) {
        // A server that may limit the query's time stops it itself and says so: when not even that came, it is not answering.
        if (!heard && settingsMode !== 'none') {
          silence.missed();
          throw notAnswering(Math.round(silence.forMs / 1000));
        }
        throw new UserError(
          `The query took longer than ${Math.round(timeoutMs / 1000)} s and was stopped. Filter by date, aggregate, or read fewer columns.`,
        );
      }
      if (signal?.aborted) throw new UserError('The query was cancelled.');
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resultSet?.close();
    }
  }

  /**
   * With slots shared by every server process, a query also takes one of the
   * connection's there. Its lease lasts as long as the statements it sends can
   * take: each one is stopped STOP_AFTER_MS after its time limit (runOnce).
   * The probe of the settings, a SELECT 1 sent once, runs before, outside it.
   */
  const slotted = <T>(statements: number, options: QueryOptions, fn: () => Promise<T>): Promise<T> =>
    context.slots && context.connectionId
      ? context.slots.run(
          context.connectionId,
          { size: settings.maxConcurrent, holdMs: statements * (options.timeoutMs + STOP_AFTER_MS), waitMs: options.timeoutMs, signal: options.signal },
          fn,
        )
      : fn();

  /** The probe of the settings, within the query's time limit and its caller's patience. */
  const probed = (options: QueryOptions): Promise<SettingsMode> =>
    new Promise<SettingsMode>((resolve, reject) => {
      const timer = setTimeout(() => {
        silence.missed();
        reject(notAnswering(Math.round(silence.forMs / 1000)));
      }, options.timeoutMs + STOP_AFTER_MS);
      const leave = () => {
        clearTimeout(timer);
        reject(new UserError('The query was cancelled.'));
      };
      options.signal?.addEventListener('abort', leave, { once: true });
      settingsMode().then(
        (mode) => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', leave);
          resolve(mode);
        },
        (err: unknown) => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', leave);
          reject(err);
        },
      );
    });

  /** Runs a query the platform wrote, or one a person wrote (checked against how the server parsed it). */
  async function run(sql: string, options: QueryOptions, checked: boolean): Promise<QueryResult> {
    const databases = checked ? settings.databases : undefined;
    // While the database is not answering, said at once: no turn taken, no time waited.
    silence.check();
    return gate.run(async () => {
      try {
        // Others in the queue may have learned meanwhile that it is not answering.
        silence.check();
        const current = await probed(options);
        return await slotted(databases ? 2 : 1, options, async () => {
          if (databases) {
            const tree = await runOnce(`EXPLAIN AST ${sql}`, { ...options, maxRows: MAX_AST_LINES, maxBytes: 4 * 1024 * 1024 }, current);
            if (tree.truncated) throw new UserError('The query is too long to check. Split it into smaller queries.');
            checkParsedQuery(
              tree.rows.map((r) => String(r[0])),
              databases,
            );
          }
          const result = await runOnce(sql, options, current);
          silence.answered();
          return result;
        });
      } catch (err) {
        if (err instanceof ClickHouseError) silence.answered();
        else if (unreachable(err)) silence.missed();
        throw translate(err);
      }
    }, options.signal, options.timeoutMs);
  }

  const internal = (sql: string, params?: Record<string, unknown>) =>
    run(sql, { maxRows: 100_000, timeoutMs: settings.timeoutMs, ...(params ? { params } : {}) }, false);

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

    async sampleRows(database, table, rows, options = {}) {
      return run(
        'SELECT * FROM {db:Identifier}.{t:Identifier} LIMIT {n:UInt32}',
        {
          params: { db: database, t: table, n: rows },
          maxRows: rows,
          timeoutMs: settings.timeoutMs,
          ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        false,
      );
    },

    query: (sql, options) => run(sql, options, true),

    async close() {
      await client.close();
    },
  };
}
