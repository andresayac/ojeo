import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { numberNodes } from '../src/dashboards/nodes.js';
import { applyTouchEdit, editableText } from '../src/dashboards/touch.js';
import { splitBlocks } from '../src/dashboards/validate.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** Editing by touching: typing over a text, moving, widening, copying and removing blocks, undo and redo. */

const PAGE = sampleDashboard().html;
const names = (html: string) => splitBlocks(html).map((b) => b.name);
/** The number the frame gives the title of the Summary block. */
const titleNode = (html: string) => Number(/<h2 data-pt-node="(\d+)" class="title">/.exec(numberNodes(html))![1]);

describe('editing the page source', () => {
  it('types over a fixed text and nothing else changes', () => {
    const node = titleNode(PAGE);
    const next = applyTouchEdit(PAGE, { op: 'text', node, text: '  Sales <this> month ' }, 'copy');
    expect(next).toBe(PAGE.replace('<h2 class="title">Sales</h2>', '<h2 class="title">Sales &lt;this&gt; month</h2>'));
  });

  it('leaves alone texts that come from data or hold other elements', () => {
    const numbered = numberNodes(PAGE);
    const subtitle = Number(/<p data-pt-node="(\d+)" class="subtitle"/.exec(numbered)![1]);
    const cell = Number(/<td data-pt-node="(\d+)">\{\{r\.campaign\}\}/.exec(numbered)![1]);
    const section = Number(/<section data-pt-node="(\d+)" data-block="Summary"/.exec(numbered)![1]);
    expect(editableText(PAGE, subtitle)).toBeNull();
    expect(editableText(PAGE, cell)).toBeNull();
    expect(editableText(PAGE, section)).toBeNull();
    expect(() => applyTouchEdit(PAGE, { op: 'text', node: subtitle, text: 'x' }, 'copy')).toThrow(/comes from the data/);
    const title = titleNode(PAGE);
    expect(() => applyTouchEdit(PAGE, { op: 'text', node: title, text: '   ' }, 'copy')).toThrow(/Write something/);
  });

  it('moves a block before or after another', () => {
    expect(names(applyTouchEdit(PAGE, { op: 'move', block: 'Detail', target: 'Summary', place: 'before' }, 'copy'))).toEqual(['Detail', 'Summary', 'By campaign']);
    expect(names(applyTouchEdit(PAGE, { op: 'move', block: 'Summary', target: 'Detail', place: 'after' }, 'copy'))).toEqual(['By campaign', 'Detail', 'Summary']);
    const moved = applyTouchEdit(PAGE, { op: 'move', block: 'Summary', target: 'By campaign', place: 'after' }, 'copy');
    expect(moved.replace(/\s+/g, '')).toContain(PAGE.slice(PAGE.indexOf('<section data-block="Summary"'), PAGE.indexOf('</section>') + 10).replace(/\s+/g, ''));
  });

  it('sets a width, keeping the rest of the tag', () => {
    const next = applyTouchEdit(PAGE, { op: 'width', block: 'Detail', width: 'full' }, 'copy');
    expect(next).toContain('<section data-block="Detail" data-width="full">');
    expect(applyTouchEdit(PAGE, { op: 'width', block: 'Summary', width: 'third' }, 'copy')).toContain('<section data-block="Summary" data-width="third">');
  });

  it('copies a block under a new name, and removes one', () => {
    const once = applyTouchEdit(PAGE, { op: 'duplicate', block: 'Detail' }, 'copia');
    const twice = applyTouchEdit(once, { op: 'duplicate', block: 'Detail' }, 'copia');
    expect(names(twice)).toEqual(['Summary', 'By campaign', 'Detail', 'Detail (copia 2)', 'Detail (copia)']);
    expect(names(applyTouchEdit(PAGE, { op: 'remove', block: 'By campaign' }, 'copy'))).toEqual(['Summary', 'Detail']);
    const single = '<section data-block="Only"><p>x</p></section>';
    expect(() => applyTouchEdit(single, { op: 'remove', block: 'Only' }, 'copy')).toThrow(/at least one block/);
    expect(() => applyTouchEdit(PAGE, { op: 'width', block: 'Nope', width: 'full' }, 'copy')).toThrow(/no block "Nope"/);
  });

  it("sets and takes out a component's attributes, keeping the rest of its tag", () => {
    const node = kpiNode(PAGE);
    const next = applyTouchEdit(PAGE, { op: 'attrs', node, attrs: { format: 'money', aggregate: null, note: 'Sales "net" & <taxes>' } }, 'copy');
    expect(next).toBe(
      PAGE.replace(
        '<pt-kpi label="Sales" data="sales" value="sales" aggregate="sum" format="num"></pt-kpi>',
        '<pt-kpi label="Sales" data="sales" value="sales" format="money" note="Sales &quot;net&quot; &amp; &lt;taxes>"></pt-kpi>',
      ),
    );
    // Only a component: the title is not one, and a number past the page is nothing.
    expect(() => applyTouchEdit(PAGE, { op: 'attrs', node: titleNode(PAGE), attrs: { class: 'x' } }, 'copy')).toThrow(/Only a component/);
    expect(() => applyTouchEdit(PAGE, { op: 'attrs', node: 99_999, attrs: { format: 'num' } }, 'copy')).toThrow(/Only a component/);
  });
});

/** The number the frame gives the key figure of the Summary block. */
function kpiNode(html: string) {
  return Number(/<pt-kpi data-pt-node="(\d+)"/.exec(numberNodes(html))![1]);
}

describe('editing in the web app', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let cookie = '';
  const req = async (method: string, path: string, body?: unknown, who = cookie) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(who ? { cookie: who } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.status, json, cookie: set ? set.split(';')[0]! : who };
  };
  const signIn = async (email: string) => {
    const login = await req('POST', '/api/auth/login', { email, password: PASSWORD }, '');
    await req('POST', '/api/me/team', { team: 'demo/spain' }, login.cookie);
    return login.cookie;
  };
  const draft = async () => (await req('GET', '/api/dashboards/sales?version=draft')).json;

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset(DATASET);
    await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    cookie = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('saves each touch as a new draft, on the version that was shown', async () => {
    const d = await draft();
    const node = Number(/<h2 data-pt-node="(\d+)" class="title">/.exec(d.frame_html)![1]);
    const text = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'text', node, text: 'Ventas' }, base_version: d.version.number });
    expect(text.json).toEqual({ version: d.version.number + 1 });
    expect((await draft()).doc.html).toContain('<h2 class="title">Ventas</h2>');
    // The same base again: a newer draft exists, so nothing is saved.
    const stale = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'remove', block: 'Detail' }, base_version: d.version.number });
    expect(stale.status).toBe(400);
    expect(stale.json.code).toBe('dashboard.stale');
    const copy = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'duplicate', block: 'Detail' }, base_version: d.version.number + 1, copy_label: 'copia' });
    expect(copy.status).toBe(200);
    expect((await draft()).doc.html).toContain('data-block="Detail (copia)"');
    const source = await world.db.query<{ source: string }>(
      'SELECT v.source FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE d.slug = $1 ORDER BY v.version DESC LIMIT 1',
      ['sales'],
    );
    expect(source[0]!.source).toBe('web');
  });

  it('undoes and redoes by going back to a version, as a new draft', async () => {
    const now = (await draft()).version.number;
    const undo = await req('POST', '/api/dashboards/sales/revert', { version: now - 1, base_version: now });
    expect(undo.json).toEqual({ version: now + 1 });
    expect((await draft()).doc.html).not.toContain('Detail (copia)');
    const redo = await req('POST', '/api/dashboards/sales/revert', { version: now, base_version: now + 1 });
    expect(redo.json).toEqual({ version: now + 2 });
    expect((await draft()).doc.html).toContain('Detail (copia)');
    expect((await req('POST', '/api/dashboards/sales/revert', { version: now, base_version: now })).json.code).toBe('dashboard.stale');
  });

  it('lists the versions with who saved each, how, and what it changed', async () => {
    const d = await draft();
    const h = await req('GET', '/api/dashboards/sales/versions');
    expect(h.status).toBe(200);
    expect(h.json.draft).toBe(d.version.number);
    expect(h.json.published).toBeNull();
    const numbers = h.json.versions.map((v: { number: number }) => v.number);
    expect(numbers[0]).toBe(d.version.number);
    expect(numbers.at(-1)).toBe(1);
    expect([...numbers].sort((x: number, y: number) => y - x)).toEqual(numbers);
    const first = h.json.versions.at(-1);
    expect(first).toMatchObject({ number: 1, author: 'Ana', source: 'mcp' });
    expect(first.changes.added).toEqual(['Summary', 'By campaign', 'Detail']);
    const second = h.json.versions.at(-2);
    expect(second).toMatchObject({ number: 2, source: 'web' });
    expect(second.changes).toEqual({ added: [], changed: ['Summary'], removed: [], settings: false });
  });

  it('shows an earlier version, with its data, to editors only', async () => {
    const old = await req('GET', '/api/dashboards/sales?version=1');
    expect(old.status).toBe(200);
    expect(old.json.version).toMatchObject({ kind: 'history', number: 1 });
    expect(old.json.doc.html).toBe(sampleDashboard().html);
    expect(old.json.frame_html).toContain('data-pt-node');
    expect((await req('GET', '/api/dashboards/sales/data?version=1')).status).toBe(200);
    const latest = (await draft()).version.number;
    expect((await req('GET', `/api/dashboards/sales?version=${latest}`)).json.version.kind).toBe('draft');
    expect((await req('GET', `/api/dashboards/sales?version=${latest + 1}`)).status).toBe(404);
    const luis = await signIn('luis@demo.com');
    expect((await req('GET', '/api/dashboards/sales/versions', undefined, luis)).status).toBe(404);
    expect((await req('GET', '/api/dashboards/sales?version=1', undefined, luis)).status).toBe(404);
  });

  it('refuses edits from people who cannot edit, and malformed ones', async () => {
    const luis = await signIn('luis@demo.com');
    const d = await draft();
    const refused = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'remove', block: 'Detail' }, base_version: d.version.number }, luis);
    expect(refused.status).toBe(404);
    expect((await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'explode' }, base_version: 1 })).status).toBe(400);
    expect((await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'width', block: 'Detail', width: 'huge' }, base_version: 1 })).status).toBe(400);
  });

  it('lists the components with their attributes, for the controls', async () => {
    const r = await req('GET', '/api/components');
    expect(r.status).toBe(200);
    const kpi = r.json.components.find((c: { tag: string }) => c.tag === 'pt-kpi');
    expect(kpi.attributes.data).toMatchObject({ type: 'data', required: true });
    expect(kpi.attributes.format.type).toBe('format');
    // Only what the controls need: the examples stay with the assistant.
    expect(kpi.example).toBeUndefined();
    expect((await req('GET', '/api/components', undefined, '')).status).toBe(401);
  });

  it("sets a component's attributes from the controls, checked against its manifest", async () => {
    const d = await draft();
    const node = Number(/<pt-bar-chart data-pt-node="(\d+)"/.exec(d.frame_html)![1]);
    const set = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'attrs', node, attrs: { orientation: 'vertical', sort: null, limit: '5' } }, base_version: d.version.number });
    expect(set.json).toEqual({ version: d.version.number + 1 });
    expect((await draft()).doc.html).toContain('<pt-bar-chart data="sales" x="campaign" y="sales" orientation="vertical" limit="5"></pt-bar-chart>');
    // A value the manifest does not allow is not saved, with the reason.
    const now = (await draft()).version.number;
    const wrong = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'attrs', node, attrs: { orientation: 'diagonal' } }, base_version: now });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toMatch(/orientation="diagonal" must be one of/);
    const required = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'attrs', node, attrs: { data: null } }, base_version: now });
    expect(required.status).toBe(400);
    expect(required.json.error).toMatch(/needs the attribute data/);
    expect((await draft()).version.number).toBe(now);
    // Malformed: an attribute name that is not one, or nothing to set.
    expect((await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'attrs', node, attrs: { 'on click': 'x' } }, base_version: now })).status).toBe(400);
    expect((await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'attrs', node, attrs: {} }, base_version: now })).status).toBe(400);
  });
});
