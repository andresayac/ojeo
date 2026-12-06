import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { serve, type ServerType } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin } from '../src/access.js';
import { createApp } from '../src/app.js';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import { ConnectorPool } from '../src/connectors/pool.js';
import { SecretBox } from '../src/crypto.js';
import { UserError } from '../src/errors.js';
import { getConnection } from '../src/admin.js';
import { fromWire, toWire, type AgentJob } from '../src/agents/protocol.js';
import { DatabaseRelay, MemoryRelay, type AgentRelay } from '../src/agents/relay.js';
import { allows, parseAllow, platformUrl, runAgent, targetOf } from '../src/agents/run.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** Database agents (FUE-11): queries of a connection handed to a program in the database's network, which only calls out. */

const JOB: AgentJob = { op: 'listDatabases', kind: 'clickhouse', settings: { url: 'http://db:8123', username: 'u', timeoutMs: 2_000, maxRows: 10, maxConcurrent: 1 }, password: 'p', args: [] };

describe('the relay between queries and agents', () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
    // An agent row for the jobs of the database relay to belong to.
    const team = (await world.db.query<{ id: string }>("SELECT id FROM teams WHERE slug = 'spain'"))[0]!.id;
    await world.db.query(`INSERT INTO db_agents (id, team_id, name, token_hash, prefix) VALUES ('11111111-1111-1111-1111-111111111111', $1, 'office', 'h', 'agt_x')`, [team]);
  });
  afterAll(async () => {
    await world?.db.close();
  });

  const AGENT = '11111111-1111-1111-1111-111111111111';
  /** What the agent gets when it asks: stops of earlier jobs may come first. */
  const takeJob = async (relay: AgentRelay) => {
    for (let i = 0; i < 5; i += 1) {
      const taken = await relay.take(AGENT, { waitMs: 1_000 });
      if (taken.jobs.length) return taken;
    }
    throw new Error('No job');
  };
  const kinds: [string, () => AgentRelay][] = [
    ['in memory', () => new MemoryRelay({ pickupMs: 300, travelMs: 300 })],
    ['in the database', () => new DatabaseRelay(world.db, new SecretBox(randomBytes(32)), { pickupMs: 600, travelMs: 600 })],
  ];

  for (const [label, make] of kinds) {
    describe(label, () => {
      it('hands a job to the agent that asks, and its answer back', async () => {
        const relay = make();
        const answer = relay.run(AGENT, JOB, { timeoutMs: 2_000 });
        const taken = await takeJob(relay);
        expect(taken.jobs).toHaveLength(1);
        expect(taken.jobs[0]!.job).toEqual(JOB);
        // Another agent's answer to it is not taken.
        expect(await relay.answer('22222222-2222-2222-2222-222222222222', taken.jobs[0]!.id, { ok: true, value: ['x'] })).toBe(false);
        expect(await relay.answer(AGENT, taken.jobs[0]!.id, { ok: true, value: ['sales'] })).toBe(true);
        expect(await answer).toEqual(['sales']);
        // Answered once.
        expect(await relay.answer(AGENT, taken.jobs[0]!.id, { ok: true, value: [] })).toBe(false);
        relay.close();
      });

      it('wakes an agent that waits for work as soon as there is some', async () => {
        const relay = make();
        const started = Date.now();
        const waiting = relay.take(AGENT, { waitMs: 5_000 });
        await new Promise((r) => setTimeout(r, 50));
        const answer = relay.run(AGENT, JOB, { timeoutMs: 2_000 });
        const taken = await waiting;
        expect(Date.now() - started).toBeLessThan(2_000);
        await relay.answer(AGENT, taken.jobs[0]!.id, { ok: false, error: { message: 'connect ECONNREFUSED 10.0.0.5:8123', code: 'ECONNREFUSED' } });
        await expect(answer).rejects.toMatchObject({ message: 'connect ECONNREFUSED 10.0.0.5:8123', code: 'ECONNREFUSED' });
        relay.close();
      });

      it('says so when no agent takes the job, or it does not answer in time', async () => {
        const relay = make();
        await expect(relay.run(AGENT, JOB, { timeoutMs: 100 })).rejects.toMatchObject({ code: 'connection.agent_no_pickup' });
        const late = relay.run(AGENT, JOB, { timeoutMs: 100 });
        expect((await takeJob(relay)).jobs).toHaveLength(1);
        await expect(late).rejects.toMatchObject({ code: 'connection.agent_timeout' });
        relay.close();
      });

      it('tells the agent to stop a job whose caller gave up', async () => {
        const relay = make();
        const stop = new AbortController();
        const answer = relay.run(AGENT, JOB, { timeoutMs: 5_000, signal: stop.signal });
        const taken = await takeJob(relay);
        stop.abort();
        await expect(answer).rejects.toThrow('The query was cancelled.');
        const next = await relay.take(AGENT, { waitMs: 1_000 });
        expect(next.cancel).toContain(taken.jobs[0]!.id);
        expect(await relay.answer(AGENT, taken.jobs[0]!.id, { ok: true, value: [] })).toBe(false);
        relay.close();
      });
    });
  }

  it('keeps the job, which carries the credential, encrypted in the database', async () => {
    const relay = new DatabaseRelay(world.db, new SecretBox(randomBytes(32)), { pickupMs: 600 });
    const answer = relay.run(AGENT, { ...JOB, password: 'very-secret-password' }, { timeoutMs: 1_000 });
    await new Promise((r) => setTimeout(r, 50));
    const stored = await world.db.query<{ job: string }>('SELECT job FROM agent_jobs');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.job).not.toContain('very-secret-password');
    await expect(answer).rejects.toMatchObject({ code: 'connection.agent_no_pickup' });
    expect(await world.db.query('SELECT 1 FROM agent_jobs')).toHaveLength(0);
    relay.close();
  });

  it('carries errors as the connector threw them', () => {
    const user = fromWire(toWire(new UserError('Unknown table x', 'invalid', 'query.unknown_table', { p1: 'x' })));
    expect(user).toBeInstanceOf(UserError);
    expect(user).toMatchObject({ message: 'Unknown table x', code: 'query.unknown_table', params: { p1: 'x' } });
    const network = fromWire(toWire(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })));
    expect(network).toMatchObject({ message: 'fetch failed', code: 'ECONNREFUSED' });
  });
});

describe('the addresses an agent allows', () => {
  it('reads hosts and ports, and the port of each kind of address', () => {
    const allow = parseAllow('10.0.0.5:8123, db.internal  [fd00::5]:5432');
    expect(allow).toEqual([
      { host: '10.0.0.5', port: 8123 },
      { host: 'db.internal', port: null },
      { host: 'fd00::5', port: 5432 },
    ]);
    expect(allows(allow, targetOf('http://10.0.0.5:8123'))).toBe(true);
    expect(allows(allow, targetOf('http://10.0.0.5:9000'))).toBe(false);
    expect(allows(allow, targetOf('postgres://DB.internal/sales'))).toBe(true);
    expect(allows(allow, targetOf('postgres://[fd00::5]/sales'))).toBe(true);
    expect(allows(allow, targetOf('https://10.0.0.5'))).toBe(false);
    expect(() => parseAllow('10.0.0.5:99999')).toThrow();
  });

  it('talks to the platform over https only (http on this machine, for tests)', () => {
    expect(platformUrl('https://dash.example.com/')).toBe('https://dash.example.com');
    expect(platformUrl('http://127.0.0.1:4000')).toBe('http://127.0.0.1:4000');
    expect(() => platformUrl('http://dash.example.com')).toThrow(/https/);
  });
});

// ------------------------------------------------------------------ through the platform

const lines = (rows: unknown[][]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const SELECT_ONE_AST = ['SelectWithUnionQuery (children 1)', ' ExpressionList (children 1)', '  SelectQuery (children 1)', '   ExpressionList (children 1)', '    Literal UInt64_1'];

/** A ClickHouse in the agent's network, which the platform itself cannot reach. */
async function privateClickHouse() {
  const state = { stuck: false, queries: 0 };
  const hanging: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    let sql = '';
    for await (const chunk of req) sql += chunk;
    if (state.stuck && !sql.startsWith('EXPLAIN') && !sql.includes('system.databases')) {
      hanging.push(res);
      return;
    }
    if (sql.includes('system.databases')) return res.end(lines([['name'], ['String'], ['other'], ['sales_es']]));
    if (sql === 'SELECT 1') return res.end(lines([[1]]));
    if (sql.startsWith('EXPLAIN AST')) return res.end(lines([['explain'], ['String'], ...SELECT_ONE_AST.map((l) => [l])]));
    state.queries += 1;
    res.end(lines([['campaign', 'sales'], ['String', 'UInt64'], ['a', 1], ['b', 2]]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    port: (server.address() as AddressInfo).port,
    state,
    hanging,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('a connection through an agent', () => {
  let world: World;
  let app: Hono;
  let server: ServerType;
  let base = '';
  let db: Awaited<ReturnType<typeof privateClickHouse>>;
  let cookie = '';
  let token = '';
  let agent: { stop: AbortController; done: Promise<void>; log: string[] } | null = null;

  const req = async (method: string, path: string, body?: unknown, as = cookie) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: { host: 'localhost', cookie: as, ...(method !== 'GET' ? { origin: 'http://localhost' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const signIn = async (email: string) => {
    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  };
  const startAgent = (t = token) => {
    const stop = new AbortController();
    const log: string[] = [];
    const done = runAgent({ url: base, token: t, allow: parseAllow(`127.0.0.1:${db.port}`), signal: stop.signal, log: (l) => log.push(l), backoff: [50] });
    agent = { stop, done, log };
    return agent;
  };
  const waitOnline = async () => {
    for (let i = 0; i < 100; i += 1) {
      const view = await req('GET', '/api/admin/teams/demo/spain');
      if (view.json.agents?.[0]?.online) return view.json.agents[0];
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The agent did not connect');
  };

  beforeAll(async () => {
    world = await buildWorld();
    // The platform's real ClickHouse connector: only the agent's network reaches the database.
    const pool = new ConnectorPool({ clickhouse: createClickHouseConnector }, world.services.pool.box);
    world.services.pool = pool;
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    db = await privateClickHouse();
    cookie = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    agent?.stop.abort();
    await agent?.done.catch(() => undefined);
    await db?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await world?.db.close();
  });

  it('is set up by a team lead: the agent’s token is shown once and kept as its hash', async () => {
    const luis = await signIn('luis@demo.com');
    expect((await req('POST', '/api/admin/teams/demo/spain/agents', { name: 'office' }, luis)).status).toBe(404);
    expect((await req('POST', '/api/admin/teams/demo/spain/agents', { name: 'Office net' })).json.code).toBe('agent.name_invalid');
    const created = await req('POST', '/api/admin/teams/demo/spain/agents', { name: 'office' });
    expect(created.status).toBe(200);
    expect(created.json.token).toMatch(/^agt_[\w-]{40,}$/);
    token = created.json.token;
    expect((await req('POST', '/api/admin/teams/demo/spain/agents', { name: 'office' })).json.code).toBe('agent.exists');
    const view = await req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.agents).toEqual([expect.objectContaining({ name: 'office', online: false, last_seen_at: null, connections: [] })]);
    expect(JSON.stringify(view.json)).not.toContain(token);
    const log = await req('GET', '/api/admin/teams/demo/spain/audit');
    expect(log.json.entries[0]).toMatchObject({ action: 'agent.create' });
    expect(JSON.stringify(log.json)).not.toContain(token);
  });

  it('says the agent is not connected before it runs', async () => {
    const r = await req('POST', '/api/admin/teams/demo/spain/connections/check', { url: db.url, username: 'reader', password: 'secret', agent: 'office' });
    expect(r.json).toMatchObject({ code: 'connection.agent_offline' });
  });

  it('reaches the database once the agent runs, only at the addresses it allows', async () => {
    startAgent();
    const seen = await waitOnline();
    expect(seen).toMatchObject({ allow: [`127.0.0.1:${db.port}`], version: expect.any(String) });
    const check = await req('POST', '/api/admin/teams/demo/spain/connections/check', { url: db.url, username: 'reader', password: 'secret', agent: 'office' });
    expect(check.json).toEqual({ databases: ['other', 'sales_es'] });
    // An address the agent was not told to allow is refused there, whatever the platform asks.
    const other = await req('POST', '/api/admin/teams/demo/spain/connections/check', { url: 'http://127.0.0.1:1', username: 'reader', password: 'secret', agent: 'office' });
    expect(other.json).toMatchObject({ code: 'agent.not_allowed', params: { p1: '127.0.0.1:1' } });
    expect(agent!.log.some((l) => l.includes('Refused to reach 127.0.0.1:1'))).toBe(true);
    // Agents reach the platform's own kinds only; and only the team's own agents.
    expect((await req('POST', '/api/admin/teams/demo/spain/connections/check', { url: 'http://127.0.0.1:1', username: 'r', password: 's', agent: 'nope' })).json.code).toBe('agent.not_found');
  });

  it('runs the connection’s queries through the agent', async () => {
    const created = await req('POST', '/api/admin/teams/demo/spain/connections', { name: 'remote', url: db.url, username: 'reader', password: 'secret', agent: 'office', databases: ['sales_es'] });
    expect(created.json).toEqual({ ok: true, extra: ['other'] });
    const view = await req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.connections.find((c: { name: string }) => c.name === 'remote')).toMatchObject({ agent: 'office' });
    expect(view.json.agents[0].connections).toEqual(['remote']);

    const conn = await getConnection(world.db, 'demo/spain', 'remote');
    const result = await world.services.pool.get(conn).query('SELECT campaign, sales FROM sales_es.t', { maxRows: 100, timeoutMs: 2_000 });
    expect(result.rows).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    expect(db.state.queries).toBe(1);
    expect((await req('POST', '/api/admin/teams/demo/spain/connections/remote/test')).json).toEqual({ ok: true, missing: [], extra: ['other'] });

  });

  it('stops a query on the agent when its caller gives up', async () => {
    const conn = await getConnection(world.db, 'demo/spain', 'remote');
    db.state.stuck = true;
    const stop = new AbortController();
    const running = world.services.pool.get(conn).query('SELECT campaign, sales FROM sales_es.t', { maxRows: 100, timeoutMs: 5_000, signal: stop.signal });
    for (let i = 0; i < 100 && !db.hanging.length; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(db.hanging).toHaveLength(1);
    stop.abort();
    await expect(running).rejects.toThrow('The query was cancelled.');
    // The agent hears it at its next request and drops the database's request.
    for (let i = 0; i < 100 && !db.hanging[0]!.destroyed; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(db.hanging[0]!.destroyed).toBe(true);
    db.state.stuck = false;
  });

  it('sends a saved password only through the agent it was saved for', async () => {
    const r = await req('PATCH', '/api/admin/teams/demo/spain/connections/remote', { agent: '' });
    expect(r.json.code).toBe('connection.password_again');
    expect((await req('DELETE', '/api/admin/teams/demo/spain/agents/office')).json).toMatchObject({ code: 'agent.in_use', params: { p1: 'remote' } });
  });

  it('a new token replaces the old one: the agent running with it stops', async () => {
    const rotated = await req('POST', '/api/admin/teams/demo/spain/agents/office/token');
    expect(rotated.json.token).not.toBe(token);
    await expect(agent!.done).rejects.toThrow(/refused the token/);
    // Answers sent with another token are not taken.
    const res = await app.request('http://localhost/agent/v1/poll', { method: 'POST', headers: { host: 'localhost', authorization: `Bearer ${token}` }, body: '{}' });
    expect(res.status).toBe(401);
    token = rotated.json.token;
    startAgent();
    await waitOnline();
    const conn = await getConnection(world.db, 'demo/spain', 'remote');
    expect((await world.services.pool.get(conn).query('SELECT campaign, sales FROM sales_es.t', { maxRows: 10, timeoutMs: 2_000 })).rows).toHaveLength(2);
  });

  it('is the team’s own: another team cannot use it, and it goes once nothing uses it', async () => {
    const eva = await signIn('eva@demo.com');
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'eva@demo.com' });
    const theirs = await req('POST', '/api/admin/teams/demo/colombia/connections/check', { url: db.url, username: 'r', password: 's', agent: 'office' }, eva);
    expect(theirs.json.code).toBe('agent.not_found');
    // Reached directly again (the test's machine reaches it), with the password typed: the agent is free.
    expect((await req('PATCH', '/api/admin/teams/demo/spain/connections/remote', { agent: '', password: 'secret' })).json).toMatchObject({ ok: true });
    const view = await req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.connections.find((c: { name: string }) => c.name === 'remote').agent).toBeNull();
    expect((await req('DELETE', '/api/admin/teams/demo/spain/agents/office')).status).toBe(200);
    await expect(agent!.done).rejects.toThrow(/refused the token/);
  });
});
