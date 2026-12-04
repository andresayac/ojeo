import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import type { Hono } from 'hono';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { addOrganizationAdmin } from '../src/access.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { validateDashboard } from '../src/dashboards/validate.js';
import { Workspace } from '../src/workspace.js';
import type { ModelCall } from '../src/ai/agent.js';
import { CREATE_SYSTEM_PROMPT } from '../src/ai/create.js';
import { readUpload } from '../src/files.js';
import { todayIn } from '../src/shared/template.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** The creation wizard: start, plan the data in plain words, pick a look, and a draft built from the plan. */

const ORIGIN = 'http://localhost';
const KEY = 'sk-ant-test-0123456789abcdef';
let world: World;
let app: Hono;

type Scripted = { content: unknown[]; stop_reason: BetaMessage['stop_reason'] };
const replies: Scripted[] = [];
const violations: string[] = [];
const seen: BetaMessageStreamParams[] = [];

const fakeModel = (): ModelCall => async (params, on) => {
  params.messages.forEach((m, i) => {
    if (m.role !== 'system') return;
    if (params.messages[i - 1]?.role !== 'user') violations.push(`messages.${i}: role 'system' must follow a 'user' message`);
    const next = params.messages[i + 1];
    if (next && next.role !== 'assistant') violations.push(`messages.${i}: role 'system' must precede an 'assistant' message or end the array`);
  });
  // A stored file reference must never reach the API.
  if (JSON.stringify(params.messages).includes('platform_file')) violations.push('a file reference reached the API');
  if (violations.length) throw new Anthropic.BadRequestError(400, undefined, violations.at(-1), new Headers());
  seen.push(JSON.parse(JSON.stringify(params)) as BetaMessageStreamParams);
  const reply = replies.shift();
  if (!reply) throw new Error('No scripted reply left');
  for (const b of reply.content as { type: string; text?: string; id?: string; name?: string }[]) {
    if (b.type === 'text') {
      on.onBlock('text', {});
      on.onText(b.text ?? '');
    } else if (b.type === 'tool_use') on.onBlock('tool', { id: b.id!, name: b.name! });
  }
  return {
    id: `msg_${seen.length}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: reply.content,
    stop_reason: reply.stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

class Browser {
  cookie = '';
  async req(method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; type: string }) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(raw ? { 'content-type': raw.type } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw.bytes } : {}),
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
  async say(conversation: string, text: string, context: Record<string, unknown> = {}, files?: string[]) {
    const r = await this.req('POST', `/api/chat/${conversation}/messages`, { text, context, ...(files ? { files } : {}) });
    const events = r.text
      .split('\n\n')
      .map((chunk) => /^data: (.*)$/m.exec(chunk)?.[1])
      .filter((x): x is string => Boolean(x))
      .map((d) => JSON.parse(d) as { type: string; [k: string]: any }); // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: r.status, json: r.json, events };
  }
}

async function signIn(email: string, team = 'demo/spain') {
  const b = new Browser();
  expect((await b.req('POST', '/api/auth/login', { email, password: PASSWORD })).status).toBe(200);
  expect((await b.req('POST', '/api/me/team', { team })).status).toBe(200);
  return b;
}

/** A minimal zip archive, stored with deflate, for a workbook in a test. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const WORKBOOK = zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="Weekly &amp; daily" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Campaign</t></si><si><t>Leads</t></si><si><r><t>Home </t></r><r><t>Fiber, Spain</t></r></si></sst>',
  'xl/worksheets/sheet1.xml':
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>120</v></c></row></sheetData></worksheet>',
});

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const PLAN = {
  title: 'Sales by campaign',
  summary: 'Sales of each campaign since the start of the period, for marketing.',
  sources: [
    { dataset: 'sales_by_campaign', status: 'existing', reads: 'The saved dataset on the replica connection.', counts: 'Orders per campaign.', sql: '' },
    {
      dataset: 'sales_by_day',
      status: 'new',
      reads: 'The orders table of sales_es.',
      counts: 'Orders per day.',
      sql: 'SELECT day, count() AS sales FROM orders WHERE day >= {from:Date} GROUP BY day ORDER BY day',
    },
  ],
  measures: [{ name: 'Sales', definition: 'Number of orders.' }],
  filters: [{ label: 'Period', kind: 'date_range', default: 'Last 30 days' }],
  blocks: [
    { name: 'Summary', shows: 'Total sales.' },
    { name: 'By day', shows: 'Sales per day.' },
  ],
  not_found: ['Spend per campaign: the data has no costs.'],
  assumptions: ['A sale is any row of orders.'],
  questions: [],
};

let ana: Browser;
let conv = '';
let fileId = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, {
    host: '127.0.0.1',
    locale: 'en-US',
    ai: { model: () => fakeModel(), checkKey: async () => ({ ok: true }) },
  }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, who).saveDataset(DATASET);
  await new Dashboards(world.services, who).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
  ana = await signIn('ana@demo.com');
  expect((await ana.req('PUT', '/api/admin/orgs/demo/ai', { api_key: KEY })).status).toBe(200);
});

afterAll(async () => {
  await world?.db.close();
});

afterEach(() => {
  expect(violations).toEqual([]);
  expect(replies).toEqual([]);
});

describe('files for the assistant', () => {
  it('takes images and PDFs as they are, by their bytes, not their name', () => {
    expect(readUpload('chart.pdf', PNG)).toMatchObject({ kind: 'image', media_type: 'image/png', size: PNG.length });
    const pdf = readUpload('C:\\fakepath\\report.pdf', new TextEncoder().encode('%PDF-1.7 tiny'));
    expect(pdf).toMatchObject({ kind: 'pdf', media_type: 'application/pdf', name: 'report.pdf' });
    expect(Buffer.from(pdf.data, 'base64').toString()).toBe('%PDF-1.7 tiny');
  });

  it('reads an Excel workbook and a CSV file as text', () => {
    const book = readUpload('leads.xlsx', WORKBOOK);
    expect(book.kind).toBe('text');
    expect(book.data).toContain('Sheet "Weekly & daily":');
    expect(book.data).toContain('Campaign,,Leads');
    expect(book.data).toContain('"Home Fiber, Spain",,120');
    const csv = readUpload('leads.csv', new TextEncoder().encode('\uFEFFcampaign;leads\nA;3'));
    expect(csv).toMatchObject({ kind: 'text' });
    expect(csv.data).toContain('campaign;leads');
  });

  it('refuses what it cannot read, and files too large', () => {
    expect(() => readUpload('notes.docx', zip({ 'word/document.xml': '<w/>' }))).toThrow(/Attach an image/);
    expect(() => readUpload('x.bin', Uint8Array.from([1, 2, 3]))).toThrow(/Attach an image/);
    expect(() => readUpload('x.csv', new Uint8Array())).toThrow(/empty/);
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(PNG);
    expect(() => readUpload('big.png', big)).toThrow(/at most 5 MB/);
    expect(() => readUpload('broken.xlsx', Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toThrow(/could not be read/);
  });
});

describe('the look and the assumptions of a dashboard', () => {
  it('are part of the document, checked like the rest', () => {
    const ctx = { datasets: new Map(), components: new Map() } as unknown as Parameters<typeof validateDashboard>[1];
    const bad = validateDashboard({ title: 'X', html: '', look: { accent: 'neon' } }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toMatch(/look\.accent/);
  });

  it('change by touching: a look without its defaults, and assumptions only removed', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const boards = new Dashboards(world.services, who);
    const base = await boards.save({ name: 'looks', doc: { ...sampleDashboard(), assumptions: ['One.', 'Two.'] }, source: 'mcp' });
    const a = await boards.touch('looks', { op: 'look', look: { format: 'report', accent: 'teal', density: 'comfortable' } }, base.version, 'copy');
    expect((await boards.get('looks', 'draft')).doc.look).toEqual({ format: 'report', accent: 'teal' });
    const b = await boards.touch('looks', { op: 'assumptions', keep: ['Two.', 'Made up.'] }, a.version, 'copy');
    expect((await boards.get('looks', 'draft')).doc.assumptions).toEqual(['Two.']);
    const c = await boards.touch('looks', { op: 'look', look: { format: 'panel', accent: 'blue' } }, b.version, 'copy');
    const last = await boards.touch('looks', { op: 'assumptions', keep: [] }, c.version, 'copy');
    const doc = (await boards.get('looks', 'draft')).doc;
    expect(doc.look).toBeUndefined();
    expect(doc.assumptions).toBeUndefined();
    expect(last.version).toBe(c.version + 1);
  });

  it('can be set from the web, and only on the latest draft', async () => {
    const d = await ana.req('GET', '/api/dashboards/looks?version=draft');
    const ok = await ana.req('POST', '/api/dashboards/looks/edit', { edit: { op: 'look', look: { density: 'compact' } }, base_version: d.json.version.number });
    expect(ok.status).toBe(200);
    expect((await ana.req('GET', '/api/dashboards/looks?version=draft')).json.doc.look).toEqual({ density: 'compact' });
    const stale = await ana.req('POST', '/api/dashboards/looks/edit', { edit: { op: 'look', look: { density: 'comfortable' } }, base_version: d.json.version.number });
    expect(stale.status).toBe(400);
    const odd = await ana.req('POST', '/api/dashboards/looks/edit', { edit: { op: 'look', look: { accent: 'neon' } }, base_version: ok.json.version });
    expect(odd.status).toBe(400);
  });
});

describe('the creation wizard', () => {
  it('offers the team connections and the layouts to start from', async () => {
    const o = await ana.req('GET', '/api/create/options');
    expect(o.status).toBe(200);
    expect(o.json).toMatchObject({ connections: [{ name: 'replica', databases: ['sales_es'] }], datasets: 1, certified: 0, can_save_datasets: true });
    expect(o.json.starters).toEqual(['overview', 'funnel', 'ranking', 'review']);
  });

  it('explores the data, read-only, and ends with proposals', async () => {
    conv = (await ana.req('POST', '/api/chat', { mode: 'create' })).json.id as string;
    const calls = seen.length;
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_p1', name: 'save_dataset', input: { name: 'x', sql: 'SELECT 1' } }], stop_reason: 'tool_use' },
      {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_p2',
            name: 'submit_proposals',
            input: {
              proposals: [
                { title: 'Sales by campaign', pitch: 'Which campaigns sell.', uses: ['sales_by_campaign'] },
                { title: 'Daily sales', pitch: 'The trend.', uses: ['orders'] },
              ],
            },
          },
        ],
        stop_reason: 'tool_use',
      },
    );
    const r = await ana.say(conv, 'Suggest dashboards.', { language: 'en', wizard: { phase: 'propose', start: 'explore' } });
    expect(r.events.filter((e) => e.type === 'error')).toEqual([]);
    expect(seen.length - calls).toBe(2);
    const first = seen[calls]!;
    expect(first.system).toEqual([{ type: 'text', text: CREATE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }]);
    const names = first.tools!.map((t) => ('name' in t ? t.name : ''));
    for (const n of ['submit_plan', 'submit_proposals', 'save_dashboard', 'run_query']) expect(names).toContain(n);
    const context = JSON.stringify(first.messages.at(-1));
    expect(context).toContain('Creation wizard, step: propose');
    // Where the team works: its own today, whatever the database's clock says.
    expect(context).toContain(`The team works in the time zone Europe/Madrid: today is ${todayIn('Europe/Madrid')} there`);
    expect(context).toContain('Its money is USD unless a page or a row says another currency');
    // The only connection is chosen without asking.
    expect(context).toContain('use only the connection \\"replica\\"');
    // Writing is refused in this step.
    expect(JSON.stringify(seen[calls + 1]!.messages.at(-1))).toContain('save_dataset is not available in the propose step');
    expect(r.events.find((e) => e.type === 'proposals')?.proposals).toHaveLength(2);
    expect(r.events.some((e) => e.type === 'tool' && e.name === 'save_dataset')).toBe(true);
  });

  it('plans with an attached report: the file reaches the model, the plan comes back checked', async () => {
    const up = await ana.req('POST', `/api/chat/${conv}/files?name=leads.xlsx`, undefined, { bytes: WORKBOOK, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    expect(up.status).toBe(200);
    expect(up.json).toMatchObject({ name: 'leads.xlsx', kind: 'text' });
    fileId = up.json.id;

    const calls = seen.length;
    replies.push(
      // A dataset that does not exist is sent back to fix.
      { content: [{ type: 'tool_use', id: 'toolu_q1', name: 'submit_plan', input: { ...PLAN, sources: [{ ...PLAN.sources[0], dataset: 'nope' }] } }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 'toolu_q2', name: 'submit_plan', input: PLAN }], stop_reason: 'tool_use' },
    );
    const r = await ana.say(
      conv,
      'Rebuild this report with our data.',
      { language: 'en', wizard: { phase: 'plan', start: 'report', template: { dashboard: 'sales' }, connection: 'nope' } },
      [fileId],
    );
    expect(r.events.filter((e) => e.type === 'error')).toEqual([]);
    expect(seen.length - calls).toBe(2);
    const sent = JSON.stringify(seen[calls]!.messages);
    expect(sent).toContain('Sheet \\"Weekly & daily\\"');
    expect(sent).toContain('"type":"document"');
    expect(sent).toContain('Creation wizard, step: plan (the person started by: report)');
    expect(sent).toContain('Template: the team\'s dashboard \\"sales\\"');
    expect(sent).toContain('rebuild what it shows');
    expect(JSON.stringify(seen[calls + 1]!.messages.at(-1))).toContain('there is no saved dataset \\"nope\\"');
    const plan = r.events.find((e) => e.type === 'plan')?.plan;
    // A saved dataset shows its own query and certification, from the catalog.
    expect(plan.sources[0]).toMatchObject({ dataset: 'sales_by_campaign', certified: false, sql: DATASET.sql });
    expect(plan.sources[1]).toMatchObject({ dataset: 'sales_by_day', status: 'new', certified: false });

    // The conversation is named after the plan; the file is listed, not its content.
    const list = (await ana.req('GET', '/api/chat')).json.conversations.find((c: { id: string }) => c.id === conv);
    expect(list).toMatchObject({ title: 'Sales by campaign', mode: 'create' });
    const t = await ana.req('GET', `/api/chat/${conv}`);
    expect(t.json.items.map((i: { kind: string }) => i.kind)).toEqual(['user', 'tool', 'proposals', 'file', 'user', 'plan']);
    expect(t.json.items[3]).toMatchObject({ kind: 'file', name: 'leads.xlsx', file_kind: 'text' });
    expect(t.text).not.toContain('Weekly & daily');
  });

  it('builds the approved plan with the chosen look, and keeps the assumptions next to the draft', async () => {
    const calls = seen.length;
    const doc = {
      ...sampleDashboard(),
      title: 'Sales by campaign',
      look: { format: 'report', accent: 'violet' },
      assumptions: ['A sale is any row of orders.'],
    };
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_b0', name: 'submit_plan', input: PLAN }], stop_reason: 'tool_use' },
      {
        content: [
          { type: 'tool_use', id: 'toolu_b1', name: 'save_dataset', input: { name: 'sales_by_day', sql: PLAN.sources[1]!.sql, parameters: DATASET.parameters } },
          { type: 'tool_use', id: 'toolu_b2', name: 'save_dashboard', input: { name: 'sales-by-campaign', doc } },
        ],
        stop_reason: 'tool_use',
      },
      { content: [{ type: 'text', text: 'Built it.' }], stop_reason: 'end_turn' },
    );
    const r = await ana.say(conv, 'Create the draft.', { language: 'en', wizard: { phase: 'build', start: 'report', look: { format: 'report', accent: 'violet', density: 'loose' } } });
    expect(r.events.filter((e) => e.type === 'error')).toEqual([]);
    expect(seen.length - calls).toBe(3);
    const context = JSON.stringify(seen[calls]!.messages);
    expect(context).toContain('Creation wizard, step: build');
    expect(context).toContain('\\"look\\": {\\"format\\":\\"report\\",\\"accent\\":\\"violet\\"}');
    expect(JSON.stringify(seen[calls + 1]!.messages.at(-1))).toContain('The plan was approved: build the dashboard now.');
    const change = r.events.find((e) => e.type === 'change');
    expect(change).toMatchObject({ dashboard: 'sales-by-campaign', from: 0, to: 1 });
    const draft = await ana.req('GET', '/api/dashboards/sales-by-campaign?version=draft');
    expect(draft.json.doc.look).toEqual({ format: 'report', accent: 'violet' });
    expect(draft.json.doc.assumptions).toEqual(['A sale is any row of orders.']);
    // The file stays in the conversation for the next requests, as the model read it.
    expect(JSON.stringify(seen[calls]!.messages)).toContain('Weekly & daily');
  });

  it('goes on next to the draft as a normal conversation', async () => {
    const calls = seen.length;
    replies.push({ content: [{ type: 'text', text: 'It shows sales.' }], stop_reason: 'end_turn' });
    const r = await ana.say(conv, 'What does it show?', { language: 'en', dashboard: 'sales-by-campaign', version: 'draft' });
    expect(r.events.filter((e) => e.type === 'error')).toEqual([]);
    const context = JSON.stringify(seen[calls]!.messages.at(-1));
    expect(context).toContain('looking at the dashboard \\"sales-by-campaign\\"');
    expect(context).not.toContain('Creation wizard');
    // Same instructions and tools as every step before: the cache and the earlier reasoning stay valid.
    expect(seen[calls]!.system).toEqual(seen[calls - 1]!.system);
    expect(seen[calls]!.tools).toEqual(seen[calls - 1]!.tools);
  });

  it('ignores wizard choices in other conversations and checks files', async () => {
    const other = (await ana.req('POST', '/api/chat', {})).json.id as string;
    const calls = seen.length;
    replies.push({ content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn' });
    await ana.say(other, 'Hello', { wizard: { phase: 'plan' } });
    expect(JSON.stringify(seen[calls]!.messages)).not.toContain('Creation wizard');
    expect(seen[calls]!.tools!.map((t) => ('name' in t ? t.name : ''))).not.toContain('submit_plan');

    // A file of another conversation cannot be attached.
    const bad = await ana.say(other, 'Read it', {}, [fileId]);
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('file.unknown');
    const unsupported = await ana.req('POST', `/api/chat/${other}/files?name=a.exe`, undefined, { bytes: Uint8Array.from([0x4d, 0x5a, 0, 0]), type: 'application/octet-stream' });
    expect(unsupported).toMatchObject({ status: 400, json: { code: 'file.unsupported' } });
    const huge = await ana.req('POST', `/api/chat/${other}/files?name=a.pdf`, undefined, { bytes: new Uint8Array(11 * 1024 * 1024), type: 'application/pdf' });
    expect(huge.status).toBe(413);
    // Someone else's conversation looks missing.
    const luis = await signIn('luis@demo.com');
    expect((await luis.req('POST', `/api/chat/${conv}/files?name=a.png`, undefined, { bytes: PNG, type: 'image/png' })).status).toBe(404);
  });

  it('plans only with saved datasets for a viewer', async () => {
    const luis = await signIn('luis@demo.com');
    const c = (await luis.req('POST', '/api/chat', { mode: 'create' })).json.id as string;
    const calls = seen.length;
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_v1', name: 'submit_plan', input: PLAN }], stop_reason: 'tool_use' },
      { content: [{ type: 'tool_use', id: 'toolu_v2', name: 'submit_plan', input: { ...PLAN, sources: [PLAN.sources[0]] } }], stop_reason: 'tool_use' },
    );
    const r = await luis.say(c, 'Sales by campaign', { wizard: { phase: 'plan', start: 'describe' } });
    expect(JSON.stringify(seen[calls]!.messages)).toContain('cannot save datasets (viewer role)');
    expect(JSON.stringify(seen[calls + 1]!.messages.at(-1))).toContain('this person cannot save datasets');
    expect(r.events.find((e) => e.type === 'plan')?.plan.sources).toHaveLength(1);
  });
});
