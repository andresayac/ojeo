import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { setDatasetCache } from '../src/catalog.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import type { ConnectorFactory } from '../src/connectors/types.js';
import { Dashboards } from '../src/dashboards/service.js';
import { MemoryResults, SharedResults, type ResultCache } from '../src/results.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, fakeFactory, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * How long dashboards are served a dataset's results before its query runs
 * again, as a team lead chose it: longer for a heavy query on data that changes
 * slowly, not at all for data that must always be live.
 *
 * Team demo/spain: Ana (lead), Luis (viewer).
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let ana: Principal;
let anaCookie = '';
let luisCookie = '';
/** Queries the connection ran; each one's rows say which run they came from. */
let runs = 0;

const counting: ConnectorFactory = (settings, password) => ({
  ...fakeFactory([])(settings, password),
  async query() {
    runs += 1;
    return { columns: [{ name: 'run', type: 'UInt32' }], rows: [[runs]], truncated: false, elapsedMs: 1 };
  },
});

/** A workspace whose results are kept by `results`, on a connection that counts its queries. */
const workspace = (results: ResultCache) => new Workspace({ ...world.services, pool: new ConnectorPool({ clickhouse: counting }, world.services.pool.box), results }, ana);

const req = async (method: string, path: string, body: unknown, cookie: string) => {
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: 'localhost',
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.get('set-cookie');
  const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  return { status: res.status, json, cookie: set ? set.split(';')[0]! : cookie };
};

const signIn = async (email: string) => {
  const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
  await req('POST', '/api/me/team', { team: 'demo/spain' }, cookie);
  return cookie;
};

const keep = (seconds: number | null) => setDatasetCache(world.db, ana.teamId, 'sales_by_campaign', seconds);
const CACHE = '/api/admin/teams/demo/spain/datasets/sales_by_campaign/cache';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  anaCookie = await signIn('ana@demo.com');
  luisCookie = await signIn('luis@demo.com');
});

afterEach(async () => {
  vi.useRealTimers();
  await keep(null);
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('choosing how long a dataset’s results are kept', () => {
  it('is a team lead’s choice, from a short list, and is logged', async () => {
    const listed = async () => (await req('GET', '/api/admin/teams/demo/spain', undefined, anaCookie)).json.datasets[0];
    expect(await listed()).toMatchObject({ name: 'sales_by_campaign', cache_seconds: null });
    expect(await req('PUT', CACHE, { seconds: 3600 }, anaCookie)).toMatchObject({ status: 200, json: { seconds: 3600 } });
    expect((await listed()).cache_seconds).toBe(3600);

    for (const seconds of [42, '3600', -1, 1e9]) {
      expect(await req('PUT', CACHE, { seconds }, anaCookie)).toMatchObject({ status: 400, json: { code: 'dataset.bad_cache' } });
    }
    // A viewer is not shown the team's administration at all.
    expect((await req('PUT', CACHE, { seconds: 60 }, luisCookie)).status).toBe(404);
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/nope/cache', { seconds: 60 }, anaCookie)).status).toBe(404);
    expect((await listed()).cache_seconds).toBe(3600);

    // Back to the platform's default.
    expect((await req('PUT', CACHE, { seconds: null }, anaCookie)).json).toEqual({ seconds: null });
    expect((await listed()).cache_seconds).toBeNull();
    const logged = await world.db.query<{ action: string }>("SELECT action FROM audit_log WHERE action = 'dataset.cache' ORDER BY id");
    expect(logged).toHaveLength(2);
  });

  it('is said on the card of where a dashboard’s data comes from', async () => {
    await keep(0);
    expect((await req('GET', '/api/dashboards/sales/sources/sales?version=draft', undefined, anaCookie)).json).toMatchObject({ dataset: 'sales_by_campaign', cache_seconds: 0 });
  });
});

describe('a dataset’s results', () => {
  it('are kept for the time chosen on a shared database', async () => {
    await keep(3600);
    const ws = workspace(new SharedResults(world.db));
    const params = { from: '2026-07-01' };
    const before = runs;
    const fetched = await ws.datasetRows('sales_by_campaign', params);
    const [row] = await world.db.query<{ seconds: number }>('SELECT extract(epoch FROM expires_at - fetched_at)::int AS seconds FROM dataset_results');
    expect(row!.seconds).toBe(3600);
    // Half an hour later they still serve, where the default would have run the query again.
    await world.db.query(`UPDATE dataset_results SET fetched_at = fetched_at - interval '30 minutes', expires_at = expires_at - interval '30 minutes'`);
    expect((await ws.datasetRows('sales_by_campaign', params)).rows).toEqual(fetched.rows);
    expect(runs).toBe(before + 1);
    // Past the hour, the query runs again.
    await world.db.query(`UPDATE dataset_results SET fetched_at = fetched_at - interval '31 minutes', expires_at = expires_at - interval '31 minutes'`);
    expect((await ws.datasetRows('sales_by_campaign', params)).rows).not.toEqual(fetched.rows);
    expect(runs).toBe(before + 2);
  });

  it('are kept in memory for the time chosen, and for five minutes by default', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ws = workspace(new MemoryResults());
    const params = { from: '2026-06-01' };
    const before = runs;
    await keep(60);
    await ws.datasetRows('sales_by_campaign', params);
    vi.advanceTimersByTime(59_000);
    await ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 1);
    vi.advanceTimersByTime(2_000);
    await ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 2);

    await keep(null);
    await ws.datasetRows('sales_by_campaign', params);
    vi.advanceTimersByTime(4 * 60_000);
    await ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 3);
    vi.advanceTimersByTime(61_000);
    await ws.datasetRows('sales_by_campaign', params);
    expect(runs).toBe(before + 4);
  });

  it('are not kept at all when they must be live', async () => {
    await keep(0);
    const stored = async () => (await world.db.query<{ n: number }>('SELECT count(*)::int AS n FROM dataset_results'))[0]!.n;
    const already = await stored();
    for (const results of [new MemoryResults(), new SharedResults(world.db)]) {
      const ws = workspace(results);
      const before = runs;
      const first = await ws.datasetRows('sales_by_campaign', { from: '2026-05-01' });
      const second = await ws.datasetRows('sales_by_campaign', { from: '2026-05-01' });
      expect(runs).toBe(before + 2);
      expect(second.rows).not.toEqual(first.rows);
      expect(second.fetchedAt.getTime()).toBeGreaterThanOrEqual(first.fetchedAt.getTime());
      // Asked at the same moment, they still share one query: rows being fetched are not old.
      const together = await Promise.all([1, 2, 3].map(() => ws.datasetRows('sales_by_campaign', { from: '2026-05-01' })));
      expect(runs).toBe(before + 3);
      expect(new Set(together.map((r) => JSON.stringify(r.rows))).size).toBe(1);
    }
    expect(await stored()).toBe(already);
  });

  it('follow a new choice at once, without waiting for what was kept to expire', async () => {
    const ws = workspace(new MemoryResults());
    const params = { from: '2026-04-01' };
    await keep(86400);
    const kept = await ws.datasetRows('sales_by_campaign', params);
    expect((await ws.datasetRows('sales_by_campaign', params)).rows).toEqual(kept.rows);
    await keep(0);
    expect((await ws.datasetRows('sales_by_campaign', params)).rows).not.toEqual(kept.rows);
  });
});
