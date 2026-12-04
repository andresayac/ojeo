import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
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
function workbook(sheets: { name: string; xml: string }[], extra: Record<string, string> = {}): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml': `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('')}</Relationships>`,
    'xl/styles.xml': '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    ...extra,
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
