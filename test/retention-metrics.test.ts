import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin } from '../src/access.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { recordUsage } from '../src/ai/settings.js';
import { loadConfig } from '../src/config.js';
import { sweep } from '../src/housekeeping.js';
import { countedMailer } from '../src/mail.js';
import { Counter, Histogram, metrics, renderMetrics } from '../src/metrics.js';
import { retentionOf, setRetention } from '../src/retention.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, type World } from './helpers.js';

/**
 * How long an organization keeps what its people asked and did, and what the
 * server counts for those who run it (/metrics).
 *
 * Team demo/spain: Ana (lead, and admin of the organization here), Luis (viewer).
 */

const ORIGIN = 'http://localhost';
const TOKEN = 'metrics-token-for-the-tests-0123';
let world: World;
let app: Hono;
let ana: Principal;
let orgId = '';
let cookie = '';

const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: 'localhost',
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0]!;
  return res;
};

/** A conversation of Ana's whose last message was `days` ago. */
const conversation = async (days: number) => {
  const [row] = await world.db.query<{ id: string }>(
    `INSERT INTO conversations (id, team_id, user_id, title, model, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, 'Old question', 'claude-opus-5-5', now() - make_interval(days => $3), now() - make_interval(days => $3)) RETURNING id`,
    [ana.teamId, ana.userId, days],
  );
  return row!.id;
};
const exists = async (table: string, where: string, params: unknown[]) => (await world.db.query(`SELECT 1 FROM ${table} WHERE ${where}`, params)).length > 0;

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', metricsToken: TOKEN }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  orgId = ana.organizationId;
  await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
  await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD });
  await req('POST', '/api/me/team', { team: 'demo/spain' });
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('how long data is kept', () => {
  it('is everything but the query log, which keeps 90 days, until an admin chooses', async () => {
    expect(await retentionOf(world.db, orgId)).toEqual({ conversations: null, query_log: 90, activity: null });
    await expect(setRetention(world.db, orgId, { conversations: 45 })).rejects.toMatchObject({ code: 'org.bad_retention' });
    await expect(setRetention(world.db, orgId, { query_log: null })).rejects.toMatchObject({ code: 'org.bad_retention' });
    // An admin chooses in the organization's page; the change is logged.
    const set = await req('PUT', '/api/admin/orgs/demo/retention', { conversations: 30, activity: 365 });
    expect(await set.json()).toEqual({ conversations: 30, query_log: 90, activity: 365 });
    expect(((await (await req('GET', '/api/admin/orgs/demo')).json()) as { retention: unknown }).retention).toEqual({ conversations: 30, query_log: 90, activity: 365 });
    expect(await exists('audit_log', "action = 'org.retention'", [])).toBe(true);
  });

  it('deletes what is older within the hour: never a conversation the assistant is answering, and never what was spent', async () => {
    const old = await conversation(40);
    const recent = await conversation(10);
    const running = await conversation(40);
    await world.db.query(
      `INSERT INTO running_turns (conversation_id, user_id, team_id, process_id, turn_id) VALUES ($1, $2, $3, 'p1', gen_random_uuid())`,
      [running, ana.userId, ana.teamId],
    );
    await world.db.query('INSERT INTO conversation_messages (conversation_id, seq, turn, role, content) VALUES ($1, 1, 1, $2, $3)', [old, 'user', JSON.stringify('Which campaign?')]);
    await recordUsage(world.db, { organizationId: orgId, teamId: ana.teamId, userId: ana.userId, conversationId: old, model: 'claude-opus-5-5', cost: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, usd: 0.25 } });
    await new Workspace(world.services, ana).saveDataset(DATASET);
    await world.db.query(`UPDATE query_log SET created_at = now() - interval '100 days'`);
    await world.db.query(`UPDATE audit_log SET created_at = now() - interval '400 days' WHERE action = 'org.retention'`);

    const deleted = await sweep(world.db);
    expect(deleted).toMatchObject({ conversations: 1, query_log: 1, audit_log: 1 });
    expect(await exists('conversations', 'id = $1', [old])).toBe(false);
    expect(await exists('conversation_messages', 'conversation_id = $1', [old])).toBe(false);
    expect(await exists('conversations', 'id = $1', [recent])).toBe(true);
    expect(await exists('conversations', 'id = $1', [running])).toBe(true);
    // What was spent stays, without the conversation.
    expect(await world.db.query('SELECT conversation_id, cost_usd FROM ai_usage')).toEqual([{ conversation_id: null, cost_usd: 0.25 }]);
    expect(metrics.housekeeping.value({ table: 'conversations' })).toBeGreaterThanOrEqual(1);
  });
});

describe('/metrics', () => {
  it('counts in the text format scrapers read', () => {
    const c = new Counter('t_total', 'Things.');
    c.inc({ kind: 'a"b' });
    c.inc({ kind: 'a"b' }, 2);
    const h = new Histogram('t_seconds', 'Time.', [0.1, 1]);
    h.observe({ part: 'api' }, 0.5);
    expect(c.render()).toBe('# HELP t_total Things.\n# TYPE t_total counter\nt_total{kind="a\\"b"} 3');
    expect(h.render().split('\n')).toEqual([
      '# HELP t_seconds Time.',
      '# TYPE t_seconds histogram',
      't_seconds_bucket{part="api",le="0.1"} 0',
      't_seconds_bucket{part="api",le="1"} 1',
      't_seconds_bucket{part="api",le="+Inf"} 1',
      't_seconds_sum{part="api"} 0.5',
      't_seconds_count{part="api"} 1',
    ]);
    expect(renderMetrics([{ name: 'g', help: 'A gauge.', value: 2 }])).toMatch(/^# HELP g A gauge\.\n# TYPE g gauge\ng 2\n/);
  });

  it('answers only a scraper with the token, and only when one is set', async () => {
    expect((await req('GET', '/metrics')).status).toBe(401);
    expect((await req('GET', '/metrics', undefined, { authorization: 'Bearer wrong-token-of-the-same-size-012' })).status).toBe(401);
    const off = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    expect((await off.request(`${ORIGIN}/metrics`, { headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
    expect(() => loadConfig({ METRICS_TOKEN: 'short', NODE_ENV: 'test' } as NodeJS.ProcessEnv)).toThrow(/at least 24 characters/);
  });

  it('says how the server is doing: requests, queries, the cache, the assistant and emails', async () => {
    await req('GET', '/api/me');
    const ws = new Workspace(world.services, ana);
    await ws.datasetRows(DATASET.name, { from: '2026-01-01' });
    await ws.datasetRows(DATASET.name, { from: '2026-01-01' });
    const sent: string[] = [];
    const mailer = countedMailer({ send: async (m) => void sent.push(m.subject) });
    await mailer.send({ to: 'x@example.com', subject: 'Hi', text: 'Hi' });
    await expect(countedMailer({ send: async () => Promise.reject(new Error('down')) }).send({ to: 'x@example.com', subject: 'Hi', text: 'Hi' })).rejects.toThrow('down');

    const res = await req('GET', '/metrics', undefined, { authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    for (const line of [
      'platform_info{version="0.2.0"} 1',
      'platform_database_up 1',
      'platform_http_requests_total{part="api",status="2xx"}',
      'platform_queries_total{outcome="ok",source="dashboard"} 1',
      'platform_result_cache_total{result="miss"}',
      'platform_result_cache_total{result="hit"}',
      'platform_ai_cost_usd_total 0.25',
      'platform_ai_tokens_total{kind="input"} 10',
      'platform_emails_total{outcome="sent"} 1',
      'platform_emails_total{outcome="failed"} 1',
      'platform_housekeeping_deleted_total{table="conversations"}',
    ]) {
      expect(text).toContain(line);
    }
    // Nothing a person typed or named: no email, no dataset, no path.
    expect(text).not.toMatch(/example\.com|sales_by_campaign|\/api\/me/);
  });
});
