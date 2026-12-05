import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { openToolBox } from '../src/ai/agent.js';
import { Dashboards } from '../src/dashboards/service.js';
import type { PageRenderer, ShotPage } from '../src/render.js';
import { bundleOf, customTagsIn, TeamComponents } from '../src/team-components.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** A team's own components: proposed by the assistant, used by drafts, reviewed by a lead before a page with one is published. */

const ORIGIN = 'http://localhost';
const TAG = 'pt-x-goal-ring';

const proposal = (over: Record<string, unknown> = {}) => ({
  tag: TAG,
  title: 'Goal ring',
  description: 'A figure as a ring that fills toward a goal.',
  attributes: {
    data: { type: 'data', description: 'Data source.', required: true },
    value: { type: 'column', of: 'data', description: 'Column with the value.', required: true },
    goal: { type: 'number', description: 'The goal.', required: true, min: 0 },
  },
  example: `<${TAG} data="sales" value="sales" goal="100"></${TAG}>`,
  sample: { sales: { columns: [{ name: 'campaign', type: 'String' }, { name: 'sales', type: 'UInt64' }], rows: [['Spring', 42], ['Summer', 17]] } },
  code: `platform.defineComponent('${TAG}', { render(ctx) { ctx.el.textContent = String(ctx.number('goal', 0)); } });`,
  ...over,
});

let world: World;
let app: Hono;
let ana: Principal;
let luis: Principal;
const drawn: ShotPage[] = [];
const renderer: PageRenderer = {
  available: async () => true,
  pdf: async () => Buffer.from('%PDF'),
  screenshot: async (page) => {
    drawn.push(page);
    return { images: [Buffer.from('ffd8ffd9', 'hex')], width: 640, height: 120, shown: 120, tiles: [{ from: 0, to: 120 }], scale: 1, problems: { errors: [], overflow: [], empty: [] } };
  },
  close: async () => undefined,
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
    return { status: res.status, json, text, headers: res.headers };
  }
}

async function signIn(email: string) {
  const b = new Browser();
  await b.req('POST', '/api/auth/login', { email, password: PASSWORD });
  await b.req('POST', '/api/me/team', { team: 'demo/spain' });
  return b;
}

const sha = (text: string) => createHash('sha256').update(text).digest('base64');

beforeAll(async () => {
  world = await buildWorld();
  app = createApp({ ...world.services, renderer }, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  luis = (await authenticate(world.db, world.tokens.luisSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
});

afterAll(async () => {
  await world?.db.close();
});

describe('proposing a component', () => {
  const own = () => new TeamComponents(world.db, ana.teamId);

  it('checks it as a plugin’s, and compiles its code without running it', async () => {
    await expect(own().propose(luis, proposal())).rejects.toThrow(/Viewers cannot propose/);
    await expect(own().propose(ana, proposal({ tag: 'pt-goal-ring' }))).rejects.toThrow(/pt-x-/);
    await expect(own().propose(ana, proposal({ attributes: { value: { type: 'column', of: 'data', description: 'x' } } }))).rejects.toThrow(/"of" must name a "data" attribute/);
    await expect(own().propose(ana, proposal({ attributes: { style: { type: 'string', description: 'x' } } }))).rejects.toThrow(/"style" is reserved/);
    await expect(own().propose(ana, proposal({ example: '<pt-kpi></pt-kpi>' }))).rejects.toThrow(/must use <pt-x-goal-ring>/);
    await expect(own().propose(ana, proposal({ code: 'console.log(1)' }))).rejects.toThrow(/must define the component/);
    await expect(own().propose(ana, proposal({ code: `platform.defineComponent('${TAG}', { render(ctx) { ctx.el.textContent = ; } });` }))).rejects.toThrow(/does not compile/);
    // Compiled, never run: code that would fail at once is only compiled.
    const saved = await own().propose(ana, proposal({ example: `<${TAG} data="elsewhere" value="sales" goal="1"></${TAG}>` }));
    expect(saved).toMatchObject({ tag: TAG, version: 1, status: 'pending', warnings: ['The example reads "elsewhere", which the sample data does not have.'] });
    // Proposed again: a new version, and the one waiting gives way.
    expect((await own().propose(ana, proposal())).version).toBe(2);
    const detail = await own().detail(TAG);
    expect(detail.versions.map((v) => [v.version, v.status])).toEqual([[2, 'pending']]);
    expect(detail.versions[0]!.frame).toEqual({ src: `/api/components/own/${TAG}/2.js`, sha256: bundleOf([{ tag: TAG, version: 2, code: proposal().code }])!.sha256 });
  });

  it('lets drafts use it at once, checked against its manifest', async () => {
    const boards = new Dashboards(world.services, ana);
    const draft = await boards.get('sales', 'draft');
    const html = `${draft.doc.html}\n<section data-block="Goal"><${TAG} data="sales" value="sales" goal="100"></${TAG}></section>`;
    const saved = await boards.save({ name: 'sales', doc: { ...draft.doc, html }, source: 'mcp', baseVersion: draft.version.number });
    expect(saved.version).toBe(2);
    const wrong = boards.validate({ ...draft.doc, html: `<section data-block="G"><${TAG} data="sales" value="sales" goal="100" colour="red"></${TAG}></section>` });
    expect((await wrong).errors.join(' ')).toMatch(/has no attribute "colour"/);
    expect(customTagsIn(html)).toEqual([TAG]);
    // The draft's frame gets the newest version; a published page would get none (nothing approved).
    expect(await boards.ownComponents('draft', '/api/components/own/{mode}.js')).toMatchObject({ src: '/api/components/own/draft.js' });
    expect(await boards.ownComponents('published', '/api/components/own/{mode}.js')).toBeNull();
  });
});

describe('reviewing and publishing', () => {
  it('is not published while the component waits for a lead, and is once approved', async () => {
    const b = await signIn('ana@demo.com');
    const refused = await b.req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 2 });
    expect(refused).toMatchObject({ status: 400, json: { code: 'dashboard.components_pending' } });
    expect(refused.json.error).toContain(`<${TAG}> waits for a team lead to approve it`);

    // Leads review it in the team's settings: the list says what waits.
    const list = await b.req('GET', '/api/admin/teams/demo/spain/components');
    expect(list.json.components).toEqual([expect.objectContaining({ tag: TAG, approved: null, pending: expect.objectContaining({ version: 2 }) })]);
    expect((await b.req('POST', `/api/admin/teams/demo/spain/components/${TAG}/1/review`, { decision: 'approve' })).json.code).toBe('component.not_pending');
    const approved = await b.req('POST', `/api/admin/teams/demo/spain/components/${TAG}/2/review`, { decision: 'approve', note: 'Clear and safe.' });
    expect(approved.json.versions[0]).toMatchObject({ version: 2, status: 'approved', reviewed_by: 'Ana', review_note: 'Clear and safe.' });
    expect((await b.req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 2 })).status).toBe(200);

    // A new version waits again: the page as drafted would show it, so a new publish waits too.
    await new TeamComponents(world.db, ana.teamId).propose(ana, proposal({ title: 'Goal ring 3' }));
    expect((await b.req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 2 })).json.error).toContain(`a new version of <${TAG}> waits`);
    const log = await b.req('GET', '/api/admin/teams/demo/spain/audit');
    expect(log.json.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['component.propose', 'component.review']));
  });

  it('is reviewed only by those who manage the team', async () => {
    const luisBrowser = await signIn('luis@demo.com');
    expect((await luisBrowser.req('GET', '/api/admin/teams/demo/spain/components')).status).toBe(404);
    expect((await luisBrowser.req('POST', `/api/admin/teams/demo/spain/components/${TAG}/3/review`, { decision: 'approve' })).status).toBe(404);
  });
});

describe('the frame’s script', () => {
  it('gives each page the versions it draws, by an address and the hash the frame allows', async () => {
    const b = await signIn('ana@demo.com');
    const draft = await b.req('GET', '/api/dashboards/sales?version=draft');
    const published = await b.req('GET', '/api/dashboards/sales');
    expect(draft.json.frame_components.src).toBe('/api/components/own/draft.js');
    expect(published.json.frame_components.src).toBe('/api/components/own/published.js');
    const draftCode = await b.req('GET', '/api/components/own/draft.js');
    const publishedCode = await b.req('GET', '/api/components/own/published.js');
    expect(draftCode.headers.get('content-type')).toContain('text/javascript');
    expect(sha(draftCode.text)).toBe(draft.json.frame_components.sha256);
    expect(sha(publishedCode.text)).toBe(published.json.frame_components.sha256);
    // The draft draws version 3, still waiting; the published page the approved version 2.
    expect(draftCode.text).toContain(`// ${TAG}, version 3`);
    expect(publishedCode.text).toContain(`// ${TAG}, version 2`);
    // One version alone, for its review; versions replaced or unknown are not served.
    expect((await b.req('GET', `/api/components/own/${TAG}/2.js`)).text).toContain(`// ${TAG}, version 2`);
    expect((await b.req('GET', `/api/components/own/${TAG}/1.js`)).status).toBe(404);
    expect((await new Browser().req('GET', '/api/components/own/draft.js')).status).toBe(401);
  });

  it('is named in the frame’s policy by its hash, only from the platform’s own addresses', async () => {
    const b = await signIn('ana@demo.com');
    const { sha256 } = (await b.req('GET', '/api/dashboards/sales')).json.frame_components;
    const safe = sha256.replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
    const frame = await b.req('GET', `/frame?plugins=core&components=${encodeURIComponent('/api/components/own/published.js')}&csha=${safe}`);
    expect(frame.headers.get('content-security-policy')).toContain(`'sha256-${sha256}'`);
    expect(frame.text).toContain('/api/components/own/published.js');
    const elsewhere = await b.req('GET', `/frame?plugins=core&components=${encodeURIComponent('https://evil.example/x.js')}&csha=${safe}`);
    expect(elsewhere.headers.get('content-security-policy')).not.toContain(sha256);
  });

  it('reaches a share link with the approved versions only', async () => {
    const b = await signIn('ana@demo.com');
    const link = await b.req('POST', '/api/dashboards/sales/links', { expires_days: 30 });
    const token = String(link.json.url).split('/').pop();
    const shared = await new Browser().req('GET', `/api/shared/${token}`);
    expect(shared.json.frame_components.src).toBe(`/api/shared/${token}/components.js`);
    const code = await new Browser().req('GET', `/api/shared/${token}/components.js`);
    expect(sha(code.text)).toBe(shared.json.frame_components.sha256);
    expect(code.text).toContain(`// ${TAG}, version 2`);
    expect(code.text).not.toContain('version 3');
  });
});

describe('the assistant’s tools', () => {
  it('lists the team’s components with their review, and proposes one with a picture of it', async () => {
    drawn.length = 0;
    const box = await openToolBox({ ...world.services, renderer }, ana);
    try {
      const listed = JSON.parse((await box.call('list_components', {})).text);
      expect(listed.components.find((c: { tag: string }) => c.tag === TAG)).toMatchObject({ plugin: 'team' });
      expect(listed.team_components).toEqual([{ tag: TAG, approved_version: 2, waiting_for_review: 3 }]);
      expect((await box.call('get_component_guide', {})).text).toContain('platform.defineComponent');
      const out = await box.call('propose_component', proposal({ tag: 'pt-x-other', example: '<pt-x-other data="sales" value="sales" goal="5"></pt-x-other>', code: "platform.defineComponent('pt-x-other', { render(ctx) {} });" }));
      expect(out.isError).toBe(false);
      expect(JSON.parse(out.text)).toMatchObject({ tag: 'pt-x-other', version: 1, status: 'pending', drawn: { problems: 'None found.' } });
      expect(out.images).toHaveLength(1);
      // Drawn alone, with its sample data and its own code.
      expect(drawn[0]).toMatchObject({ block: 'Preview', html: '<section data-block="Preview"><pt-x-other data="sales" value="sales" goal="5"></pt-x-other></section>' });
      expect(drawn[0]!.components).toContain("platform.defineComponent('pt-x-other'");
      expect(Object.keys(drawn[0]!.data)).toEqual(['sales']);
    } finally {
      await box.close();
    }
  });
});

describe('deleting a component', () => {
  it('is refused while a dashboard uses it, and done once none does', async () => {
    const b = await signIn('ana@demo.com');
    expect((await b.req('DELETE', `/api/admin/teams/demo/spain/components/${TAG}`)).json).toMatchObject({ code: 'component.in_use', params: { p2: 'sales' } });
    expect((await b.req('DELETE', '/api/admin/teams/demo/spain/components/pt-x-other')).status).toBe(200);
    expect((await b.req('GET', '/api/admin/teams/demo/spain/components')).json.components.map((c: { tag: string }) => c.tag)).toEqual([TAG]);
  });
});
