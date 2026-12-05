import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hono } from 'hono';
import { createConnection } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import { Dashboards } from '../src/dashboards/service.js';
import { MemoryResults } from '../src/results.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, sampleDashboard, type World } from './helpers.js';

/**
 * A connection that is down does not bring down the rest (NF-5), under load,
 * through the real ClickHouse connector: one database answers, one stops
 * answering (it takes the request and never replies), and one is gone (its
 * port refuses). While dozens of views hammer the two broken ones, dashboards
 * on the good one stay fast and the server's health answers; no request waits
 * past its connection's time limit; and the stuck one works again once its
 * database does.
 */

const TIMEOUT_MS = 3_000;
/** What a query may take past its time limit before it is stopped (clickhouse.ts), and some room. */
const LIMIT_MS = TIMEOUT_MS + 2_000 + 1_500;

const lines = (rows: unknown[][]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const SELECT_ONE_AST = ['SelectWithUnionQuery (children 1)', ' ExpressionList (children 1)', '  SelectQuery (children 1)', '   ExpressionList (children 1)', '    Literal UInt64_1'];

/** A stand-in ClickHouse: answers after `delay`, or not at all while stuck. */
async function standIn() {
  const state = { stuck: false, delay: 15 };
  const hanging: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    let sql = '';
    for await (const chunk of req) sql += chunk;
    if (state.stuck) {
      hanging.push(res);
      return;
    }
    const reply = () => {
      if (sql === 'SELECT 1') return res.end(lines([[1]]));
      if (sql.startsWith('EXPLAIN AST')) return res.end(lines([['explain'], ['String'], ...SELECT_ONE_AST.map((l) => [l])]));
      res.end(lines([['campaign', 'sales'], ['String', 'UInt64'], ['a', 1], ['b', 2]]));
    };
    setTimeout(reply, state.delay);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A port nothing listens on: its connections are refused. */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

let world: World;
let app: Hono;
let ana: Principal;
let good: Awaited<ReturnType<typeof standIn>>;
let stuck: Awaited<ReturnType<typeof standIn>>;

beforeAll(async () => {
  world = await buildWorld();
  // The real ClickHouse connector, with each person's dashboards cached as in production.
  world.services = { ...world.services, pool: new ConnectorPool({ clickhouse: createClickHouseConnector }, world.services.pool.box), results: new MemoryResults() };
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  good = await standIn();
  stuck = await standIn();
  const gone = await closedPort();
  const common = { kind: 'clickhouse' as const, team: 'demo/spain', username: 'reader', password: 'secret', databases: ['sales_es'], timeoutMs: TIMEOUT_MS, maxConcurrent: 2 };
  await createConnection(world.db, world.services.pool.box, { ...common, name: 'good', url: good.url });
  await createConnection(world.db, world.services.pool.box, { ...common, name: 'stuck', url: stuck.url });
  await createConnection(world.db, world.services.pool.box, { ...common, name: 'gone', url: gone });
  const ws = new Workspace(world.services, ana);
  const boards = new Dashboards(world.services, ana);
  for (const name of ['good', 'stuck', 'gone']) {
    // Saved while its database answers (the gone one's is pointed away afterwards).
    await ws.saveDataset({ name: `sales_${name}`, connection: name === 'gone' ? 'good' : name, sql: 'SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} GROUP BY campaign', parameters: [{ name: 'from', type: 'date', default: '2026-11-01' }] });
    await boards.save({ name, doc: sampleDashboard(`sales_${name}`), source: 'mcp' });
    await boards.publish(name, 'team', 1);
  }
  await world.db.query(
    `UPDATE dataset_versions SET connection_id = (SELECT id FROM connections WHERE name = 'gone')
      WHERE dataset_id = (SELECT id FROM datasets WHERE name = 'sales_gone')`,
  );
  await world.db.query(`UPDATE datasets SET connection_id = (SELECT id FROM connections WHERE name = 'gone') WHERE name = 'sales_gone'`);
  stuck.state.stuck = true;
}, 30_000);

afterAll(async () => {
  await world?.services.pool.closeAll();
  await good?.close();
  await stuck?.close();
  await world?.files.closeAll();
  await world?.db.close();
});

describe('a connection that is down, under load', () => {
  it('leaves the others fast and the server answering, and keeps every request within its time limit', async () => {
    const boards = new Dashboards(world.services, ana);
    const timed = async (work: () => Promise<unknown>) => {
      const started = performance.now();
      const outcome = await work().then(
        () => 'ok',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      return { ms: performance.now() - started, outcome };
    };
    // Forty views of each broken dashboard at once, each reading its data source afresh.
    const storm = [
      ...Array.from({ length: 40 }, () => timed(() => boards.data('stuck', 'published', {}, undefined, { fresh: true }).then(failed))),
      ...Array.from({ length: 40 }, () => timed(() => boards.data('gone', 'published', {}, undefined, { fresh: true }).then(failed))),
    ];
    // Meanwhile, people keep opening the good one (its cache warm, as most views are), some refreshing it,
    // and the server's health is asked.
    const goodViews: number[] = [];
    const health: number[] = [];
    const meanwhile = (async () => {
      for (let i = 0; i < 30; i++) {
        const view = await timed(() => boards.data('good', 'published', {}, undefined, { fresh: i % 5 === 0 }).then(failed));
        expect(view.outcome).toBe('ok');
        goodViews.push(view.ms);
        const started = performance.now();
        const res = await app.request('http://localhost/health', { headers: { host: 'localhost' } });
        expect(res.status).toBe(200);
        health.push(performance.now() - started);
      }
    })();
    const [broken] = await Promise.all([Promise.all(storm), meanwhile]);

    if (process.env['SHOW_LOAD']) {
      const ms = (xs: number[]) => xs.map((x) => Math.round(x));
      console.log(
        JSON.stringify({
          good_p50: Math.round(percentile(goodViews, 50)),
          good_p95: Math.round(percentile(goodViews, 95)),
          health_max: Math.round(Math.max(...health)),
          stuck_max: Math.round(Math.max(...broken.slice(0, 40).map((v) => v.ms))),
          stuck_outcomes: [...new Set(broken.slice(0, 40).map((v) => v.outcome.slice(0, 60)))],
          gone_p95: Math.round(percentile(broken.slice(40).map((v) => v.ms), 95)),
          gone_outcomes: [...new Set(broken.slice(40).map((v) => v.outcome.slice(0, 60)))],
          good_all: ms(goodViews).join(','),
        }),
      );
    }
    expect(percentile(goodViews, 95)).toBeLessThan(250);
    expect(Math.max(...health)).toBeLessThan(250);
    // No view of a broken dashboard waits past its connection's time limit: it is told, then or sooner.
    const stuckViews = broken.slice(0, 40);
    const goneViews = broken.slice(40);
    expect(Math.max(...stuckViews.map((v) => v.ms))).toBeLessThan(LIMIT_MS);
    expect(stuckViews.every((v) => v.outcome !== 'ok')).toBe(true);
    // A database that refuses is known at once.
    expect(percentile(goneViews.map((v) => v.ms), 95)).toBeLessThan(1_000);
    expect(goneViews.every((v) => v.outcome !== 'ok')).toBe(true);
  }, 60_000);

  it('says at once that the database is not answering, and works again once it does: nothing stays taken', async () => {
    const boards = new Dashboards(world.services, ana);
    const told = performance.now();
    await expect(boards.data('stuck', 'published', {}, undefined, { fresh: true }).then(failed)).rejects.toThrow(/not answering/);
    expect(performance.now() - told).toBeLessThan(200);
    stuck.state.stuck = false;
    // Tried again once the time it is taken as silent (one time limit, at least 5 s) has passed.
    await new Promise((resolve) => setTimeout(resolve, 5_200));
    const started = performance.now();
    const data = await boards.data('stuck', 'published', {}, undefined, { fresh: true });
    expect(Object.values(data.data).every((d) => !('error' in d))).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  }, 30_000);
});

/** A dashboard's data with an error in a source is a failed view here: the error is what it says. */
function failed(data: { data: Record<string, unknown> }) {
  for (const d of Object.values(data.data)) {
    if (d && typeof d === 'object' && 'error' in d) throw new Error(String((d as { error: unknown }).error));
  }
  return data;
}
