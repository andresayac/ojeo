import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { BetaMessage, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { addOrganizationAdmin } from '../src/access.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { openToolBox, type ModelCall } from '../src/ai/agent.js';
import { toChatRequest } from '../src/ai/openai-compatible.js';
import type { PageRenderer, Shot, ShotPage } from '../src/render.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** The assistant looks at a dashboard: pictures drawn on the server, what they show, and how they are kept. */

const ORIGIN = 'http://localhost';
/** A tiny JPEG stands for each picture: the browser itself is tested in render.test.ts. */
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

let world: World;
let ana: Principal;
let luis: Principal;
const drawn: ShotPage[] = [];
let available = true;
let problems: Shot['problems'] = { errors: [], overflow: [], empty: [] };

const renderer: PageRenderer = {
  available: async () => available,
  pdf: async () => Buffer.from('%PDF'),
  screenshot: async (page) => {
    drawn.push(page);
    const height = page.block ? 300 : 2000;
    const tiles = page.block ? [{ from: 0, to: 300 }] : [{ from: 0, to: 880 }, { from: 880, to: 1760 }, { from: 1760, to: 2000 }];
    return { images: tiles.map(() => JPEG), width: page.block ? 640 : 1280, height, shown: height, tiles, scale: 1, problems };
  },
  close: async () => undefined,
};

const HTML = `<section data-block="Summary"><h2 class="title">Sales</h2></section>
<section data-block="Trend" data-tab="detail"><p>Later</p></section>`;

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  luis = (await authenticate(world.db, world.tokens.luisSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  const tabs = { ...sampleDashboard(), title: 'Tabs', tabs: [{ id: 'main', label: 'Main' }, { id: 'detail', label: 'Detail' }], html: HTML.replace('data-block="Summary"', 'data-block="Summary" data-tab="main"') };
  await new Dashboards(world.services, ana).save({ name: 'tabs', doc: tabs, source: 'mcp' });
});

afterAll(async () => {
  await world?.db.close();
});

/** Calls view_dashboard as a person, through the same in-process tools the assistant uses. */
async function look(who: Principal, input: Record<string, unknown>, services = { ...world.services, renderer }) {
  const box = await openToolBox(services, who);
  try {
    return { names: box.tools.map((t) => t.name), out: await box.call('view_dashboard', input) };
  } finally {
    await box.close();
  }
}

describe('view_dashboard', () => {
  it('is there only where the server has a browser to draw with', async () => {
    expect((await look(ana, { name: 'sales' })).names).toContain('view_dashboard');
    const box = await openToolBox(world.services, ana);
    expect(box.tools.map((t) => t.name)).not.toContain('view_dashboard');
    await box.close();
  });

  it("pictures the draft for an editor, drawn with its data at the filters' defaults, the look and the design system", async () => {
    drawn.length = 0;
    const { out } = await look(ana, { name: 'sales' });
    expect(out.isError).toBe(false);
    expect(out.images).toEqual([JPEG, JPEG, JPEG].map((b) => ({ data: b.toString('base64'), mediaType: 'image/jpeg' })));
    const summary = JSON.parse(out.text);
    expect(summary).toMatchObject({
      dashboard: 'sales',
      version: { kind: 'draft', number: 1 },
      theme: 'light',
      device: 'desktop, 1280 px wide',
      size_px: { width: 1280, height: 2000 },
      pictures: ['Picture 1: from 0 to 880 px from the top.', 'Picture 2: from 880 to 1760 px from the top.', 'Picture 3: from 1760 to 2000 px from the top.'],
      problems: 'None found.',
    });
    const page = drawn[0]!;
    expect(page).toMatchObject({ theme: 'light', device: 'desktop', locale: 'en-US', design: null, tab: undefined });
    expect(page.html).toBe(sampleDashboard().html);
    expect(Object.keys(page.data)).toEqual(['sales']);
    expect(page.filters['period']).toMatchObject({ preset: 'last_30_days' });
  });

  it('pictures a block on its own tab, a phone, the dark theme, and says what is wrong', async () => {
    drawn.length = 0;
    problems = { errors: [{ block: 'Trend', message: 'Unknown component pt-x' }], overflow: ['Trend'], empty: [] };
    const { out } = await look(ana, { name: 'tabs', block: 'Trend', device: 'phone', theme: 'dark' });
    problems = { errors: [], overflow: [], empty: [] };
    expect(drawn[0]).toMatchObject({ block: 'Trend', tab: 'detail', device: 'phone', theme: 'dark' });
    expect(JSON.parse(out.text)).toMatchObject({
      tab: 'Detail',
      block: 'Trend',
      device: 'phone, 390 px wide',
      problems: { components_that_failed: [{ block: 'Trend', message: 'Unknown component pt-x' }], wider_than_their_block: ['Trend'] },
    });
    // Without a block: the first tab.
    await look(ana, { name: 'tabs' });
    expect(drawn[1]!.tab).toBe('main');
  });

  it('says what is wrong with the request instead of drawing', async () => {
    const block = await look(ana, { name: 'tabs', block: 'Nope' });
    expect(block.out).toMatchObject({ isError: true, text: '"tabs" has no block "Nope". Its blocks: Summary, Trend.' });
    expect((await look(ana, { name: 'tabs', tab: 'nope' })).out.text).toBe('"tabs" has no tab "nope". Its tabs: main, detail.');
    expect((await look(ana, { name: 'tabs', block: 'Trend', tab: 'main' })).out.text).toBe('Block "Trend" is on tab "detail", not "main".');
    available = false;
    const none = await look(ana, { name: 'sales' });
    available = true;
    expect(none.out).toMatchObject({ isError: true, text: expect.stringMatching(/no browser to draw dashboards/) });
    expect(none.out.images).toBeUndefined();
  });

  it('shows a viewer the published version only', async () => {
    // Not published yet: nothing a viewer can see.
    expect((await look(luis, { name: 'sales' })).out.isError).toBe(true);
    await new Dashboards(world.services, ana).publish('sales', 'team', 1);
    drawn.length = 0;
    const { out } = await look(luis, { name: 'sales' });
    expect(JSON.parse(out.text).version).toEqual({ kind: 'published', number: 1 });
    expect((await look(luis, { name: 'sales', version: 'draft' })).out.isError).toBe(true);
  });

  it('reaches a model of another provider as images after the tool message', () => {
    const request = toChatRequest({
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'user', content: 'How does it look?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'view_dashboard', input: { name: 'sales' } }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                { type: 'text', text: '{"problems":"None found."}' },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAA' } },
              ],
            },
          ],
        },
      ],
    } as BetaMessageStreamParams);
    expect(request.messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 't1', content: '{"problems":"None found."}' },
      { role: 'user', content: [{ type: 'text', text: 'The pictures the tool above returned:' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }] },
    ]);
  });
});

describe('the assistant looking at the dashboard', () => {
  type Reply = { content: unknown[]; stop_reason: BetaMessage['stop_reason'] };
  const replies: Reply[] = [];
  const seen: BetaMessageStreamParams[] = [];
  const model: ModelCall = async (params, on) => {
    seen.push(JSON.parse(JSON.stringify(params)) as BetaMessageStreamParams);
    const reply = replies.shift()!;
    for (const b of reply.content as { type: string; id?: string; name?: string; text?: string }[]) {
      if (b.type === 'tool_use') on.onBlock('tool', { id: b.id!, name: b.name! });
      else if (b.type === 'text') on.onText(b.text ?? '');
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
  let app: Hono;
  const req = async (method: string, path: string, body?: unknown, cookie = '') => {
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
    return { res, cookie: set ? set.split(';')[0]! : cookie };
  };
  const signIn = async (email: string) => {
    const login = await req('POST', '/api/auth/login', { email, password: PASSWORD });
    await req('POST', '/api/me/team', { team: 'demo/spain' }, login.cookie);
    return login.cookie;
  };

  beforeAll(() => {
    app = createApp({ ...world.services, renderer }, { host: '127.0.0.1', locale: 'en-US', ai: { model: () => model, checkKey: async () => ({ ok: true }) } }).app as unknown as Hono;
  });

  it('keeps the pictures with the conversation, sends them to the model, and shows them to the person only', async () => {
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
    const cookie = await signIn('ana@demo.com');
    expect((await req('PUT', '/api/admin/orgs/demo/ai', { api_key: 'sk-ant-test-0123456789abcdef' }, cookie)).res.status).toBe(200);
    const conversation = ((await (await req('POST', '/api/chat', { dashboard: 'sales' }, cookie)).res.json()) as { id: string }).id;
    replies.push(
      { content: [{ type: 'tool_use', id: 'toolu_v', name: 'view_dashboard', input: { name: 'sales', block: 'Summary' } }], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'It looks fine.' }], stop_reason: 'end_turn' },
    );
    const turn = await req('POST', `/api/chat/${conversation}/messages`, { text: 'How does the summary look?', context: { dashboard: 'sales', version: 'draft' } }, cookie);
    const events = (await turn.res.text())
      .split('\n\n')
      .map((chunk) => /^data: (.*)$/m.exec(chunk)?.[1])
      .filter((x): x is string => Boolean(x))
      .map((d) => JSON.parse(d) as { type: string; images?: string[] });
    const done = events.find((e) => e.type === 'tool_done')!;
    expect(done.images).toHaveLength(1);
    const file = done.images![0]!;

    // The model got the picture itself, inside the tool's result.
    const result = (seen[1]!.messages.at(-1)!.content as { type: string; content?: { type: string; source?: { data: string } }[] }[])[0]!;
    expect(result.type).toBe('tool_result');
    expect(result.content!.map((b) => b.type)).toEqual(['text', 'image']);
    expect(result.content![1]!.source!.data).toBe(JPEG.toString('base64'));
    // Stored once, as a file the result refers to.
    const stored = await world.db.query<{ content: string }>("SELECT content FROM conversation_messages WHERE conversation_id = $1 AND content LIKE '%tool_result%'", [conversation]);
    expect(stored[0]!.content).toContain(`{"type":"platform_file","id":"${file}"}`);
    expect(stored[0]!.content).not.toContain(JPEG.toString('base64'));

    // The next turn sends it again, from the stored file.
    replies.push({ content: [{ type: 'text', text: 'Still fine.' }], stop_reason: 'end_turn' });
    await (await req('POST', `/api/chat/${conversation}/messages`, { text: 'And now?', context: { dashboard: 'sales', version: 'draft' } }, cookie)).res.text();
    expect(JSON.stringify(seen.at(-1)!.messages)).toContain(JPEG.toString('base64'));
    expect(JSON.stringify(seen.at(-1)!.messages)).not.toContain('platform_file');

    // The transcript names the pictures, and the person who owns the conversation can open them.
    const transcript = (await (await req('GET', `/api/chat/${conversation}`, undefined, cookie)).res.json()) as { items: { kind: string; name?: string; images?: string[] }[] };
    expect(transcript.items.find((i) => i.kind === 'tool')).toMatchObject({ name: 'view_dashboard', images: [file] });
    const picture = await req('GET', `/api/chat/${conversation}/files/${file}`, undefined, cookie);
    expect(picture.res.status).toBe(200);
    expect(picture.res.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await picture.res.arrayBuffer())).toEqual(JPEG);
    const luisCookie = await signIn('luis@demo.com');
    expect((await req('GET', `/api/chat/${conversation}/files/${file}`, undefined, luisCookie)).res.status).toBe(404);
    expect((await req('GET', `/api/chat/${conversation}/files/not-a-file`, undefined, cookie)).res.status).toBe(404);
  });
});
