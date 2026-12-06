import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage, BetaMessageParam, BetaMessageStreamParams, BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { streamingModel, type ModelCall } from '../src/ai/agent.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { appToolsFor, catalogNote, DEFER_FROM, fitToTools, TOOL_SEARCH, TOOL_SEARCH_NAME, worthDeferring } from '../src/apps/search.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';
import { startFakeApp, type FakeAppState } from './fake-app.js';

/**
 * The assistant loads only the application tools it needs (MCP-8): past a
 * size, the tools of the team's applications go deferred behind the API's
 * tool search, with a short list of them in the system prompt; the platform's
 * own tools stay loaded, and another provider's model gets every tool.
 *
 * Team demo/spain: Ana (lead). The pretend CRM wants X-API-Key: test-key.
 */

const ORIGIN = 'http://localhost';
const APPS = '/api/admin/teams/demo/spain/apps';
let world: World;
let app: Hono;
let fake: { url: string; state: FakeAppState; close: () => Promise<void> };
let cookie = '';

const replies: { content: unknown[]; stop_reason: BetaMessage['stop_reason'] }[] = [];
const sent: BetaMessageStreamParams[] = [];
/** The API refuses deferred tools, with this message. */
let refusal: string | null = null;
/** A model that answers as scripted, telling the stream about its blocks as the real one does. */
const model = (): ModelCall => async (params, on) => {
  sent.push(params);
  if (refusal && (params.tools as SentTool[]).some((t) => t.defer_loading)) {
    throw new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: refusal } }, refusal, new Headers());
  }
  const reply = replies.shift();
  if (!reply) throw new Error('No scripted reply left');
  for (const b of reply.content as { type: string; id?: string; name?: string; tool_use_id?: string }[]) {
    if (b.type === 'tool_use' || b.type === 'server_tool_use') on.onBlock('tool', { id: b.id!, name: b.name! });
    if (b.type === 'tool_search_tool_result') on.onBlock('tool_done', { id: b.tool_use_id!, ok: true });
  }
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

async function req(method: string, path: string, body?: unknown) {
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
  if (set) cookie = set.split(';')[0]!;
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

type SentTool = BetaTool & { type?: string };
const toolsOf = (params: BetaMessageStreamParams) => params.tools as SentTool[];
const systemOf = (params: BetaMessageStreamParams) => (params.system as { text: string }[]).map((b) => b.text).join('\n');
const newConversation = async () => (await req('POST', '/api/chat', { mode: 'build' })).json.id as string;
const ask = (conv: string, text: string) => req('POST', `/api/chat/${conv}/messages`, { text, context: {} });
const reports = (n: number) => Array.from({ length: n }, (_, i) => `report_${String(i + 1).padStart(2, '0')}`);

beforeAll(async () => {
  world = await buildWorld();
  fake = await startFakeApp();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: { model } }).app as unknown as Hono;
  const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await saveAiSettings(world.db, world.services.pool.box, { organizationId: ana.organizationId, userId: ana.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
  await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD });
  await req('POST', '/api/me/team', { team: 'demo/spain' });
  const made = await req('POST', APPS, { name: 'crm', description: 'Customers and contracts', url: fake.url, header_name: 'X-API-Key', secret: 'test-key' });
  expect(made.status).toBe(200);
  expect((await req('PUT', `${APPS}/crm/tools`, { tools: ['find_customer', 'open_tickets'], class: 'read' })).json).toMatchObject({ ok: true });
});

afterAll(async () => {
  await fake?.close();
  await world?.db.close();
});

describe('a few application tools', () => {
  it('go as they are, with no search', async () => {
    replies.push({ content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn' });
    await ask(await newConversation(), 'Hi');
    const tools = toolsOf(sent.at(-1)!);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['app_crm__find_customer', 'app_crm__open_tickets']));
    expect(tools.some((t) => t.name === TOOL_SEARCH_NAME || t.defer_loading)).toBe(false);
    expect(systemOf(sent.at(-1)!)).not.toContain("The team's applications");
  });
});

describe('many application tools', () => {
  let conv = '';

  it('go deferred behind the tool search, with a short list of them in the system prompt; the platform’s stay loaded', async () => {
    fake.state.extraTools = 20;
    expect((await req('POST', `${APPS}/crm/refresh`)).json.added).toHaveLength(20);
    expect((await req('PUT', `${APPS}/crm/tools`, { tools: reports(20), class: 'read' })).json).toEqual({ ok: true, decided: 20 });
    conv = await newConversation();
    replies.push(
      {
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_1', name: TOOL_SEARCH_NAME, input: { query: 'crm customer' } },
          {
            type: 'tool_search_tool_result',
            tool_use_id: 'srvtoolu_1',
            content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'app_crm__find_customer' }] },
          },
          { type: 'tool_use', id: 'toolu_find', name: 'app_crm__find_customer', input: { name: 'north' } },
        ],
        stop_reason: 'tool_use',
      },
      { content: [{ type: 'text', text: 'Northwind pays 1200 a month.' }], stop_reason: 'end_turn' },
    );
    const from = sent.length;
    const streamed = (await ask(conv, 'How much does Northwind pay?')).text;
    const first = sent[from]!;
    const tools = toolsOf(first);
    expect(tools.find((t) => t.name === TOOL_SEARCH_NAME)).toEqual(TOOL_SEARCH);
    const apps = tools.filter((t) => t.name.startsWith('app_'));
    expect(apps).toHaveLength(22);
    expect(apps.every((t) => t.defer_loading === true)).toBe(true);
    expect(tools.filter((t) => !t.name.startsWith('app_')).some((t) => t.defer_loading)).toBe(false);
    expect(tools.map((t) => t.name)).toContain('run_query');
    const system = systemOf(first);
    expect(system).toContain(`Find them with ${TOOL_SEARCH_NAME}`);
    expect(system).toContain('- crm (Customers and contracts): find_customer, open_tickets, report_01, report_02');
    // The tool it found ran; the search went back to the model as it came.
    expect(fake.state.calls.at(-1)).toEqual({ tool: 'find_customer', args: { name: 'north' } });
    const second = JSON.stringify(sent[from + 1]!.messages);
    expect(second).toContain('"type":"server_tool_use"');
    expect(second).toContain('"tool_name":"app_crm__find_customer"');
    // The person sees the search as a step, done.
    expect(streamed).toContain(`"name":"${TOOL_SEARCH_NAME}"`);
    expect(streamed).toMatch(/event: tool_done\ndata: \{"type":"tool_done","id":"srvtoolu_1","ok":true\}/);
    const items = (await req('GET', `/api/chat/${conv}`)).json.items as { kind: string; name?: string; ok?: boolean | null }[];
    const steps = items.filter((i) => i.kind === 'tool').map((i) => [i.name, i.ok]);
    expect(steps).toEqual([
      [TOOL_SEARCH_NAME, true],
      ['app_crm__find_customer', true],
    ]);
    const [entry] = await world.db.query<{ details: { tools: Record<string, number> } }>("SELECT details FROM audit_log WHERE action = 'ai.question' ORDER BY id DESC LIMIT 1");
    expect(entry!.details.tools).toEqual({ [TOOL_SEARCH_NAME]: 1, app_crm__find_customer: 1 });
  });

  it('a conversation that searched keeps searching when the tools are fewer again; a new one does not', async () => {
    fake.state.extraTools = 0;
    expect((await req('POST', `${APPS}/crm/refresh`)).json.removed).toHaveLength(20);
    replies.push({ content: [{ type: 'text', text: 'Still 1200.' }], stop_reason: 'end_turn' });
    await ask(conv, 'And now?');
    const tools = toolsOf(sent.at(-1)!);
    expect(tools.find((t) => t.name === TOOL_SEARCH_NAME)).toBeTruthy();
    expect(tools.filter((t) => t.name.startsWith('app_')).map((t) => [t.name, t.defer_loading])).toEqual([
      ['app_crm__find_customer', true],
      ['app_crm__open_tickets', true],
    ]);
    replies.push({ content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn' });
    await ask(await newConversation(), 'Hi');
    expect(toolsOf(sent.at(-1)!).some((t) => t.name === TOOL_SEARCH_NAME || t.defer_loading)).toBe(false);
  });

  it('a tool found before and turned off since is left out of what is sent, not out of what is kept', async () => {
    await req('PUT', `${APPS}/crm/tools/find_customer`, { class: 'blocked' });
    replies.push({ content: [{ type: 'text', text: 'I cannot read customers any more.' }], stop_reason: 'end_turn' });
    await ask(conv, 'And Contoso?');
    const messages = sent.at(-1)!.messages as BetaMessageParam[];
    const found = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'tool_search_tool_result') as {
      content: { tool_references: unknown[] };
    };
    expect(found.content.tool_references).toEqual([]);
    const stored = await world.db.query<{ content: string }>("SELECT content FROM conversation_messages WHERE conversation_id = $1 AND content LIKE '%tool_search_tool_result%'", [conv]);
    expect(stored[0]!.content).toContain('"tool_name":"app_crm__find_customer"');
  });

  // Last of the file's conversations: once refused, this process sends the tools whole.
  it('if the API refuses the search, the call goes again with every tool loaded, and from then on', async () => {
    fake.state.extraTools = 20;
    await req('POST', `${APPS}/crm/refresh`);
    await req('PUT', `${APPS}/crm/tools`, { tools: reports(20), class: 'read' });
    refusal = 'tools.12: tool_search_tool_bm25_20251119 is not available for this model';
    replies.push({ content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn' });
    const from = sent.length;
    const fresh = await newConversation();
    const streamed = (await ask(fresh, 'Hi')).text;
    expect(streamed).not.toContain('event: error');
    expect((await req('GET', `/api/chat/${fresh}`)).json.items.at(-1)).toMatchObject({ kind: 'text', text: 'Hello.' });
    expect(sent.length - from).toBe(2);
    const retried = sent.at(-1)!;
    expect(toolsOf(retried).filter((t) => t.name.startsWith('app_'))).toHaveLength(21);
    expect(toolsOf(retried).some((t) => t.name === TOOL_SEARCH_NAME || t.defer_loading)).toBe(false);
    expect(systemOf(retried)).not.toContain("The team's applications");
    replies.push({ content: [{ type: 'text', text: 'Hello again.' }], stop_reason: 'end_turn' });
    await ask(await newConversation(), 'Hi');
    expect(toolsOf(sent.at(-1)!).some((t) => t.defer_loading)).toBe(false);
    refusal = null;
  });
});

describe('when deferring pays', () => {
  const tool = (name: string, description = 'A tool.'): BetaTool => ({ name, description, input_schema: { type: 'object' } });

  it('from many tools, or from long definitions', () => {
    const few = Array.from({ length: DEFER_FROM.tools - 1 }, (_, i) => tool(`t${i}`));
    expect(worthDeferring(few)).toBe(false);
    expect(worthDeferring([...few, tool('one_more')])).toBe(true);
    expect(worthDeferring([tool('long', 'x'.repeat(DEFER_FROM.chars))])).toBe(true);
  });

  it('never for another provider’s model, which has no tool search', () => {
    const many = Array.from({ length: 30 }, (_, i) => tool(`app_crm__t${i}`));
    const plan = appToolsFor({ tools: many, catalog: [{ app: 'crm', description: '', tools: many.map((t) => t.name) }] }, { provider: 'openai', history: [] });
    expect(plan).toEqual({ tools: many, note: null });
    expect(appToolsFor({ tools: many, catalog: [] }, { provider: 'anthropic', history: [] }).tools[0]).toEqual(TOOL_SEARCH);
  });

  it('the list in the system prompt stays short', () => {
    const names = Array.from({ length: 400 }, (_, i) => `a_rather_long_tool_name_${i}`);
    const note = catalogNote([{ app: 'erp', description: 'Orders\nand stock', tools: names }]);
    expect(note.length).toBeLessThan(5_000);
    expect(note).toContain('- erp (Orders and stock): a_rather_long_tool_name_0, ');
    expect(note).toMatch(/- and \d+ more tools: search for them\./);
  });
});

describe('a conversation that searched, sent without the search', () => {
  it('leaves the search out (the organization moved to a model without it), and keeps the turn', () => {
    const history: BetaMessageParam[] = [
      { role: 'user', content: 'Find it' },
      {
        role: 'assistant',
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_1', name: TOOL_SEARCH_NAME, input: { query: 'crm' } },
          { type: 'tool_search_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'tool_search_tool_search_result', tool_references: [] } },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Nothing found.' }] },
    ];
    const fitted = fitToTools(history, [{ name: 'run_query' }]);
    expect(fitted[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: "(Searched the applications' tools.)" }] });
    expect(fitted[2]).toBe(history[2]);
    // With the search there, nothing changes: the same array.
    expect(fitToTools(history, [TOOL_SEARCH])).toBe(history);
  });
});

describe('the real stream', () => {
  /** A client whose API answers with these stream events, complete. */
  function completeClient(events: object[]): Anthropic {
    const encoder = new TextEncoder();
    const fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const e of events) controller.enqueue(encoder.encode(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_search' } },
      );
    return new Anthropic({ apiKey: 'sk-ant-test-0123456789abcdef', maxRetries: 0, fetch: fetch as typeof globalThis.fetch });
  }

  it('shows the search as a step that starts and ends', async () => {
    const started = (index: number, block: object) => ({ type: 'content_block_start', index, content_block: block });
    const client = completeClient([
      {
        type: 'message_start',
        message: {
          id: 'msg_search',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
      started(0, { type: 'server_tool_use', id: 'srvtoolu_9', name: TOOL_SEARCH_NAME, input: {} }),
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"crm customer"}' } },
      { type: 'content_block_stop', index: 0 },
      started(1, {
        type: 'tool_search_tool_result',
        tool_use_id: 'srvtoolu_9',
        content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'app_crm__find_customer' }] },
      }),
      { type: 'content_block_stop', index: 1 },
      started(2, { type: 'text', text: '' }),
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Found it.' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 30 } },
      { type: 'message_stop' },
    ]);
    const blocks: [string, object][] = [];
    const message = await streamingModel(client)(
      { model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'Find Northwind' }] },
      { onBlock: (kind, block) => blocks.push([kind, block]), onText: () => undefined, onThinking: () => undefined },
      new AbortController().signal,
    );
    expect(blocks).toEqual([
      ['tool', { id: 'srvtoolu_9', name: TOOL_SEARCH_NAME }],
      ['tool_done', { id: 'srvtoolu_9', ok: true }],
      ['text', {}],
    ]);
    expect(message.content[0]).toMatchObject({ type: 'server_tool_use', input: { query: 'crm customer' } });
  });
});
