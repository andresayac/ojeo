import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ModelCall } from '../src/ai/agent.js';
import { Conversations } from '../src/ai/conversations.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { authenticate, type Principal } from '../src/auth.js';
import { sweep } from '../src/housekeeping.js';
import { claimTurn, isTurnRunning, PROCESS_ID, releaseProcessTurns, type RunningTurn } from '../src/turns.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * State that several server processes, and restarts, share through the
 * platform's database: the assistant turns running at once.
 */

const ORIGIN = 'http://localhost';
let world: World;
let ana: Principal;

// ---- a scripted assistant whose answers wait at a gate ----------------------

let gate: Promise<void> = Promise.resolve();
let openGate: () => void = () => undefined;
const closeGate = () => {
  gate = new Promise<void>((resolve) => (openGate = resolve));
};
const model: ModelCall = async (params) => {
  await gate;
  return {
    id: 'msg_state',
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: [{ type: 'text', text: 'Done.' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

// ---- server processes on one database ---------------------------------------

interface Process {
  app: Hono;
  /** Its PROCESS_ID: a fresh load of the modules has its own. */
  id: string;
}

/**
 * A server process of its own: the platform's modules loaded afresh, so
 * nothing they keep in memory is shared with another one. Only the database is.
 */
async function startProcess(): Promise<Process> {
  vi.resetModules();
  const { createApp } = await import('../src/app.js');
  const turns = await import('../src/turns.js');
  const app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: { model: () => model, keepAliveMs: 20 } }).app;
  return { app: app as unknown as Hono, id: turns.PROCESS_ID };
}

interface Call {
  body?: unknown;
  cookie?: string;
}

function send(p: Process, method: string, path: string, init: Call = {}): Promise<Response> {
  return Promise.resolve(
    p.app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

async function call(p: Process, method: string, path: string, init: Call = {}) {
  const res = await send(p, method, path, init);
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const newConversation = () => new Conversations(world.db, ana).create({ model: 'claude-opus-5-5', dashboardId: null, mode: 'build' });
const turnOf = (conversationId: string) => ({ conversationId, userId: ana.userId, teamId: ana.teamId });

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await saveAiSettings(world.db, world.services.pool.box, { organizationId: ana.organizationId, userId: ana.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
});

afterAll(async () => {
  openGate();
  await world?.files.closeAll();
  await world?.db.close();
});

describe('state every process shares', () => {
  it('limits running answers on every process', async () => {
    const [p1, p2] = [await startProcess(), await startProcess()];
    expect(p1.id).not.toBe(p2.id);
    const cookie = (await call(p1, 'POST', '/api/auth/login', { body: { email: 'ana@demo.com', password: PASSWORD } })).cookie;
    expect((await call(p2, 'POST', '/api/me/team', { body: { team: 'demo/spain' }, cookie })).status).toBe(200);
    const [c1, c2, c3] = await Promise.all([1, 2, 3].map(async () => (await call(p1, 'POST', '/api/chat', { body: {}, cookie })).json.id as string));
    closeGate();
    try {
      const first = await send(p1, 'POST', `/api/chat/${c1}/messages`, { body: { text: 'Hello' }, cookie });
      expect(first.status).toBe(200);
      // Another process sees the answer running.
      expect(await call(p2, 'POST', `/api/chat/${c1}/messages`, { body: { text: 'Again' }, cookie })).toMatchObject({ status: 400, json: { code: 'chat.busy' } });
      expect((await call(p2, 'GET', `/api/chat/${c1}`, { cookie })).json.running).toBe(true);
      expect(await call(p2, 'DELETE', `/api/chat/${c1}`, { cookie })).toMatchObject({ status: 400, json: { code: 'chat.busy' } });
      const second = await send(p2, 'POST', `/api/chat/${c2}/messages`, { body: { text: 'Hello' }, cookie });
      expect(second.status).toBe(200);
      // Two answers for one person, wherever they run.
      expect(await call(p1, 'POST', `/api/chat/${c3}/messages`, { body: { text: 'Hello' }, cookie })).toMatchObject({ status: 400, json: { code: 'chat.too_many' } });
      openGate();
      expect(await first.text()).toContain('event: done');
      expect(await second.text()).toContain('event: done');
    } finally {
      openGate();
    }
    expect((await call(p2, 'GET', `/api/chat/${c1}`, { cookie })).json.running).toBe(false);
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = ANY($1)', [[c1, c2]])).length).toBe(0);
    expect(await call(p2, 'POST', `/api/chat/${c3}/messages`, { body: { text: 'Hello' }, cookie })).toMatchObject({ status: 200 });
  });
});

describe('running answers', () => {
  it('stop counting once their process stopped', async () => {
    const [stuck, other1, other2] = [await newConversation(), await newConversation(), await newConversation()];
    // A process that stopped in the middle of three answers left their rows, with heartbeats two minutes old.
    for (const c of [stuck, other1, other2]) {
      await world.db.query(
        `INSERT INTO running_turns (conversation_id, user_id, team_id, process_id, turn_id, heartbeat_at)
         VALUES ($1, $2, $3, 'stopped', gen_random_uuid(), now() - interval '2 minutes')`,
        [c.id, ana.userId, ana.teamId],
      );
    }
    expect(await isTurnRunning(world.db, stuck.id)).toBe(false);
    // Neither the conversation nor the person's limit is held by them.
    const turn = (await claimTurn(world.db, turnOf(stuck.id))) as RunningTurn;
    expect(turn.conversationId).toBe(stuck.id);
    expect(await isTurnRunning(world.db, stuck.id)).toBe(true);
    await turn.release();
    expect(await isTurnRunning(world.db, stuck.id)).toBe(false);
    // Housekeeping deletes what is left.
    expect((await sweep(world.db)).running_turns).toBeGreaterThanOrEqual(2);
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = ANY($1)', [[other1.id, other2.id]])).length).toBe(0);
  });

  it('refresh their heartbeat while they run and delete their row when they end', async () => {
    const conv = await newConversation();
    const turn = (await claimTurn(world.db, turnOf(conv.id), { heartbeatMs: 20 })) as RunningTurn;
    await world.db.query(`UPDATE running_turns SET heartbeat_at = now() - interval '50 seconds' WHERE conversation_id = $1`, [conv.id]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const row = await world.db.query<{ age: number; process_id: string }>(
      'SELECT extract(epoch FROM now() - heartbeat_at)::float8 AS age, process_id FROM running_turns WHERE conversation_id = $1',
      [conv.id],
    );
    expect(row[0]!.age).toBeLessThan(5);
    expect(row[0]!.process_id).toBe(PROCESS_ID);
    await turn.release();
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = $1', [conv.id])).length).toBe(0);
  });

  it('are at most two per person and six per team, counting other processes', async () => {
    const convs = await Promise.all(Array.from({ length: 8 }, () => newConversation()));
    const elsewhere = (conversationId: string, userId: string) =>
      world.db.query(`INSERT INTO running_turns (conversation_id, user_id, team_id, process_id, turn_id) VALUES ($1, $2, $3, 'elsewhere', gen_random_uuid())`, [
        conversationId,
        userId,
        ana.teamId,
      ]);
    try {
      // Two of Ana's answers run on another process.
      await elsewhere(convs[0]!.id, ana.userId);
      await elsewhere(convs[1]!.id, ana.userId);
      expect(await claimTurn(world.db, turnOf(convs[7]!.id))).toBe('too_many');
      expect(await claimTurn(world.db, turnOf(convs[0]!.id))).toBe('busy');
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = $1', [convs[1]!.id]);
      // Five more people of the team wait for an answer: six in the team.
      for (const c of convs.slice(1, 6)) await elsewhere(c.id, randomUUID());
      expect(await claimTurn(world.db, turnOf(convs[7]!.id))).toBe('too_many');
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = $1', [convs[5]!.id]);
      const turn = (await claimTurn(world.db, turnOf(convs[7]!.id))) as RunningTurn;
      expect(turn.conversationId).toBe(convs[7]!.id);
      await turn.release();
    } finally {
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = ANY($1)', [convs.map((c) => c.id)]);
    }
  });

  it('are freed at once when their process stops', async () => {
    const conv = await newConversation();
    const turn = (await claimTurn(world.db, turnOf(conv.id))) as RunningTurn;
    expect(await releaseProcessTurns(world.db)).toBe(1);
    expect(await isTurnRunning(world.db, conv.id)).toBe(false);
    await turn.release();
  });
});
