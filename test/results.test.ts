import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticate, type Principal } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import type { ConnectorFactory } from '../src/connectors/types.js';
import { Dashboards } from '../src/dashboards/service.js';
import type { Db } from '../src/db.js';
import { sweep } from '../src/housekeeping.js';
import { SharedResults, trimResults } from '../src/results.js';
import { defaultSharing, openRuntime, sharedState } from '../src/runtime.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, fakeFactory, sampleDashboard, type World } from './helpers.js';

/**
 * Dashboard results on a PostgreSQL server that several processes share: each
 * "process" here is a Workspace with its own SharedResults over one database.
 */

let world: World;
let ana: Principal;
/** Queries the connection ran; each one's rows say which run they came from. */
let runs = 0;

const counting: ConnectorFactory = (settings, password) => ({
  ...fakeFactory([])(settings, password),
  async query() {
    runs += 1;
    return { columns: [{ name: 'run', type: 'UInt32' }], rows: [[runs]], truncated: false, elapsedMs: 1 };
  },
});

/** A server process of its own: its memory is not shared with another, only the database is. */
function processOn(options: { maxBytes?: number } = {}, db: Db = world.db) {
  const services = { ...world.services, pool: new ConnectorPool({ clickhouse: counting }, world.services.pool.box), results: new SharedResults(db, options) };
  return { ws: new Workspace(services, ana), boards: new Dashboards(services, ana) };
}

/** The database, noting for each look-up of a result whether its rows came with it. */
function watching(rowsRead: boolean[]): Db {
  return {
    ...world.db,
    async query<T>(sql: string, params?: unknown[]) {
      const rows = await world.db.query<T>(sql, params);
      if (sql.includes('FROM dataset_results WHERE key_hash')) rowsRead.push((rows[0] as { payload?: unknown } | undefined)?.payload != null);
      return rows;
    },
  };
}

const stored = (sql = 'SELECT count(*)::int AS n FROM dataset_results') => world.db.query<{ n: number }>(sql).then((r) => r[0]!.n);

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('dashboard results on a shared database', () => {
  it('are served by every process with the rows and fetch time of the one that fetched them', async () => {
    const [a, b] = [processOn(), processOn()];
    const before = runs;
    const first = await a.ws.datasetRows('sales_by_campaign', { from: '2026-10-01' });
    const second = await b.ws.datasetRows('sales_by_campaign', { from: '2026-10-01' });
    expect(runs).toBe(before + 1);
    expect(second.rows).toEqual(first.rows);
    expect(second.fetchedAt.toISOString()).toBe(first.fetchedAt.toISOString());
    // Stored compressed, under the hash of its key.
    const row = (await world.db.query<{ key_hash: string; bytes: number; team_id: string }>('SELECT key_hash, bytes, team_id FROM dataset_results'))[0]!;
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.team_id).toBe(ana.teamId);
    expect(row.bytes).toBeGreaterThan(0);

    // A dashboard says its data is from when the rows were fetched, on any process.
    await a.boards.save({ name: 'everywhere', doc: sampleDashboard(), source: 'web' });
    const shownA = await a.boards.data('everywhere', 'draft', {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const shownB = await b.boards.data('everywhere', 'draft', {});
    expect(shownB.data).toEqual(shownA.data);
    expect(shownB.loaded_at).toBe(shownA.loaded_at);
  });

  it('come from one query for the requests of a process that arrive together', async () => {
    const a = processOn();
    const before = runs;
    const all = await Promise.all(Array.from({ length: 5 }, () => a.ws.datasetRows('sales_by_campaign', { from: '2026-09-15' })));
    expect(runs).toBe(before + 1);
    expect(new Set(all.map((r) => r.fetchedAt.getTime())).size).toBe(1);
  });

  it('are replaced for every process by a refresh on one', async () => {
    const rowsRead: boolean[] = [];
    const [a, b] = [processOn(), processOn({}, watching(rowsRead))];
    const params = { from: '2026-09-01' };
    const old = await a.ws.datasetRows('sales_by_campaign', params);
    expect((await b.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(old.rows);
    // B keeps its copy in memory: asking again reads only when the stored rows were fetched.
    expect((await b.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(old.rows);
    expect(rowsRead).toEqual([true, false]);
    const refreshed = await a.ws.datasetRows('sales_by_campaign', params, undefined, { fresh: true });
    expect(refreshed.rows).not.toEqual(old.rows);
    const seen = await b.ws.datasetRows('sales_by_campaign', params);
    expect(rowsRead).toEqual([true, false, true]);
    expect(seen.rows).toEqual(refreshed.rows);
    expect(seen.fetchedAt.getTime()).toBe(refreshed.fetchedAt.getTime());
    expect(seen.fetchedAt.getTime()).toBeGreaterThanOrEqual(old.fetchedAt.getTime());
  });

  it('expire five minutes after their rows were fetched, on every process', async () => {
    const [a, b] = [processOn(), processOn()];
    const params = { from: '2026-08-01' };
    const fetched = await a.ws.datasetRows('sales_by_campaign', params);
    expect((await b.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(fetched.rows);
    // Four minutes later the result still serves: B's reading it a minute ago did not extend it.
    await world.db.query(`UPDATE dataset_results SET fetched_at = fetched_at - interval '4 minutes', expires_at = expires_at - interval '4 minutes'`);
    const before = runs;
    expect((await b.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(fetched.rows);
    expect(runs).toBe(before);
    // Past five minutes no process serves it, not even from its memory.
    await world.db.query(`UPDATE dataset_results SET fetched_at = fetched_at - interval '2 minutes', expires_at = expires_at - interval '2 minutes'`);
    const again = await b.ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 1);
    expect(again.rows).not.toEqual(fetched.rows);
    expect((await a.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(again.rows);
  });

  it('are not shared above their size limit, and stay in the process that fetched them', async () => {
    const [a, b] = [processOn({ maxBytes: 10 }), processOn({ maxBytes: 10 })];
    const params = { from: '2026-07-01' };
    // A smaller result of the same key was shared before; the larger one fetched now replaces it.
    await processOn().ws.datasetRows('sales_by_campaign', params);
    const count = await stored();
    const before = runs;
    const big = await a.ws.datasetRows('sales_by_campaign', params, undefined, { fresh: true });
    expect(await stored()).toBe(count - 1);
    expect((await a.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(big.rows);
    expect(runs).toBe(before + 1);
    // Another process fetches its own.
    const other = await b.ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 2);
    expect(other.rows).not.toEqual(big.rows);
    // Once a result that fits is shared again, it is the one served, also where a larger one was kept.
    const shared = await processOn().ws.datasetRows('sales_by_campaign', params, undefined, { fresh: true });
    expect((await a.ws.datasetRows('sales_by_campaign', params)).rows).toEqual(shared.rows);
  });

  it('are swept once expired, and kept within what they may take together', async () => {
    await world.db.query('DELETE FROM dataset_results');
    const a = processOn();
    for (const from of ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04']) await a.ws.datasetRows('sales_by_campaign', { from });
    const newestFirst = () => world.db.query<{ key_hash: string; bytes: number }>('SELECT key_hash, bytes FROM dataset_results ORDER BY expires_at DESC, key_hash');
    const all = await newestFirst();
    expect(all).toHaveLength(4);
    await world.db.query(`UPDATE dataset_results SET expires_at = now() - interval '1 second' WHERE key_hash = $1`, [all[3]!.key_hash]);
    expect((await sweep(world.db)).dataset_results).toBe(1);
    expect(await stored()).toBe(3);

    // Beyond what they may take together, the oldest go first.
    expect(await trimResults(world.db, all[0]!.bytes + all[1]!.bytes)).toBe(1);
    expect((await newestFirst()).map((r) => r.key_hash)).toEqual(all.slice(0, 2).map((r) => r.key_hash));
  });
});

describe('dashboard results when the database fails', () => {
  it('are a miss, and the rows are still served', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const broken: Db = { ...world.db, query: async () => Promise.reject(new Error('the database went away')) };
      const results = new SharedResults(broken);
      expect(await results.get('some key')).toBeUndefined();
      const kept = await results.set('some key', ana.teamId, { columns: [], rows: [[1]], truncated: false, elapsedMs: 1 });
      expect(kept.rows).toEqual([[1]]);
      expect(quiet).toHaveBeenCalledTimes(2);
    } finally {
      quiet.mockRestore();
    }
  });
});

describe('dashboard results with the embedded database', () => {
  it('stay in the memory of the process by default, and can be shared on request', async () => {
    expect(world.db.kind).toBe('pglite');
    expect(defaultSharing(world.db)).toBe('process');
    expect(sharedState(world.db, 'process')).toEqual({});
    const shared = sharedState(world.db, 'database');
    expect(shared.results).toBeInstanceOf(SharedResults);
    expect(shared.slots).toBeDefined();

    // The services of the tests keep no results anywhere else, like a process on the embedded database.
    await world.db.query('DELETE FROM dataset_results');
    const ws = new Workspace(world.services, ana);
    world.calls.length = 0;
    const first = await ws.datasetRows('sales_by_campaign', { from: '2026-05-01' });
    const second = await ws.datasetRows('sales_by_campaign', { from: '2026-05-01' });
    expect(world.calls).toHaveLength(1);
    expect(second.fetchedAt).toEqual(first.fetchedAt);
    expect(await stored()).toBe(0);
  });

  it('are what a process opened on it keeps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-runtime-'));
    const runtime = await openRuntime(loadConfig({ SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), DATA_DIR: dir, PLUGINS_DIR: 'plugins' }));
    try {
      expect(runtime.db.kind).toBe('pglite');
      expect(runtime.sharing).toBe('process');
      expect(runtime.results).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });
});
