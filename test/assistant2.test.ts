import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage, BetaMessageStreamParams, BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { authenticate, type Principal } from '../src/auth.js';
import { runTurn, streamingModel, unfinishedUsage, type ChatEvent, type ModelCall } from '../src/ai/agent.js';
import { Conversations } from '../src/ai/conversations.js';
import { readUpload } from '../src/files.js';
import { readSheets } from '../src/xlsx.js';
import { buildWorld, zip, type World } from './helpers.js';

/**
 * The assistant, continued: attachments read with the hardened workbook
 * reader, usage of answers that do not finish, fallback answers, retired
 * models, long conversations and the size of what is sent.
 */

// ---------------------------------------------------------------- workbooks attached for the assistant

/** A workbook with the given sheets; style 1 shows a date. */
function workbook(sheets: { name: string; xml: string }[]): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml': `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('')}</Relationships>`,
    'xl/styles.xml': '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = s.xml));
  return zip(files);
}

const rows = (cells: string[][]) =>
  `<worksheet><sheetData>${cells.map((r, i) => `<row r="${i + 1}">${r.join('')}</row>`).join('')}</sheetData></worksheet>`;
const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const num = (ref: string, value: number, style = 0) => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${value}</v></c>`;

describe('workbooks attached for the assistant', () => {
  it('reads every sheet up to the limit with the hardened reader, dates as dates', () => {
    const book = workbook([
      { name: 'Orders', xml: rows([[inline('A1', 'day'), inline('B1', 'orders')], [num('A2', 46000, 1), num('B2', 12)]]) },
      { name: 'Notes', xml: rows([[inline('A1', 'Checked, "twice"')]]) },
    ]);
    const file = readUpload('report.xlsx', new Uint8Array(book));
    expect(file.kind).toBe('text');
    expect(file.data).toContain('Excel workbook "report.xlsx".');
    expect(file.data).toContain('Sheet "Orders":\nday,orders\n2025-12-09,12');
    expect(file.data).toContain('Sheet "Notes":\n"Checked, ""twice"""');
  });

  it('keeps to 8 sheets and 300 rows each, saying how many rows there were', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `S${i + 1}`, xml: rows([[inline('A1', `sheet ${i + 1}`)]]) }));
    const tall = rows(Array.from({ length: 450 }, (_, i) => [num(`A${i + 1}`, i + 1)]));
    many[0] = { name: 'S1', xml: tall };
    const file = readUpload('many.xlsx', new Uint8Array(workbook(many)));
    expect(file.data).toContain('Sheet "S1" (first 300 of 450 rows):');
    expect(file.data).toContain('Sheet "S8":');
    expect(file.data).not.toContain('Sheet "S9"');
    // The reader itself: a sheet the workbook lists but does not hold is left out.
    const sheets = readSheets(
      zip({
        'xl/workbook.xml': '<workbook><sheets><sheet name="Here" r:id="rId1"/><sheet name="Gone" r:id="rId2"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/gone.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml': rows([[inline('A1', 'x')]]),
      }),
      { maxSheets: 8, maxRows: 10, maxColumns: 10 },
    );
    expect(sheets.map((s) => s.name)).toEqual(['Here']);
  });

  it("explains the reader's refusals as an attachment's", () => {
    expect(() => readUpload('notes.docx', new Uint8Array(zip({ 'word/document.xml': '<w/>' })))).toThrow(expect.objectContaining({ code: 'file.unsupported' }));
    expect(() => readUpload('broken.xlsx', Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toThrow(expect.objectContaining({ code: 'file.unreadable' }));
    // A sheet that unpacks to more than 40 MB is too large, counted as it unpacks.
    const huge = workbook([{ name: 'Big', xml: `<worksheet><sheetData>${' '.repeat(41 * 1024 * 1024)}</sheetData></worksheet>` }]);
    expect(huge.length).toBeLessThan(1024 * 1024);
    expect(() => readUpload('big.xlsx', new Uint8Array(huge))).toThrow(expect.objectContaining({ code: 'file.too_large', params: { max: '40 MB unpacked' } }));
  });
});

// ---------------------------------------------------------------- a world for the loop

let world: World;
let ana: Principal;

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
});

afterAll(async () => {
  await world?.db.close();
});

const newConversation = (model = 'claude-opus-5-5') => new Conversations(world.db, ana).create({ model, dashboardId: null });

async function turn(conv: Awaited<ReturnType<typeof newConversation>>, text: string, model: ModelCall, signal = new AbortController().signal) {
  const events: ChatEvent[] = [];
  await runTurn({ services: world.services, who: ana, conversations: new Conversations(world.db, ana), model, retryDelay: () => 0 }, { conversation: conv, text }, (e) => events.push(e), signal);
  return events;
}

const usageOf = (conversationId: string) =>
  world.db.query<{ model: string; input_tokens: number; output_tokens: number; cost_usd: number }>(
    'SELECT model, input_tokens, output_tokens, cost_usd FROM ai_usage WHERE conversation_id = $1 ORDER BY created_at',
    [conversationId],
  );

// ---------------------------------------------------------------- an answer that does not finish

/** A client whose API answers with these stream events, then keeps the stream open until the request is aborted. */
function scriptedClient(events: { type: string }[]): Anthropic {
  const encoder = new TextEncoder();
  const fetch = async (_url: unknown, init?: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const e of events) controller.enqueue(encoder.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
          const stop = () => {
            try {
              controller.error(new DOMException('The operation was aborted.', 'AbortError'));
            } catch {
              // Already closed.
            }
          };
          if (init?.signal?.aborted) stop();
          else init?.signal?.addEventListener('abort', stop, { once: true });
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_scripted' } },
    );
  return new Anthropic({ apiKey: 'sk-ant-test-0123456789abcdef', maxRetries: 0, fetch: fetch as typeof globalThis.fetch });
}

describe('an answer that is stopped halfway', () => {
  const NOTE = 'Reading the draft first.';
  const TEXT = 'x'.repeat(600);
  const INPUT = '{"name":"sales","version":"draft"}';
  const started = (index: number, block: object) => ({ type: 'content_block_start', index, content_block: block });
  const delta = (index: number, d: object) => ({ type: 'content_block_delta', index, delta: d });
  const EVENTS = [
    {
      type: 'message_start',
      message: {
        id: 'msg_cut',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1200, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    started(0, { type: 'thinking', thinking: '', signature: '' }),
    delta(0, { type: 'thinking_delta', thinking: NOTE }),
    { type: 'content_block_stop', index: 0 },
    started(1, { type: 'text', text: '' }),
    delta(1, { type: 'text_delta', text: TEXT }),
    { type: 'content_block_stop', index: 1 },
    started(2, { type: 'tool_use', id: 'toolu_cut', name: 'get_dashboard', input: {} }),
    delta(2, { type: 'input_json_delta', partial_json: INPUT }),
  ];

  it('records an output estimated from the text, notes and tool input that streamed', async () => {
    const conv = await newConversation();
    const stop = new AbortController();
    const real = streamingModel(scriptedClient(EVENTS));
    // The person presses Stop while the tool input streams.
    const model: ModelCall = (params, on, signal) =>
      real(params, { ...on, onBlock: (kind, block) => (on.onBlock(kind, block), kind === 'tool' && setTimeout(() => stop.abort(), 30)) }, signal);
    const events = await turn(conv, 'Read the draft', model, stop.signal);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'stopped' });
    const expected = Math.ceil((NOTE.length + TEXT.length + INPUT.length) / 3);
    const rows = await usageOf(conv.id);
    expect(rows).toEqual([{ model: 'claude-opus-5-5', input_tokens: 1200, output_tokens: expected, cost_usd: expect.any(Number) }]);
    expect(rows[0]!.cost_usd).toBeCloseTo((1200 * 4 + expected * 20) / 1_000_000, 9);
    // Nothing of the stopped answer is kept.
    expect(await new Conversations(world.db, ana).messages(conv.id)).toEqual([]);
  });

  it('never counts less than the API already reported', () => {
    const reported = { input_tokens: 10, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as BetaUsage;
    expect(unfinishedUsage(reported, 30).output_tokens).toBe(500);
    expect(unfinishedUsage(reported, 3_000).output_tokens).toBe(1_000);
    expect(unfinishedUsage(reported, 3_000).input_tokens).toBe(10);
  });
});

// ---------------------------------------------------------------- a scripted model

type Reply = {
  content: { type: string; [k: string]: unknown }[];
  stop_reason?: BetaMessage['stop_reason'];
  usage?: Record<string, unknown>;
  input_transformations?: unknown[];
  context_management?: unknown;
};
let replies: Reply[] = [];
let seen: BetaMessageStreamParams[] = [];

/** Plays the queued replies in order and remembers every request. */
const scripted: ModelCall = async (params, on) => {
  const reply = replies.shift();
  if (!reply) throw new Error('No scripted reply left');
  seen.push(JSON.parse(JSON.stringify(params)) as BetaMessageStreamParams);
  for (const b of reply.content) if (b.type === 'tool_use') on.onBlock('tool', { id: b['id'] as string, name: b['name'] as string });
  return {
    id: `msg_${seen.length}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: reply.content,
    stop_reason: reply.stop_reason ?? (reply.content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    stop_sequence: null,
    stop_details: null,
    context_management: reply.context_management ?? null,
    usage: reply.usage ?? { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    ...(reply.input_transformations ? { input_transformations: reply.input_transformations } : {}),
  } as unknown as BetaMessage;
};

afterEach(() => {
  expect(replies).toEqual([]);
  replies = [];
  seen = [];
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- fallback answers

describe('an answer another model took over', () => {
  const FALLBACK = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: null } };

  it("neither sends back nor runs what the declined attempt wrote before the switch, and stores what it sends", async () => {
    const conv = await newConversation();
    replies.push(
      {
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-declined' },
          { type: 'text', text: 'Let me look at the tables.' },
          { type: 'tool_use', id: 'toolu_declined', name: 'list_tables', input: {} },
          FALLBACK,
          { type: 'thinking', thinking: '', signature: 'sig-fallback' },
          { type: 'tool_use', id: 'toolu_ok', name: 'list_tables', input: {} },
        ],
      },
      { content: [{ type: 'text', text: 'Done.' }] },
    );
    const events = await turn(conv, 'Which tables are there?', scripted);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'fallback' });
    expect(events.filter((e) => e.type === 'tool_done')).toEqual([
      { type: 'tool_done', id: 'toolu_declined', ok: false },
      { type: 'tool_done', id: 'toolu_ok', ok: true },
    ]);
    const [answer, results] = seen[1]!.messages.slice(-2) as { role: string; content: { type: string; [k: string]: unknown }[] }[];
    expect(answer!.role).toBe('assistant');
    expect(answer!.content).toEqual([
      { type: 'text', text: 'Let me look at the tables.' },
      FALLBACK,
      { type: 'thinking', thinking: '', signature: 'sig-fallback' },
      { type: 'tool_use', id: 'toolu_ok', name: 'list_tables', input: {} },
    ]);
    expect(results!.content.map((r) => r['tool_use_id'])).toEqual(['toolu_ok']);
    // Stored exactly as sent.
    const stored = await new Conversations(world.db, ana).messages(conv.id);
    expect(JSON.stringify(stored.slice(0, seen[1]!.messages.length))).toBe(JSON.stringify(seen[1]!.messages));
  });

  it('keeps an answer without a switch as it came', async () => {
    const { replayable } = await import('../src/ai/agent.js');
    const content = [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Hi' }] as Parameters<typeof replayable>[0];
    expect(replayable(content)).toBe(content);
  });
});

// ---------------------------------------------------------------- reasoning the API set aside

describe('reasoning the API set aside', () => {
  it('is logged with its reason once per turn, not hidden by drop_block', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conv = await newConversation();
    const dropped = [{ type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' }];
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_t', name: 'list_tables', input: {} }], input_transformations: dropped },
      { content: [{ type: 'text', text: 'Done.' }], input_transformations: [...dropped, { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'model_binding_mismatch' }] },
    );
    await turn(conv, 'Tables?', scripted);
    // The request still asks the API to drop instead of failing.
    expect(seen[0]!.thinking).toMatchObject({ block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(conv.id);
    expect(lines[0]).toContain('messages.1.content.0 dropped: prefix_binding_mismatch');
    expect(lines[0]).toContain('a bug');
    expect(lines[1]).not.toContain('messages.1.content.0');
    expect(lines[1]).toContain('messages.3.content.0 dropped: model_binding_mismatch');
  });

  it('says nothing when nothing was set aside', async () => {
    const { droppedReasoningWarning } = await import('../src/ai/agent.js');
    expect(droppedReasoningWarning([], new Set())).toBeNull();
    expect(droppedReasoningWarning(undefined, new Set())).toBeNull();
  });
});

// ---------------------------------------------------------------- models the platform no longer offers

describe('a model the platform no longer offers', () => {
  const RETIRED = 'claude-retired-1';
  const orgId = () => ana.organizationId;

  it('makes the organization choose again, and stops the assistant saying so, without putting another in its place', async () => {
    const { aiCredentials, readAiSettings, saveAiSettings, teamUsage } = await import('../src/ai/settings.js');
    const box = world.services.pool.box;
    await saveAiSettings(world.db, box, { organizationId: orgId(), userId: ana.userId, apiKey: 'sk-ant-test-0123456789abcdef', model: 'claude-opus-5-5' });
    await world.db.query('UPDATE organization_ai SET model = $2 WHERE organization_id = $1', [orgId(), RETIRED]);

    expect(await readAiSettings(world.db, orgId())).toMatchObject({ model: RETIRED, model_retired: true });
    expect(await teamUsage(world.db, { teamId: ana.teamId, timeZone: 'UTC' })).toMatchObject({ enabled: true, model_retired: true });
    await expect(aiCredentials(world.db, box, orgId())).rejects.toMatchObject({ code: 'ai.model_retired', params: { p1: RETIRED } });
    // Saving anything else, or the same model back, asks for a model.
    const save = (fields: { model?: string; teamMonthlyLimitUsd?: unknown }) => saveAiSettings(world.db, box, { organizationId: orgId(), userId: ana.userId, ...fields });
    await expect(save({ teamMonthlyLimitUsd: 30 })).rejects.toMatchObject({ code: 'ai.choose_model', params: { p1: RETIRED } });
    await expect(save({ model: RETIRED })).rejects.toMatchObject({ code: 'ai.choose_model' });
    await expect(save({ model: 'toString' })).rejects.toMatchObject({ code: 'ai.bad_model' });
    expect((await readAiSettings(world.db, orgId())).model).toBe(RETIRED);
    // Choosing one brings the assistant back.
    expect(await save({ model: 'claude-sonnet-5-5' })).toMatchObject({ model: 'claude-sonnet-5-5', model_retired: false });
    expect((await aiCredentials(world.db, box, orgId()))!.model).toBe('claude-sonnet-5-5');
    // Another provider's model is the organization's to name: never retired, for the team either.
    await world.db.query("UPDATE organization_ai SET provider = 'openai', model = 'gpt-4.1-mini', base_url = 'https://api.example.com/v1' WHERE organization_id = $1", [orgId()]);
    expect(await readAiSettings(world.db, orgId())).toMatchObject({ model_retired: false });
    expect(await teamUsage(world.db, { teamId: ana.teamId, timeZone: 'UTC' })).toMatchObject({ enabled: true, model_retired: false });
    await world.db.query("UPDATE organization_ai SET provider = 'anthropic', model = 'claude-sonnet-5-5', base_url = NULL WHERE organization_id = $1", [orgId()]);
  });

  it("moves a conversation on a retired model to the organization's model, once, with a notice", async () => {
    const conv = await newConversation(RETIRED);
    replies.push({ content: [{ type: 'text', text: 'Hello.' }] }, { content: [{ type: 'text', text: 'Again.' }] });
    const events = await turn(conv, 'Hello', scripted);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'model_changed' });
    expect(seen[0]!.model).toBe('claude-sonnet-5-5');
    const moved = await new Conversations(world.db, ana).get(conv.id);
    expect(moved.model).toBe('claude-sonnet-5-5');
    expect((await usageOf(conv.id))[0]!.model).toBe('claude-sonnet-5-5');
    const again = await turn(moved, 'Again', scripted);
    expect(again.filter((e) => e.type === 'notice')).toEqual([]);
    expect(seen[1]!.model).toBe('claude-sonnet-5-5');
  });

  it('answers nothing when the organization has no offered model either', async () => {
    await world.db.query('UPDATE organization_ai SET model = $2 WHERE organization_id = $1', [orgId(), RETIRED]);
    const conv = await newConversation(RETIRED);
    const events = await turn(conv, 'Hello', scripted);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'ai.model_retired', params: { p1: RETIRED } });
    expect(seen).toEqual([]);
    await world.db.query('UPDATE organization_ai SET model = $2 WHERE organization_id = $1', [orgId(), 'claude-opus-5-5']);
  });
});

// ---------------------------------------------------------------- long conversations

describe('a long conversation', () => {
  const big = (prompt: number, cleared = 0) => ({
    usage: { input_tokens: 1_000, output_tokens: 10, cache_read_input_tokens: prompt - 1_000, cache_creation_input_tokens: 0 },
    ...(cleared ? { context_management: { applied_edits: [{ type: 'clear_tool_uses_20250919', cleared_input_tokens: cleared, cleared_tool_uses: 4 }] } } : {}),
  });

  it('asks the API to clear old tool results and summarize, the same way on every request, without touching what is stored', async () => {
    const { buildRequest, CLEAR_TOOL_RESULTS_AT, COMPACT_AT } = await import('../src/ai/agent.js');
    const tool = (name: string) => ({ name, description: name, input_schema: { type: 'object' as const } });
    const p = buildRequest('claude-opus-5-5', [tool('read_guide'), tool('run_query')], [{ role: 'user', content: 'Hi' }]);
    expect(p.betas).toEqual(expect.arrayContaining(['context-management-2025-06-27', 'compact-2026-01-12']));
    expect(p.context_management).toEqual({
      edits: [
        {
          type: 'clear_tool_uses_20250919',
          trigger: { type: 'input_tokens', value: CLEAR_TOOL_RESULTS_AT },
          keep: { type: 'tool_uses', value: 6 },
          clear_at_least: { type: 'input_tokens', value: 50_000 },
          // Only tools the request has: instructions and reference are never cleared.
          exclude_tools: ['read_guide'],
        },
        { type: 'compact_20260112', trigger: { type: 'input_tokens', value: COMPACT_AT } },
      ],
    });
    expect(COMPACT_AT).toBeGreaterThan(CLEAR_TOOL_RESULTS_AT);
    expect(COMPACT_AT).toBeLessThan(1_000_000);
  });

  it('tells the person once a turn when it gets long, counting what the API cleared', async () => {
    const conv = await newConversation();
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_l1', name: 'list_tables', input: {} }], ...big(120_000, 40_000) },
      { content: [{ type: 'text', text: 'Done.' }], ...big(170_000) },
    );
    const events = await turn(conv, 'Again', scripted);
    expect(events.filter((e) => e.type === 'notice')).toEqual([expect.objectContaining({ code: 'long_conversation' })]);
    replies.push({ content: [{ type: 'text', text: 'Short.' }], ...big(20_000) });
    expect((await turn(conv, 'Short one', scripted)).filter((e) => e.type === 'notice')).toEqual([]);
  });

  it('keeps a summary the API made and sends it back as it came, billing the summary too', async () => {
    const conv = await newConversation();
    const compaction = { type: 'compaction', content: 'Summary of the earlier conversation.', encrypted_content: 'enc', signature: 'sig-compaction' };
    replies.push(
      {
        content: [compaction, { type: 'text', text: 'Carrying on.' }],
        usage: {
          input_tokens: 2_000,
          output_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [
            { type: 'compaction', input_tokens: 400_000, output_tokens: 3_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
            { type: 'message', input_tokens: 2_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
          ],
        },
      },
      { content: [{ type: 'text', text: 'Next.' }] },
    );
    const events = await turn(conv, 'Go on', scripted);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'compacted' });
    expect((await usageOf(conv.id))[0]!.input_tokens).toBe(402_000);
    await turn(conv, 'And then?', scripted);
    const sent = seen[1]!.messages;
    expect(sent.find((m) => m.role === 'assistant')!.content).toEqual([compaction, { type: 'text', text: 'Carrying on.' }]);
    expect(JSON.stringify(await new Conversations(world.db, ana).messages(conv.id))).toContain('sig-compaction');
  });

  it('ends with a clear message when the context is full, instead of a generic error', async () => {
    const conv = await newConversation();
    replies.push({ content: [{ type: 'tool_use', id: 'toolu_full', name: 'list_tables', input: {} }], stop_reason: 'model_context_window_exceeded' });
    const full = await turn(conv, 'More', scripted);
    expect(full.find((e) => e.type === 'notice')).toMatchObject({ code: 'context_full' });
    expect(full.some((e) => e.type === 'tool_done' && e.ok)).toBe(false);
    expect(await new Conversations(world.db, ana).messages(conv.id)).toEqual([]);

    const tooLong = new Anthropic.BadRequestError(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1048577 tokens > 1000000 maximum' } },
      undefined,
      new Headers(),
    );
    const failing: ModelCall = async () => {
      throw tooLong;
    };
    const events = await turn(conv, 'More', failing);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'ai.context_full' });
  });
});

// ---------------------------------------------------------------- the size of what is sent

describe('files and the size of a request', () => {
  const MB = 1024 * 1024;
  const pdf = (size: number) => ({ name: 'report.pdf', media_type: 'application/pdf', kind: 'pdf' as const, size, data: 'JVBERi0xLjcK' });

  it('keeps the files of a conversation within what a request can hold, counted as sent', async () => {
    const { MAX_CONVERSATION_FILE_CHARS, sentChars } = await import('../src/files.js');
    const conv = await newConversation();
    const conversations = new Conversations(world.db, ana);
    // 9 MB of PDF goes as 12 MB of base64; a second one would make 24 MB.
    expect(sentChars(pdf(9 * MB))).toBe(12 * MB);
    await conversations.addFile(conv.id, pdf(9 * MB));
    await expect(conversations.addFile(conv.id, pdf(9 * MB))).rejects.toMatchObject({ code: 'file.total_too_large', params: { max: '15 MB' } });
    // A workbook counts its text, not its file size.
    const text = { name: 'leads.xlsx', media_type: 'text/plain', kind: 'text' as const, size: 9 * MB, data: 'Excel workbook "leads.xlsx".' };
    await conversations.addFile(conv.id, text);
    expect((await conversations.files(conv.id)).size).toBe(2);
    expect(12 * MB + text.data.length).toBeLessThanOrEqual(MAX_CONVERSATION_FILE_CHARS);
    // Each conversation has its own budget.
    await new Conversations(world.db, ana).addFile((await newConversation()).id, pdf(9 * MB));
  });

  it('says so when the API finds a request too large', async () => {
    const conv = await newConversation();
    const failing: ModelCall = async () => {
      throw new Anthropic.ContentTooLargeError(413, { type: 'error', error: { type: 'request_too_large', message: 'Request exceeds the maximum size' } }, undefined, new Headers());
    };
    const events = await turn(conv, 'Read these', failing);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'ai.request_too_large' });
  });
});
