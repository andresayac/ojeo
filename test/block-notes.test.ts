import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { numberNodes } from '../src/dashboards/nodes.js';
import { applyTouchEdit } from '../src/dashboards/touch.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * How to read a dashboard: a description per block (data-description), and
 * the page's rules (data-if, data-when) that a person switches off and on.
 */

const PAGE = sampleDashboard().html;
const RULE = '<td class="num" data-when="r.sales > 30" data-when-style="color: var(--good)">';
/** The number the frame gives the cell with the rule. */
const ruleNode = (html: string) => Number(/<td data-pt-node="(\d+)" class="num" data-when/.exec(numberNodes(html))![1]);

describe('the page source', () => {
  it('gets a block’s description, changed or taken out, keeping the rest of the tag', () => {
    const described = applyTouchEdit(PAGE, { op: 'describe', block: 'Detail', text: '  Sales per campaign.\n Green: above 30 "units". ' }, 'copy');
    expect(described).toContain('<section data-block="Detail" data-width="half" data-description="Sales per campaign. Green: above 30 &quot;units&quot;.">');
    const removed = applyTouchEdit(described, { op: 'describe', block: 'Detail', text: '  ' }, 'copy');
    expect(removed).toBe(PAGE);
    expect(() => applyTouchEdit(PAGE, { op: 'describe', block: 'Nope', text: 'x' }, 'copy')).toThrow(/no block "Nope"/);
  });

  it('switches a rule off and on again, the rule kept whole', () => {
    const node = ruleNode(PAGE);
    const off = applyTouchEdit(PAGE, { op: 'rule', node, rule: 'when', on: false }, 'copy');
    expect(off).toContain('<td class="num" data-when-style="color: var(--good)" data-when-off="r.sales > 30">');
    expect(off).not.toContain('data-when="');
    const on = applyTouchEdit(off, { op: 'rule', node, rule: 'when', on: true }, 'copy');
    expect(on).toContain('<td class="num" data-when-style="color: var(--good)" data-when="r.sales > 30">');
    // Off twice, or a rule the element does not have: the draft changed since it was shown.
    expect(() => applyTouchEdit(off, { op: 'rule', node, rule: 'when', on: false }, 'copy')).toThrow(expect.objectContaining({ code: 'dashboard.no_rule' }));
    expect(() => applyTouchEdit(PAGE, { op: 'rule', node, rule: 'if', on: false }, 'copy')).toThrow(expect.objectContaining({ code: 'dashboard.no_rule' }));
  });
});

describe('saving a page', () => {
  let world: World;
  let boards: Dashboards;
  const doc = (html: string) => ({ ...sampleDashboard(), html });
  const problems = async (html: string) => {
    try {
      await boards.save({ name: 'check', doc: doc(html), source: 'mcp' });
      return [];
    } catch (err) {
      return String((err as Error).message).split('\n');
    }
  };

  beforeAll(async () => {
    world = await buildWorld();
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset(DATASET);
    boards = new Dashboards(world.services, ana);
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('takes a description on a block, in plain text and not too long', async () => {
    expect(await problems(PAGE.replace('<section data-block="Detail"', '<section data-block="Detail" data-description="Sales per campaign."'))).toEqual([]);
    expect((await problems(PAGE.replace('<section data-block="Detail"', `<section data-block="Detail" data-description="${'x'.repeat(301)}"`))).join(' ')).toContain('1 to 300 characters');
    expect((await problems(PAGE.replace('<section data-block="Detail"', '<section data-block="Detail" data-description="{{sales.sales}} sold"'))).join(' ')).toContain('plain text');
    expect((await problems(PAGE.replace('<table class="table">', '<table class="table" data-description="x">'))).join(' ')).toContain('only goes on the top-level <section>');
  });

  it('takes a rule switched off, checked like one switched on, and never both', async () => {
    expect(await problems(PAGE.replace(RULE, '<td class="num" data-when-off="r.sales > 30" data-when-style="color: var(--good)">'))).toEqual([]);
    expect(await problems(PAGE.replace('<pt-kpi ', '<pt-kpi data-if-off="sales.sales > 0" '))).toEqual([]);
    expect((await problems(PAGE.replace(RULE, '<td class="num" data-when-off="r.nope > 30" data-when-style="color: var(--good)">'))).join(' ')).toContain('Column "nope"');
    expect((await problems(PAGE.replace(RULE, '<td class="num" data-when-off="r.sales > 30">'))).join(' ')).toContain('data-when-off needs data-when-style');
    expect((await problems(PAGE.replace(RULE, '<td class="num" data-when="r.sales > 30" data-when-off="r.sales > 9" data-when-style="color: var(--good)">'))).join(' ')).toContain('not both');
    expect((await problems(PAGE.replace('<h2 class="title">', '<h2 class="title" data-if="sales.sales > 0" data-if-off="sales.sales > 1">'))).join(' ')).toContain('not both');
  });
});

describe('in the web app', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let cookie = '';
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: { host: 'localhost', ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const draft = async () => (await req('GET', '/api/dashboards/sales?version=draft')).json;

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset(DATASET);
    await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD });
    await req('POST', '/api/me/team', { team: 'demo/spain' });
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('describes a block and switches a rule, each a new draft on the version shown', async () => {
    const d = await draft();
    expect((await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'describe', block: 'Detail', text: 'Sales per campaign.' }, base_version: d.version.number })).json).toEqual({
      version: d.version.number + 1,
    });
    const described = await draft();
    expect(described.doc.html).toContain('data-description="Sales per campaign."');
    const node = Number(/<td data-pt-node="(\d+)" class="num" data-when/.exec(described.frame_html)![1]);
    const off = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'rule', node, rule: 'when', on: false }, base_version: described.version.number });
    expect(off.status).toBe(200);
    expect((await draft()).doc.html).toContain('data-when-off="r.sales > 30"');
    // A description too long is refused before anything is saved.
    const long = await req('POST', '/api/dashboards/sales/edit', { edit: { op: 'describe', block: 'Detail', text: 'x'.repeat(301) }, base_version: off.json.version });
    expect(long.status).toBe(400);
  });
});
