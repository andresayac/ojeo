import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hono } from 'hono';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { addOrganizationAdmin } from '../src/access.js';
import { authenticate } from '../src/auth.js';
import { Workspace } from '../src/workspace.js';
import { checkOpenAiKey, openAiCompatibleModel, toChatRequest } from '../src/ai/openai-compatible.js';
import { aiCredentials, readAiSettings, saveAiSettings } from '../src/ai/settings.js';
import { buildWorld, DATASET, PASSWORD, type World } from './helpers.js';

/**
 * The assistant with a model behind an OpenAI-compatible API: requests in the
 * Messages format become chat completions and the streamed answers become
 * messages again, against a stand-in server that speaks that API.
 */

type Handler = (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let base = '';
const requests: Record<string, unknown>[] = [];
const handlers: Handler[] = [];

/** Streams chunks as server-sent events, then [DONE]. */
function stream(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

const textChunks = (text: string, usage = { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 200 } }) => [
  ...text.split(/(?<= )/).map((part) => ({ id: 'chatcmpl-1', model: 'test-model', choices: [{ index: 0, delta: { content: part } }] })),
  { id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { id: 'chatcmpl-1', choices: [], usage },
];

const toolChunks = (id: string, name: string, args: string) => [
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: { content: 'Let me look. ' } }] },
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] },
  // The arguments arrive in pieces, as real APIs send them.
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] } }] },
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] },
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  { id: 'chatcmpl-2', choices: [], usage: { prompt_tokens: 900, completion_tokens: 20 } },
];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (req.headers.authorization === 'Bearer bad-key') return void res.writeHead(401).end('{"error":{"message":"Incorrect API key"}}');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
      }
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push(body);
      const handler = handlers.shift();
      if (!handler) return void res.writeHead(500).end('{"error":{"message":"no reply queued"}}');
      handler(body, req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const params = (over: Partial<BetaMessageStreamParams> = {}): BetaMessageStreamParams =>
  ({
    model: 'test-model',
    max_tokens: 4096,
    system: [{ type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'list_datasets', description: 'Datasets', input_schema: { type: 'object', properties: { name: { type: 'string' } } } }],
    thinking: { type: 'adaptive' },
    ...over,
  }) as unknown as BetaMessageStreamParams;

describe('the request as a chat completion', () => {
  it('turns system, turns, tool calls and results, images and documents into chat messages', () => {
    const req = toChatRequest(
      params({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBE' }, title: 'report.pdf' },
              { type: 'text', text: 'What is in these?' },
            ],
          },
          { role: 'system', content: 'Context: dashboard sales, version 3.' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'secret', signature: 'x' },
              { type: 'text', text: 'Let me check.' },
              { type: 'tool_use', id: 'toolu_1', name: 'list_datasets', input: { name: 'sales' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '{"datasets":[]}' }] },
              { type: 'text', text: 'And now?' },
            ],
          },
        ] as never,
        tool_choice: { type: 'tool', name: 'list_datasets' },
      }),
    );
    expect(req.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'text', text: expect.stringMatching(/^\[report\.pdf: attached as application\/pdf: this model cannot read it here/) },
          { type: 'text', text: 'What is in these?' },
        ],
      },
      { role: 'system', content: 'Context: dashboard sales, version 3.' },
      { role: 'assistant', content: 'Let me check.', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'list_datasets', arguments: '{"name":"sales"}' } }] },
      { role: 'tool', tool_call_id: 'toolu_1', content: '{"datasets":[]}' },
      { role: 'user', content: 'And now?' },
    ]);
    expect(req.tools).toEqual([{ type: 'function', function: { name: 'list_datasets', description: 'Datasets', parameters: { type: 'object', properties: { name: { type: 'string' } } } } }]);
    expect(req.tool_choice).toEqual({ type: 'function', function: { name: 'list_datasets' } });
    expect(req).toMatchObject({ model: 'test-model', max_tokens: 4096, stream: true, stream_options: { include_usage: true } });
    // What only Claude has stays out.
    expect(JSON.stringify(req)).not.toMatch(/cache_control|thinking|secret/);
  });
});

describe('the streamed answer as a message', () => {
  it('streams text, announces each tool call once, and counts usage the Messages way', async () => {
    handlers.push((_b, _req, res) => stream(res, toolChunks('call_abc', 'list_datasets', '{"name":"sales"}')));
    const events: string[] = [];
    const usages: unknown[] = [];
    const call = openAiCompatibleModel({ baseUrl: base, apiKey: 'sk-test' });
    const message = await call(
      params(),
      {
        onBlock: (kind, block) => events.push(`block:${kind}${block.name ? `:${block.name}` : ''}`),
        onText: (d) => events.push(`text:${d}`),
        onThinking: (d) => events.push(`thinking:${d}`),
        onUsage: (u) => usages.push(u),
      },
      new AbortController().signal,
    );
    expect(events).toEqual(['block:text', 'text:Let me look. ', 'block:tool:list_datasets']);
    expect(message.content).toEqual([
      { type: 'text', text: 'Let me look. ', citations: null },
      { type: 'tool_use', id: 'call_abc', name: 'list_datasets', input: { name: 'sales' } },
    ]);
    expect(message.stop_reason).toBe('tool_use');
    expect(message.usage).toMatchObject({ input_tokens: 900, output_tokens: 20, cache_read_input_tokens: 0 });

    handlers.push((_b, _req, res) => stream(res, textChunks('All done here.')));
    const done = await call(params(), { onBlock: () => {}, onText: () => {}, onThinking: () => {} }, new AbortController().signal);
    expect(done.content).toEqual([{ type: 'text', text: 'All done here.', citations: null }]);
    expect(done.stop_reason).toBe('end_turn');
    // Cached input is counted apart, as Claude's cache reads are.
    expect(done.usage).toMatchObject({ input_tokens: 1000, output_tokens: 40, cache_read_input_tokens: 200 });
    expect(requests.at(-1)).toMatchObject({ model: 'test-model', stream: true });
  });

  it('turns errors into the SDK’s classes, retrying the ones worth retrying', async () => {
    const call = openAiCompatibleModel({ baseUrl: base, apiKey: 'sk-test' });
    const noop = { onBlock: () => {}, onText: () => {}, onThinking: () => {} };
    handlers.push((_b, _req, res) => res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"Incorrect API key"}}'));
    await expect(call(params(), noop, new AbortController().signal)).rejects.toBeInstanceOf(Anthropic.AuthenticationError);
    // Limited once, then answered.
    handlers.push((_b, _req, res) => res.writeHead(429).end('{"error":{"message":"slow down"}}'));
    handlers.push((_b, _req, res) => stream(res, textChunks('ok')));
    expect((await call(params(), noop, new AbortController().signal)).content).toEqual([{ type: 'text', text: 'ok', citations: null }]);
    handlers.push((_b, _req, res) => res.writeHead(400).end('{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}'));
    await expect(call(params(), noop, new AbortController().signal)).rejects.toBeInstanceOf(Anthropic.BadRequestError);
    // Arguments that are not JSON: the loop asks again, as for Claude's broken tool input.
    handlers.push((_b, _req, res) => stream(res, toolChunks('call_x', 'list_datasets', '{"name": oops')));
    await expect(call(params(), noop, new AbortController().signal)).rejects.toBeInstanceOf(Anthropic.AnthropicError);
    await expect(openAiCompatibleModel({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: '' })(params(), noop, new AbortController().signal)).rejects.toBeInstanceOf(
      Anthropic.APIConnectionError,
    );
  });

  it('checks an address and key by listing the models', async () => {
    expect(await checkOpenAiKey({ baseUrl: base, apiKey: 'good' })).toEqual({ ok: true });
    expect(await checkOpenAiKey({ baseUrl: base, apiKey: 'bad-key' })).toMatchObject({ ok: false, reason: 'rejected' });
    expect(await checkOpenAiKey({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: '' })).toMatchObject({ ok: false, reason: 'unreachable' });
  });
});

describe('an organization on another provider', () => {
  let world: World;
  let app: Hono;
  let cookie = '';
  const ORIGIN = 'http://localhost';
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: { host: 'localhost', ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    const text = await res.text();
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  };

  beforeAll(async () => {
    world = await buildWorld();
    // No stand-in model: the chat uses the organization's provider for real, here the stand-in server.
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: {} }).app as unknown as Hono;
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, who).saveDataset(DATASET);
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
    expect((await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD })).status).toBe(200);
    expect((await req('POST', '/api/me/team', { team: 'demo/spain' })).status).toBe(200);
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('saves the provider, address, model and prices, and checks them', async () => {
    const org = (await world.db.query<{ id: string }>("SELECT id FROM organizations WHERE slug = 'demo'"))[0]!.id;
    const user = (await world.db.query<{ id: string }>("SELECT id FROM users WHERE email = 'ana@demo.com'"))[0]!.id;
    const save = (input: Record<string, unknown>) => saveAiSettings(world.db, world.services.pool.box, { organizationId: org, userId: user, ...input });
    await expect(save({ provider: 'openai', model: 'test-model' })).rejects.toThrow(/address of the API/);
    await expect(save({ provider: 'openai', baseUrl: 'http://169.254.169.254/v1', model: 'test-model' })).rejects.toThrow(/reserved/);
    await expect(save({ provider: 'openai', baseUrl: base, model: 'has spaces' })).rejects.toThrow(/name of the model/);
    await expect(save({ provider: 'openai', baseUrl: base, model: 'test-model', priceInput: 1 })).rejects.toThrow(/both prices/);
    // A local server may take no key.
    const saved = await save({ provider: 'openai', baseUrl: `${base}/`, model: 'test-model', priceInput: 1, priceOutput: 2 });
    expect(saved).toMatchObject({ provider: 'openai', base_url: base, model: 'test-model', model_retired: false, price_input: 1, price_output: 2, key_hint: null });
    expect(await aiCredentials(world.db, world.services.pool.box, org)).toEqual({ provider: 'openai', apiKey: '', model: 'test-model', baseUrl: base, price: { input: 1, output: 2 } });
    // The route checks the address before saving.
    expect((await req('PUT', '/api/admin/orgs/demo/ai', { provider: 'openai', base_url: 'http://127.0.0.1:9/v1', model: 'test-model' })).json?.code).toBe('ai.key_unreachable');
    expect((await req('PUT', '/api/admin/orgs/demo/ai', { provider: 'openai', api_key: 'bad-key' })).json?.code).toBe('ai.key_rejected');
    expect((await readAiSettings(world.db, org)).base_url).toBe(base);
    // Back to Claude needs a key of its own.
    await expect(save({ provider: 'anthropic' })).rejects.toThrow(/Enter the API key/);
  });

  it('answers a turn with tools through that provider, and counts the cost at its prices', async () => {
    const conv = await req('POST', '/api/chat', { mode: 'analysis' });
    expect(conv.status).toBe(200);
    handlers.push((body, _req, res) => {
      // The platform's own tools go to the model as functions.
      expect((body['tools'] as { function: { name: string } }[]).map((t) => t.function.name)).toContain('list_datasets');
      stream(res, toolChunks('call_1', 'list_datasets', '{}'));
    });
    handlers.push((body, _req, res) => {
      const messages = body['messages'] as { role: string; tool_call_id?: string; content?: string }[];
      const result = messages.find((m) => m.role === 'tool');
      expect(result?.tool_call_id).toBe('call_1');
      expect(result?.content).toContain('sales_by_campaign');
      stream(res, [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'submit_analysis', arguments: JSON.stringify({ conclusion: 'One dataset: sales_by_campaign.', findings: [], ruled_out: [], unverified: [], next_step: '', visuals: [] }) } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 2000, completion_tokens: 100 } },
      ]);
    });
    const r = await req('POST', `/api/chat/${(conv.json as { id: string }).id}/messages`, { text: 'Which datasets are there?' });
    const events = r.text
      .split('\n\n')
      .map((chunk) => /^data: (.*)$/m.exec(chunk)?.[1])
      .filter((x): x is string => Boolean(x))
      .map((d) => JSON.parse(d) as { type: string; [k: string]: unknown });
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.map((e) => e.type)).toContain('analysis');
    // 900 + 2000 input tokens at $1 and 20 + 100 output tokens at $2 per million.
    const cost = await world.db.query<{ usd: number }>('SELECT sum(cost_usd) AS usd FROM ai_usage');
    expect(Number(cost[0]!.usd)).toBeCloseTo((2900 * 1 + 120 * 2) / 1_000_000, 9);
  });
});
