import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { hashToken } from './crypto.js';
import type { Db } from './db.js';
import type { QueryResult } from './connectors/types.js';

/**
 * Dashboard data kept between requests: the rows of a data source, per team,
 * dataset version and parameters, served for a time counted from when they
 * were fetched: five minutes, or what a team lead chose for the dataset. With
 * the embedded database, which only one process opens, a process keeps them in
 * memory. On a PostgreSQL server, which several
 * processes can share, they live in the database: every process serves the
 * same rows with the same fetch time, and a refresh replaces them for all.
 */

/** How long a result is served, from when its rows were fetched, unless its dataset says otherwise. */
export const RESULT_TTL_MS = 5 * 60_000;
/** Results a process keeps in memory; the least recently used go first. */
export const RESULTS_IN_MEMORY = 300;
/**
 * The largest result shared through the database, compressed (5,000 rows of
 * six columns take about 70 KB). A larger one stays in the memory of the
 * process that fetched it, as with the embedded database: a few of them would
 * fill what the table may take, and every process would read megabytes back.
 */
export const MAX_SHARED_RESULT_BYTES = 2 * 1024 * 1024;
/** What the shared results may take in the database together, compressed: past it, the oldest go. */
export const SHARED_RESULTS_BYTES = 256 * 1024 * 1024;
/** How often a process that writes results trims them; housekeeping does too, every hour. */
const TRIM_EVERY_MS = 60_000;

/** A query result as it is served from the cache. */
export interface CachedResult extends QueryResult {
  /** When its rows were fetched: the same on every process that serves it. */
  fetchedAt: Date;
  /** How long rows like these are kept, in seconds: a page whose data is kept briefly reads it again by itself. */
  keepSeconds?: number;
}

/** Where dashboard results are kept between requests. */
export interface ResultCache {
  /** The result kept for `key`, unless it expired. */
  get(key: string): Promise<CachedResult | undefined>;
  /** Keeps a result fetched now, in place of any other for `key`, for `ttlMs`. Never throws: a result that cannot be kept is still returned. */
  set(key: string, teamId: string, result: QueryResult, ttlMs?: number): Promise<CachedResult>;
}

/** A map that keeps its most recently used entries, up to a number of them. */
class Recent<V> {
  readonly #entries = new Map<string, V>();

  constructor(readonly size: number) {}

  get(key: string): V | undefined {
    const value = this.#entries.get(key);
    if (value === undefined) return undefined;
    // Used entries move to the end, so the oldest unused ones go first.
    this.#entries.delete(key);
    this.#entries.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, value);
    while (this.#entries.size > this.size) this.#entries.delete(this.#entries.keys().next().value!);
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}

export const cached = (result: QueryResult, fetchedAt: Date): CachedResult => ({
  columns: result.columns,
  rows: result.rows,
  truncated: result.truncated,
  elapsedMs: result.elapsedMs,
  fetchedAt,
});

/** Results kept in this process's memory only. */
export class MemoryResults implements ResultCache {
  readonly #entries = new Recent<{ value: CachedResult; expires: number }>(RESULTS_IN_MEMORY);

  async get(key: string): Promise<CachedResult | undefined> {
    const hit = this.#entries.get(key);
    if (!hit) return undefined;
    if (hit.expires > Date.now()) return hit.value;
    this.#entries.delete(key);
    return undefined;
  }

  async set(key: string, _teamId: string, result: QueryResult, ttlMs = RESULT_TTL_MS): Promise<CachedResult> {
    const value = cached(result, new Date());
    this.#entries.set(key, { value, expires: value.fetchedAt.getTime() + ttlMs });
    return value;
  }
}

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** A result as the database keeps it: JSON, compressed by a worker thread of Node's pool. */
async function encode(result: QueryResult): Promise<Buffer> {
  return gzipAsync(JSON.stringify({ columns: result.columns, rows: result.rows, truncated: result.truncated, elapsedMs: result.elapsedMs }));
}

async function decode(payload: Uint8Array): Promise<QueryResult> {
  return JSON.parse((await gunzipAsync(payload)).toString('utf8')) as QueryResult;
}

/**
 * Results kept in the platform's database, shared by every process on it.
 * Each process also keeps in memory the results it served, so a view only
 * asks the database when the stored result was fetched (one small read) and
 * reads its rows again only when they are not the ones it has. Results too
 * large to share stay in the memory of the process that fetched them, which
 * serves them while the database has no other for the same key.
 */
export class SharedResults implements ResultCache {
  /** By key hash. `localUntil`: a result too large to share, served from here until then. */
  readonly #local = new Recent<{ value: CachedResult; localUntil?: number }>(RESULTS_IN_MEMORY);
  readonly #maxBytes: number;
  #trimmedAt = 0;

  constructor(
    readonly db: Db,
    options: { maxBytes?: number } = {},
  ) {
    this.#maxBytes = options.maxBytes ?? MAX_SHARED_RESULT_BYTES;
  }

  async get(key: string): Promise<CachedResult | undefined> {
    const keyHash = hashToken(key);
    const mine = this.#local.get(keyHash);
    let row: { fetched_at: Date; payload: Uint8Array | null } | undefined;
    try {
      // The rows come only when they are not the ones this process has.
      [row] = await this.db.query<{ fetched_at: Date; payload: Uint8Array | null }>(
        `SELECT fetched_at, CASE WHEN fetched_at IS DISTINCT FROM $2::timestamptz THEN payload END AS payload
           FROM dataset_results WHERE key_hash = $1 AND expires_at > now()`,
        [keyHash, mine?.value.fetchedAt ?? null],
      );
      if (row?.payload) {
        const value = cached(await decode(row.payload), new Date(row.fetched_at));
        this.#local.set(keyHash, { value });
        return value;
      }
    } catch (err) {
      // The query runs instead, as if nothing were kept.
      console.error('[results] could not read a result:', err instanceof Error ? err.message : err);
      return undefined;
    }
    // Stored, and the same as the copy here.
    if (row) return mine?.value;
    if (mine?.localUntil !== undefined && mine.localUntil > Date.now()) return mine.value;
    // Expired, or trimmed away: the copy here is too.
    this.#local.delete(keyHash);
    return undefined;
  }

  async set(key: string, teamId: string, result: QueryResult, ttlMs = RESULT_TTL_MS): Promise<CachedResult> {
    const keyHash = hashToken(key);
    try {
      const payload = await encode(result);
      if (payload.length > this.#maxBytes) {
        // Kept here only. Whatever the database held for the key is older: no process serves it any longer.
        await this.db.query('DELETE FROM dataset_results WHERE key_hash = $1', [keyHash]);
        const value = cached(result, new Date());
        this.#local.set(keyHash, { value, localUntil: value.fetchedAt.getTime() + ttlMs });
        return value;
      }
      // Whole milliseconds, so the time read back in JavaScript is exactly the stored one.
      const rows = await this.db.query<{ fetched_at: Date }>(
        `INSERT INTO dataset_results (key_hash, team_id, fetched_at, expires_at, bytes, payload)
         VALUES ($1, $2, date_trunc('milliseconds', now()), date_trunc('milliseconds', now()) + $3::double precision * interval '1 millisecond', $4, $5)
         ON CONFLICT (key_hash) DO UPDATE SET
           team_id = EXCLUDED.team_id, fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at,
           bytes = EXCLUDED.bytes, payload = EXCLUDED.payload
         RETURNING fetched_at`,
        [keyHash, teamId, ttlMs, payload.length, payload],
      );
      const value = cached(result, new Date(rows[0]!.fetched_at));
      this.#local.set(keyHash, { value });
      await this.#trimNowAndThen();
      return value;
    } catch (err) {
      console.error('[results] could not keep a result:', err instanceof Error ? err.message : err);
      return cached(result, new Date());
    }
  }

  /** Keeps the table within its size between housekeeping runs. */
  async #trimNowAndThen(): Promise<void> {
    if (Date.now() - this.#trimmedAt < TRIM_EVERY_MS) return;
    this.#trimmedAt = Date.now();
    await trimResults(this.db).catch((err: unknown) => console.error('[results] trim:', err instanceof Error ? err.message : err));
  }
}

/**
 * Deletes the shared results that expired, and the oldest ones beyond what
 * they may take together (`budget` bytes, compressed). Returns how many went.
 */
export async function trimResults(db: Db, budget = SHARED_RESULTS_BYTES): Promise<number> {
  const rows = await db.query(
    `DELETE FROM dataset_results d
      USING (SELECT key_hash, sum(bytes) OVER (ORDER BY expires_at DESC, key_hash) AS total FROM dataset_results) r
      WHERE d.key_hash = r.key_hash AND (d.expires_at <= now() OR r.total > $1::bigint)
      RETURNING 1`,
    [budget],
  );
  return rows.length;
}
