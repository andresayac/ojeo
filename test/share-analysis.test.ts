import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import type { ModelCall } from '../src/ai/agent.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Investigations shared with the team: read only by its members, rated by
 * whoever reads them, and offered as reference questions by a team lead.
 *
 * Team demo/spain: Ana (lead), Luis (viewer). Eva is in demo/colombia.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;

const replies: { content: unknown[]; stop_reason: BetaMessage['stop_reason'] }[] = [];
const model = (): ModelCall => async (params, on) => {
  const reply = replies.shift();
  if (!reply) throw new Error('No scripted reply left');
  for (const b of reply.content as { type: string; id?: string; name?: string }[]) if (b.type === 'tool_use') on.onBlock('tool', { id: b.id!, name: b.name! });
  return {
    id: `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: reply.content,
    stop_reason: reply.stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

class Browser {
  cookie = '';
  async req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const text = await res.text();
    let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }
}

async function signIn(email: string, team: string) {
  const b = new Browser();
  await b.req('POST', '/api/auth/login', { email, password: PASSWORD });
  await b.req('POST', '/api/me/team', { team });
  return b;
}

const ana = new Browser();
let luis: Browser;
let eva: Browser;
let conv = '';
const QUESTION = 'Which campaign sold the most last week?';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: { model } }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await saveAiSettings(world.db, world.services.pool.box, { organizationId: who.organizationId, userId: who.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
  Object.assign(ana, await signIn('ana@demo.com', 'demo/spain'));
  luis = await signIn('luis@demo.com', 'demo/spain');
  eva = await signIn('eva@demo.com', 'demo/colombia');
  // Ana asks; the assistant answers at once.
  conv = (await ana.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
  replies.push({
    content: [
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'submit_analysis',
        input: { conclusion: 'campaign_6 sold the most.', findings: [], ruled_out: [], unverified: [], next_step: '', visuals: [] },
      },
    ],
    stop_reason: 'tool_use',
  });
  await ana.req('POST', `/api/chat/${conv}/messages`, { text: QUESTION, context: {} });
});
afterAll(async () => {
  await world?.db.close();
});

describe('sharing an investigation', () => {
  it('is private until its owner shares it', async () => {
    expect((await luis.req('GET', `/api/chat/${conv}`)).status).toBe(404);
    expect((await luis.req('GET', '/api/chat/shared')).json).toEqual({ investigations: [] });
    expect((await luis.req('POST', `/api/chat/${conv}/share`, { shared: true })).status).toBe(404);
    expect((await ana.req('POST', `/api/chat/${conv}/share`, { shared: true })).json).toEqual({ shared: true });
  });

  it('lets the team read it, and not write in it or pin from it', async () => {
    const read = await luis.req('GET', `/api/chat/${conv}`);
    expect(read.json).toMatchObject({ mine: false, owner: 'Ana', shared: true, reference: false, can_reference: false, mode: 'analysis' });
    expect(read.json.items.find((i: { kind: string }) => i.kind === 'analysis')).toMatchObject({ answer: { conclusion: 'campaign_6 sold the most.' }, rating: { up: 0, down: 0, mine: null } });
    expect((await luis.req('POST', `/api/chat/${conv}/messages`, { text: 'And the week before?', context: {} })).status).toBe(404);
    expect((await luis.req('DELETE', `/api/chat/${conv}`)).status).toBe(404);
    expect((await luis.req('POST', `/api/chat/${conv}/pin`, { dashboard: 'x', visual: {} })).status).toBe(400);
    // Another team does not see it.
    expect((await eva.req('GET', `/api/chat/${conv}`)).status).toBe(404);
    expect((await eva.req('GET', '/api/chat/shared')).json).toEqual({ investigations: [] });
    // Its owner's view says it is theirs.
    expect((await ana.req('GET', `/api/chat/${conv}`)).json).toMatchObject({ mine: true, shared: true, can_reference: true });
  });

  it('is listed for the team with the question it asked', async () => {
    expect((await luis.req('GET', '/api/chat/shared')).json.investigations).toEqual([
      { id: conv, title: QUESTION, owner: 'Ana', mine: false, shared_at: expect.any(String), reference: false, question: QUESTION, up: 0, down: 0 },
    ]);
  });
});

describe('rating an answer', () => {
  it('takes each reader’s word once, with a note, and counts them', async () => {
    expect(await luis.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: -1, note: ' It counted cancelled orders. ' })).toMatchObject({
      json: { up: 0, down: 1, mine: { rating: -1, note: 'It counted cancelled orders.' }, notes: [{ name: 'Luis', rating: -1, note: 'It counted cancelled orders.' }] },
    });
    // Changed mind: one word per reader.
    expect((await luis.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: 1 })).json).toMatchObject({ up: 1, down: 0, mine: { rating: 1, note: null }, notes: [] });
    expect((await ana.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: 1, note: 'Right.' })).json).toMatchObject({ up: 2, down: 0, mine: { rating: 1 } });
    const read = await ana.req('GET', `/api/chat/${conv}`);
    expect(read.json.items.find((i: { kind: string }) => i.kind === 'analysis').rating).toMatchObject({ up: 2, down: 0, notes: [{ name: 'Ana', note: 'Right.' }] });
    expect((await luis.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: null })).json).toMatchObject({ up: 1, mine: null });
  });

  it('refuses a turn without an answer, a wrong rating, and someone who cannot read it', async () => {
    expect((await luis.req('POST', `/api/chat/${conv}/rating`, { turn: 7, rating: 1 })).json.code).toBe('chat.no_answer');
    expect((await luis.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: 5 })).json.code).toBe('chat.bad_rating');
    expect((await eva.req('POST', `/api/chat/${conv}/rating`, { turn: 1, rating: 1 })).status).toBe(404);
  });
});

describe('reference questions', () => {
  it('are shared investigations a team lead offers', async () => {
    expect((await luis.req('POST', `/api/chat/${conv}/reference`, { reference: true })).json.code).toBe('chat.lead_only');
    expect((await ana.req('POST', `/api/chat/${conv}/reference`, { reference: true })).json).toEqual({ reference: true });
    expect((await luis.req('GET', '/api/chat/shared')).json.investigations[0]).toMatchObject({ reference: true, question: QUESTION, up: 1 });
  });

  it('go when it is no longer shared, and so does the team’s access', async () => {
    expect((await ana.req('POST', `/api/chat/${conv}/share`, { shared: false })).json).toEqual({ shared: false });
    expect((await luis.req('GET', `/api/chat/${conv}`)).status).toBe(404);
    expect((await luis.req('GET', '/api/chat/shared')).json.investigations).toEqual([]);
    await ana.req('POST', `/api/chat/${conv}/share`, { shared: true });
    // Shared again, it is not a reference until a lead says so again.
    expect((await luis.req('GET', '/api/chat/shared')).json.investigations[0].reference).toBe(false);
    const logged = await world.db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'analysis.%' ORDER BY id");
    expect(logged.map((l) => l.action)).toEqual(['analysis.share', 'analysis.reference', 'analysis.unshare', 'analysis.share']);
  });

  it('cannot be marked on one not shared', async () => {
    await ana.req('POST', `/api/chat/${conv}/share`, { shared: false });
    expect((await ana.req('POST', `/api/chat/${conv}/reference`, { reference: true })).json.code).toBe('chat.not_shared');
  });
});
