import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConnectionRow } from '../src/admin.js';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import { LEASE_MARGIN_MS, QuerySlots, type SlotRequest } from '../src/connectors/slots.js';
import type { ConnectorContext } from '../src/connectors/types.js';
import { sweep } from '../src/housekeeping.js';
import { fakeFactory, buildWorld, type World } from './helpers.js';

/**
 * The limit of queries running at once on a connection, held across server
 * processes on one database: each "process" here is a QuerySlots of its own
 * over the same database.
 */

let world: World;
let connection: ConnectionRow;

/** Work that runs until it is let go. */
function held() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  const state = { started: false, release, work: async () => {
    state.started = true;
    await done;
    return 'done';
  } };
  return state;
}

const slotsOf = async (holder?: string) =>
  world.db.query<{ slot: number; holder: string }>(
    `SELECT slot, holder FROM query_slots WHERE connection_id = $1 ${holder ? 'AND holder = $2' : ''} ORDER BY slot`,
    holder ? [connection.id, holder] : [connection.id],
  );

beforeAll(async () => {
  world = await buildWorld();
  connection = (await world.db.query<ConnectionRow>('SELECT * FROM connections ORDER BY name, id LIMIT 1'))[0]!;
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('query slots shared by processes', () => {
  const two: SlotRequest = { size: 2, holdMs: 60_000, waitMs: 10_000 };

  it('are held across processes: a query waits while another process holds them all, and runs once one is free', async () => {
    const [p1, p2] = [new QuerySlots(world.db), new QuerySlots(world.db)];
    const [a, b, c] = [held(), held(), held()];
    const ra = p1.run(connection.id, two, a.work);
    const rb = p1.run(connection.id, two, b.work);
    await vi.waitFor(() => expect(a.started && b.started).toBe(true));
    expect((await slotsOf()).map((s) => s.holder)).toEqual([p1.holder, p1.holder]);

    const rc = p2.run(connection.id, two, c.work);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(c.started).toBe(false);
    a.release();
    expect(await ra).toBe('done');
    await vi.waitFor(() => expect(c.started).toBe(true), { timeout: 3_000 });
    expect((await slotsOf()).map((s) => s.holder).sort()).toEqual([p1.holder, p2.holder].sort());
    b.release();
    c.release();
    await Promise.all([rb, rc]);
    expect(await slotsOf()).toEqual([]);
  });

  it('answer busy after waiting as long as the query may run, and let a caller that gives up leave', async () => {
    const [p1, p2] = [new QuerySlots(world.db), new QuerySlots(world.db)];
    const one = { size: 1, holdMs: 60_000 };
    const a = held();
    const ra = p1.run(connection.id, { ...one, waitMs: 1_000 }, a.work);
    await vi.waitFor(() => expect(a.started).toBe(true));
    const started = Date.now();
    await expect(p2.run(connection.id, { ...one, waitMs: 300 }, async () => 'never')).rejects.toMatchObject({ code: 'connection.busy' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);

    const ctrl = new AbortController();
    const waiting = p2.run(connection.id, { ...one, waitMs: 10_000, signal: ctrl.signal }, async () => 'never');
    setTimeout(() => ctrl.abort(), 100);
    await expect(waiting).rejects.toThrow(/cancelled/);
    expect(await slotsOf(p2.holder)).toEqual([]);
    // A caller that gave up before asking never takes one.
    await expect(p1.run(connection.id, { ...one, waitMs: 1_000, signal: AbortSignal.abort() }, async () => 'never')).rejects.toThrow(/cancelled/);
    a.release();
    await ra;
  });

  it('free the slot of a process that stopped once its lease runs out', async () => {
    // A process that stopped held both slots: one lease ran out, the other has a minute left.
    await world.db.query(
      `INSERT INTO query_slots (connection_id, slot, lease_id, holder, expires_at)
       VALUES ($1, 0, gen_random_uuid(), 'stopped', now() - interval '1 second'), ($1, 1, gen_random_uuid(), 'stopped', now() + interval '1 minute')`,
      [connection.id],
    );
    const p = new QuerySlots(world.db);
    const a = held();
    const ra = p.run(connection.id, { size: 2, holdMs: 1_000, waitMs: 5_000 }, a.work);
    await vi.waitFor(() => expect(a.started).toBe(true));
    expect(await slotsOf()).toEqual([
      { slot: 0, holder: p.holder },
      { slot: 1, holder: 'stopped' },
    ]);
    // The lease lasts as long as the work may take, plus a margin.
    const [lease] = await world.db.query<{ ms: number }>(
      `SELECT extract(epoch FROM expires_at - taken_at)::float8 * 1000 AS ms FROM query_slots WHERE connection_id = $1 AND slot = 0`,
      [connection.id],
    );
    expect(Math.round(lease!.ms)).toBe(1_000 + LEASE_MARGIN_MS);
    // Housekeeping deletes slots whose lease ran out.
    await world.db.query(`UPDATE query_slots SET expires_at = now() - interval '1 second' WHERE holder = 'stopped'`);
    expect((await sweep(world.db)).query_slots).toBe(1);
    a.release();
    await ra;
    expect(await slotsOf()).toEqual([]);
  });

  it('are given back when the work fails, and all at once when their process stops', async () => {
    const p = new QuerySlots(world.db);
    await expect(p.run(connection.id, two, async () => Promise.reject(new Error('broken')))).rejects.toThrow('broken');
    expect(await slotsOf()).toEqual([]);
    const a = held();
    const ra = p.run(connection.id, two, a.work);
    await vi.waitFor(() => expect(a.started).toBe(true));
    expect(await p.releaseAll()).toBe(1);
    expect(await slotsOf()).toEqual([]);
    a.release();
    await ra;
  });

  it('reach a connector through the pool only when the pool has them', async () => {
    const seen: (ConnectorContext | undefined)[] = [];
    const factory = fakeFactory([]);
    const recording = { clickhouse: (settings: Parameters<typeof factory>[0], password: string, context?: ConnectorContext) => (seen.push(context), factory(settings, password)) };
    const slots = new QuerySlots(world.db);
    new ConnectorPool(recording, world.services.pool.box, { slots }).get(connection);
    new ConnectorPool(recording, world.services.pool.box).get(connection);
    expect(seen).toEqual([{ connectionId: connection.id, slots }, { connectionId: connection.id }]);
  });
});

// ---- a stand-in ClickHouse server, as in guard.test.ts ------------------------

const lines = (rows: unknown[][]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const SELECT_ONE_AST = ['SelectWithUnionQuery (children 1)', ' ExpressionList (children 1)', '  SelectQuery (children 1)', '   ExpressionList (children 1)', '    Literal UInt64_1'];

async function standIn(answer: (sql: string, res: ServerResponse) => void) {
  const server = createServer(async (req, res) => {
    let sql = '';
    for await (const chunk of req) sql += chunk;
    answer(sql, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('a ClickHouse connection on several processes', () => {
  it('runs no more queries at once than its limit, counting every process', async () => {
    let running = 0;
    let most = 0;
    const server = await standIn((sql, res) => {
      if (sql === 'SELECT 1') return res.end(lines([[1]]));
      running += 1;
      most = Math.max(most, running);
      const done = (body: string) => {
        running -= 1;
        res.end(body);
      };
      if (sql.startsWith('EXPLAIN AST')) return setTimeout(() => done(lines([['explain'], ['String'], ...SELECT_ONE_AST.map((l) => [l])])), 20);
      setTimeout(() => done(lines([['x'], ['UInt8'], [1]])), 150);
    });
    const settings = { url: server.url, username: 'reader', timeoutMs: 5_000, maxRows: 100, maxConcurrent: 2, databases: ['sales_db'] };
    const processes = [new QuerySlots(world.db), new QuerySlots(world.db)].map((slots) =>
      createClickHouseConnector(settings, 'secret', { connectionId: connection.id, slots }),
    );
    try {
      const leases: number[] = [];
      const watch = setInterval(() => {
        void world.db
          .query<{ ms: number }>('SELECT extract(epoch FROM expires_at - taken_at)::float8 * 1000 AS ms FROM query_slots WHERE connection_id = $1', [connection.id])
          .then((rows) => leases.push(...rows.map((r) => Math.round(r.ms))));
      }, 20);
      const results = await Promise.all(processes.flatMap((ch) => [1, 2, 3].map(() => ch.query('SELECT 1 AS x', { maxRows: 10, timeoutMs: 5_000 }))));
      clearInterval(watch);
      expect(results.map((r) => r.rows)).toEqual(Array.from({ length: 6 }, () => [[1]]));
      // Each process alone would allow two, four in all.
      expect(most).toBe(2);
      // A checked query sends two statements (EXPLAIN AST, then the query): its lease covers both.
      expect(leases.length).toBeGreaterThan(0);
      expect(new Set(leases)).toEqual(new Set([2 * (5_000 + 2_000) + LEASE_MARGIN_MS]));
      expect(await slotsOf()).toEqual([]);
    } finally {
      await Promise.all(processes.map((ch) => ch.close()));
      await server.close();
    }
  });

  it('counts only in its own process without shared slots, as with the embedded database', async () => {
    let answer: (() => void) | undefined;
    const server = await standIn((sql, res) => {
      if (sql === 'SELECT 1') return res.end(lines([[1]]));
      answer = () => res.end(lines([['n'], ['UInt8'], [7]]));
    });
    const ch = createClickHouseConnector({ url: server.url, username: 'reader', timeoutMs: 5_000, maxRows: 100, maxConcurrent: 1 }, 'secret', { connectionId: connection.id });
    try {
      const sample = ch.sampleRows('db', 't', 1);
      await vi.waitFor(() => expect(answer).toBeDefined());
      // While the query runs, no slot is taken in the database.
      expect(await world.db.query('SELECT 1 FROM query_slots')).toEqual([]);
      answer!();
      expect((await sample).rows).toEqual([[7]]);
    } finally {
      await ch.close();
      await server.close();
    }
  });
});
