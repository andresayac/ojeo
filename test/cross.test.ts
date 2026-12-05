import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { BetaMessage, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import type { ModelCall } from '../src/ai/agent.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Cross-referencing investigations (ANA-12): an analysis built on earlier
 * ones, its person's own or shared with the team, gets the evidence their
 * answers cite (with ids of its own and where each came from) and a note with
 * what they found, which its answer may cite.
 *
 * Team demo/spain: Ana (lead), Luis (viewer). Eva is in demo/colombia.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;

const replies: { content: unknown[]; stop_reason: BetaMessage['stop_reason'] }[] = [];
/** What the model was sent each call: the note must reach it. */
const sent: BetaMessageParam[][] = [];
const model = (): ModelCall => async (params, on) => {
  sent.push(params.messages as BetaMessageParam[]);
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

const answer = (conclusion: string, evidence: string[]) => ({
  content: [
    {
      type: 'tool_use',
      id: `toolu_${Math.random().toString(36).slice(2)}`,
      name: 'submit_analysis',
      input: { conclusion, findings: [{ text: conclusion, confidence: 'confirmed', evidence }], ruled_out: [], unverified: [], next_step: '', visuals: [] },
    },
  ],
  stop_reason: 'tool_use' as const,
});

let ana: Browser;
let luis: Browser;
let eva: Browser;
let sales = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: { model } }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await saveAiSettings(world.db, world.services.pool.box, { organizationId: who.organizationId, userId: who.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
  ana = await signIn('ana@demo.com', 'demo/spain');
  luis = await signIn('luis@demo.com', 'demo/spain');
  eva = await signIn('eva@demo.com', 'demo/colombia');
  // Ana's investigation reads the data once (E1) and answers with it; then she shares it.
  sales = (await ana.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
  replies.push(
    { content: [{ type: 'tool_use', id: 'toolu_q', name: 'run_query', input: { sql: 'SELECT campaign, count() AS sales FROM orders GROUP BY campaign' } }], stop_reason: 'tool_use' },
    answer('campaign_6 sold the most.', ['E1']),
  );
  await ana.req('POST', `/api/chat/${sales}/messages`, { text: 'Which campaign sold the most?', context: {} });
  await ana.req('POST', `/api/chat/${sales}/share`, { shared: true });
});

afterAll(async () => {
  await world?.db.close();
});

describe('an analysis built on earlier investigations', () => {
  let mine = '';

  it('gets the evidence they cite, marked with where it came from', async () => {
    mine = (await luis.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
    const crossed = await luis.req('POST', `/api/chat/${mine}/cross`, { investigations: [sales] });
    expect(crossed.json).toEqual({ crossed: [{ id: sales, title: 'Which campaign sold the most?', owner: 'Ana' }] });
    const evidence = (await luis.req('GET', `/api/chat/${mine}/evidence/E1`)).json;
    expect(evidence).toMatchObject({ id: 'E1', tool: 'run_query', origin: { conversation: sales, title: 'Which campaign sold the most?', owner: 'Ana', evidence: 'E1', at: expect.any(String) } });
    expect(evidence.rows).toHaveLength(7);
    expect((await luis.req('GET', `/api/chat/${mine}`)).json.crossed).toEqual([{ id: sales, title: 'Which campaign sold the most?', owner: 'Ana' }]);
  });

  it('tells the assistant what they found, and its answer may cite their evidence', async () => {
    sent.length = 0;
    replies.push(answer('campaign_6 still leads, as in Ana’s investigation.', ['E1']));
    await luis.req('POST', `/api/chat/${mine}/messages`, { text: 'Does campaign_6 still lead?', context: {} });
    const told = JSON.stringify(sent[0]);
    expect(told).toContain('builds this analysis on the investigation \\"Which campaign sold the most?\\" by Ana');
    expect(told).toContain('Its conclusion: campaign_6 sold the most.');
    expect(told).toContain('E1 (E1 there)');
    const read = (await luis.req('GET', `/api/chat/${mine}`)).json;
    expect(read.items.find((i: { kind: string }) => i.kind === 'analysis').answer.findings[0].evidence).toEqual(['E1']);
  });

  it('is refused on investigations it may not read, with no answer, of another kind, or too many', async () => {
    // Not shared: Luis cannot read it, so cannot build on it.
    const hers = (await ana.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
    replies.push(answer('Nothing.', []));
    await ana.req('POST', `/api/chat/${hers}/messages`, { text: 'Anything?', context: {} });
    expect((await luis.req('POST', `/api/chat/${mine}/cross`, { investigations: [hers] })).json.code).toBe('chat.not_found');
    // Another team does not see the shared one either.
    const evas = (await eva.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
    expect((await eva.req('POST', `/api/chat/${evas}/cross`, { investigations: [sales] })).json.code).toBe('chat.not_found');
    // One without an answer yet.
    const empty = (await luis.req('POST', '/api/chat', { mode: 'analysis' })).json.id;
    expect((await luis.req('POST', `/api/chat/${mine}/cross`, { investigations: [empty] })).json.code).toBe('chat.cross_no_answer');
    // A conversation that is not an analysis builds on nothing.
    const build = (await luis.req('POST', '/api/chat', { mode: 'build' })).json.id;
    expect((await luis.req('POST', `/api/chat/${build}/cross`, { investigations: [sales] })).json.code).toBe('chat.cross_analysis');
    // At most five.
    const many = Array.from({ length: 6 }, () => '00000000-0000-4000-8000-000000000000').map((x, i) => x.slice(0, -1) + i);
    expect((await luis.req('POST', `/api/chat/${empty}/cross`, { investigations: many })).json.code).toBe('chat.cross_too_many');
  });

  it('does not carry the same investigation twice', async () => {
    expect((await luis.req('POST', `/api/chat/${mine}/cross`, { investigations: [sales] })).json.crossed).toHaveLength(1);
    expect((await luis.req('GET', `/api/chat/${mine}/evidence/E2`)).status).toBe(404);
  });
});
