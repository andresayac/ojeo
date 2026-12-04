import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import type { Db } from '../src/db.js';
import { Dashboards } from '../src/dashboards/service.js';
import { numberNodes } from '../src/dashboards/nodes.js';
import { sourcesForTab, validateDashboard, type DashboardDoc, type ValidationContext } from '../src/dashboards/validate.js';
import type { ParamDef } from '../src/params.js';
import { PluginRegistry } from '../src/plugins.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * Drafts and publishing when several people (or assistants) work at once.
 * The test database runs one transaction at a time, so these tests check the
 * rules: a write made on a draft that moved is refused, whatever the timing.
 * A hook runs another write between a reader's read and its transaction.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let ana: Principal;
let cookie = '';

const req = async (method: string, path: string, body?: unknown) => {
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
  const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  return { status: res.status, json };
};

/** The database, with one write slipped in right before the first transaction starts. */
function racing(db: Db, meanwhile: () => Promise<unknown>): Db {
  let fired = false;
  return {
    query: <T,>(sql: string, params?: unknown[]) => db.query<T>(sql, params),
    exec: (sql: string) => db.exec(sql),
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      if (!fired) {
        fired = true;
        await meanwhile();
      }
      return db.transaction(fn);
    },
    close: () => db.close(),
  };
}

const boards = () => new Dashboards(world.services, ana);
/** Dashboards whose next save meets another save made just before it writes. */
const racingBoards = (meanwhile: () => Promise<unknown>) => new Dashboards({ ...world.services, db: racing(world.db, meanwhile) }, ana);
const draftOf = async (name: string) => (await boards().get(name, 'draft')).version.number;
/** Someone else saves a new draft of the page, with another title. */
const otherSave = (name: string) => async () => {
  const base = await draftOf(name);
  await boards().save({ name, doc: { ...sampleDashboard(), title: `Saved by someone else ${base}` }, source: 'web', baseVersion: base });
};

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await boards().save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  expect((await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD })).status).toBe(200);
  expect((await req('POST', '/api/me/team', { team: 'demo/spain' })).status).toBe(200);
});

afterAll(async () => {
  await world?.db.close();
});

describe('publishing', () => {
  it('publishes the draft the person reviewed and records that version', async () => {
    const version = await draftOf('sales');
    const r = await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version });
    expect(r).toMatchObject({ status: 200, json: { name: 'sales', visibility: 'team', version } });
    const audit = await world.db.query<{ details: { version: number } }>("SELECT details FROM audit_log WHERE action = 'dashboard.publish' ORDER BY id DESC LIMIT 1");
    expect(audit[0]!.details.version).toBe(version);
  });

  it('refuses to publish when a newer draft was saved after the review', async () => {
    const reviewed = await draftOf('sales');
    await otherSave('sales')();
    const r = await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: reviewed });
    expect(r).toMatchObject({ status: 400, json: { code: 'dashboard.stale' } });
    const d = await boards().get('sales', 'draft');
    expect(d.published_version).toBe(reviewed);
    expect(d.version.number).toBe(reviewed + 1);
  });

  it('needs the reviewed version', async () => {
    expect((await req('POST', '/api/dashboards/sales/publish', { visibility: 'team' })).status).toBe(400);
    expect((await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: '3' })).status).toBe(400);
  });
});

describe('saving on a draft that moved', () => {
  it('refuses a save whose base was overtaken between the read and the write', async () => {
    const base = await draftOf('sales');
    const race = racingBoards(otherSave('sales'));
    await expect(race.save({ name: 'sales', doc: { ...sampleDashboard(), title: 'Mine' }, source: 'ai', baseVersion: base })).rejects.toMatchObject({
      code: 'dashboard.stale',
      params: { p2: base + 1, p3: base },
    });
    expect((await boards().get('sales', 'draft')).doc.title).toBe(`Saved by someone else ${base}`);
  });

  it('a block edit is saved only on the draft it was made on', async () => {
    const before = await draftOf('sales');
    const race = racingBoards(otherSave('sales'));
    await expect(
      race.editBlock({ name: 'sales', action: 'remove', block: 'Detail', source: 'mcp' }),
    ).rejects.toMatchObject({ code: 'dashboard.stale' });
    const now = await boards().get('sales', 'draft');
    expect(now.version.number).toBe(before + 1);
    expect(now.doc.html).toContain('data-block="Detail"');
  });

  it('so is a replacement inside a block', async () => {
    const race = racingBoards(otherSave('sales'));
    await expect(
      race.replaceInBlock({ name: 'sales', block: 'Summary', old: '<h2 class="title">Sales</h2>', html: '<h2 class="title">Revenue</h2>', source: 'ai', baseVersion: await draftOf('sales') }),
    ).rejects.toMatchObject({ code: 'dashboard.stale' });
    expect((await boards().get('sales', 'draft')).doc.html).toContain('<h2 class="title">Sales</h2>');
  });

  it('and a change made by touching', async () => {
    const base = await draftOf('sales');
    const race = racingBoards(otherSave('sales'));
    await expect(race.touch('sales', { op: 'width', block: 'Detail', width: 'full' }, base, 'copy')).rejects.toMatchObject({ code: 'dashboard.stale' });
    expect((await boards().get('sales', 'draft')).doc.html).not.toContain('data-block="Detail" data-width="full"');
  });

  it('and bringing back an earlier version on top of a given draft', async () => {
    const base = await draftOf('sales');
    const race = racingBoards(otherSave('sales'));
    await expect(race.revert('sales', 1, base)).rejects.toMatchObject({ code: 'dashboard.stale' });
    expect((await boards().get('sales', 'draft')).doc.title).toBe(`Saved by someone else ${base}`);
  });

  it('turns a version number taken by another writer into a stale draft, not a server error', async () => {
    const base = await draftOf('sales');
    const d = (await world.db.query<{ id: string }>("SELECT id FROM dashboards WHERE slug = 'sales'"))[0]!;
    // Another writer has already added the next version but not yet moved the draft.
    const race = racingBoards(() =>
      world.db.query('INSERT INTO dashboard_versions (dashboard_id, version, doc, author_id, source) SELECT dashboard_id, $2, doc, author_id, source FROM dashboard_versions WHERE dashboard_id = $1 AND version = $3', [
        d.id,
        base + 1,
        base,
      ]),
    );
    await expect(race.save({ name: 'sales', doc: { ...sampleDashboard(), title: 'Mine' }, source: 'mcp' })).rejects.toMatchObject({ code: 'dashboard.stale' });
    await world.db.query('DELETE FROM dashboard_versions WHERE dashboard_id = $1 AND version = $2', [d.id, base + 1]);
  });

  it('turns two creations of one name into "name taken"', async () => {
    const race = racingBoards(() => boards().save({ name: 'twins', doc: sampleDashboard(), source: 'web' }));
    await expect(race.save({ name: 'twins', doc: { ...sampleDashboard(), title: 'Second' }, source: 'web' })).rejects.toMatchObject({ code: 'dashboard.name_taken' });
    expect((await boards().get('twins', 'draft')).doc.title).toBe('Sales');
  });
});

describe('undoing the assistant', () => {
  it('puts back an earlier version only on top of the version the assistant left', async () => {
    const base = await draftOf('sales');
    await otherSave('sales')();
    await expect(boards().revert('sales', 1, base)).rejects.toMatchObject({ code: 'dashboard.stale' });
    const ok = await boards().revert('sales', 1, base + 1);
    expect(ok.version).toBe(base + 2);
  });
});

describe('what the validator lets through', () => {
  const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);
  const ctx: ValidationContext = {
    datasets: new Map([
      [
        'sales_by_campaign',
        {
          columns: ['campaign', 'sales', 'currency'].map((name) => ({ name, type: 'String' })),
          parameters: [{ name: 'from', type: 'date', default: '2026-11-01' }] as ParamDef[],
        },
      ],
      ['needs_a_value', { columns: [{ name: 'n', type: 'UInt64' }], parameters: [{ name: 'region', type: 'string' }] as ParamDef[] }],
    ]),
    components: plugins.components([]),
  };
  const check = (doc: Record<string, unknown>) => validateDashboard({ ...sampleDashboard(), ...doc }, ctx);
  const page = (inner: string) => `<section data-block="Summary">${inner}</section>`;

  it('refuses "custom" as the default of a date filter', () => {
    const r = check({ filters: [{ name: 'period', type: 'date_range', default: 'custom' }] });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/filters\.0\.default/);
  });

  it('refuses markup that a browser reads differently: CDATA, "<!" and "<?"', () => {
    const ghost = '<section data-block="Ghost" style="position:fixed;inset:0">';
    for (const html of [
      page(`<p>x</p><![CDATA[>${ghost}]]>`),
      page('<!x><p>x</p>'),
      page('<?php echo 1 ?><p>x</p>'),
      page('<!DOCTYPE html><p>x</p>'),
      `<![CDATA[>${ghost}]]>${page('<p>x</p>')}`,
      page(`<pt-kpi label="Sales" data="sales" value="sales" aggregate="sum"><![CDATA[>${ghost}]]></pt-kpi>`),
    ]) {
      expect(check({ html }).errors.join('\n'), html).toMatch(/Only <!-- comments --> may appear/);
    }
    expect(check({ html: page('<!-- a note --><p>{{sales.sales|sum}}</p>') }).errors).toEqual([]);
  });

  it('caps the data sources and detail lists of a page and the length of their names', () => {
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`s${i}`, { dataset: 'sales_by_campaign' }]));
    expect(check({ data: many }).errors.join('\n')).toMatch(/At most 30 data sources/);
    const drills = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`d${i}`, { dataset: 'sales_by_campaign', inputs: [] }]));
    expect(check({ drill: drills }).errors.join('\n')).toMatch(/At most 30 detail lists/);
    expect(check({ data: { ['x'.repeat(61)]: { dataset: 'sales_by_campaign' } } }).ok).toBe(false);
  });

  it('reports a dataset parameter that has no default and gets no value', () => {
    const r = check({ data: { ...sampleDashboard().data, n: { dataset: 'needs_a_value' } }, html: `${sampleDashboard().html}<section data-block="N"><p>{{n.n|sum}}</p></section>` });
    expect(r.errors.join('\n')).toMatch(/needs parameter "region", which has no default/);
    const bound = check({ data: { ...sampleDashboard().data, n: { dataset: 'needs_a_value', params: { region: 'north' } } }, html: `${sampleDashboard().html}<section data-block="N"><p>{{n.n|sum}}</p></section>` });
    expect(bound.errors).toEqual([]);
  });

  it('quotes long offending values shortened', () => {
    const long = `r.${'x'.repeat(500)} > 1`;
    const errors = check({ html: page(`<p data-if="${long}">x</p>`) }).errors;
    expect(errors.length).toBeGreaterThan(0);
    for (const e of errors) expect(e.length).toBeLessThan(400);
  });

  it('says when elements nest too deep instead of failing', () => {
    const r = check({ html: page(`${'<div>'.repeat(5000)}x${'</div>'.repeat(5000)}`) });
    expect(r.errors).toEqual(['Block "Summary": Elements are nested more than 100 levels deep. Use fewer levels.']);
  });

  it('ignores names that only Object has', () => {
    expect(check({ html: page('<pt-kpi label="Sales" data="sales" value="sales" constructor="x"></pt-kpi>') }).errors.join('\n')).toMatch(/has no attribute "constructor"/);
    expect(check({ html: '<section data-block="A" data-width="constructor"><p>x</p></section>' }).errors.join('\n')).toMatch(/data-width must be one of/);
  });

  it('loads on each tab the sources it reads, however it reads them', () => {
    const doc = check({
      tabs: [
        { id: 'one', label: 'One' },
        { id: 'two', label: 'Two' },
      ],
      data: {
        sales: { dataset: 'sales_by_campaign', params: { from: '{{filters.period.from}}' } },
        flags: { dataset: 'sales_by_campaign' },
        rates: { dataset: 'sales_by_campaign' },
        other: { dataset: 'sales_by_campaign' },
      },
      html: [
        // Only in a condition, in an attribute without quotes, and as the currency of a figure.
        '<section data-block="A" data-tab="one"><p data-if="flags.sales > 0">On</p><pt-table data=sales></pt-table><p>{{sales.sales|money:rates.currency}}</p></section>',
        '<section data-block="B" data-tab="two"><p>{{other.sales|sum}}</p></section>',
      ].join('\n'),
    });
    expect(doc.errors).toEqual([]);
    expect([...sourcesForTab(doc.doc!, 'one', ctx.components)!].sort()).toEqual(['flags', 'rates', 'sales']);
    expect([...sourcesForTab(doc.doc!, 'two', ctx.components)!]).toEqual(['other']);
  });
});

describe('reading a page with names from the request', () => {
  it('opens a page saved with "custom" as a default on the last 30 days', async () => {
    const d = (await world.db.query<{ id: string }>("SELECT id FROM dashboards WHERE slug = 'sales'"))[0]!;
    const current = await boards().get('sales', 'draft');
    const doc: DashboardDoc = { ...current.doc, filters: [{ name: 'period', type: 'date_range', default: 'custom' as never }] };
    // Saved before "custom" was refused: written straight to the database.
    await world.db.query('UPDATE dashboard_versions SET doc = $3 WHERE dashboard_id = $1 AND version = $2', [d.id, current.version.number, JSON.stringify(doc)]);
    const r = await boards().data('sales', 'draft', {});
    expect((r.filters['period'] as { preset: string }).preset).toBe('last_30_days');
    await world.db.query('UPDATE dashboard_versions SET doc = $3 WHERE dashboard_id = $1 AND version = $2', [d.id, current.version.number, JSON.stringify(current.doc)]);
  });

  it('never takes a data source, detail list or filter value from Object', async () => {
    await expect(boards().sourceRows('sales', 'draft', {}, 'constructor')).rejects.toMatchObject({ code: 'dashboard.no_source' });
    await expect(boards().sourceInfo('sales', 'draft', 'constructor')).rejects.toMatchObject({ code: 'dashboard.no_source' });
    await expect(boards().drill('sales', 'draft', {}, 'constructor', {})).rejects.toMatchObject({ code: 'dashboard.no_drill' });
    const list = { ...sampleDashboard(), filters: [{ name: 'constructor', type: 'list', options: { data: 'sales', column: 'campaign' } }] } as unknown as DashboardDoc;
    const filters = await boards().resolveFilters(list, {});
    expect(filters['constructor']).toEqual([]);
  });
});

describe('numbering the page for the frame', () => {
  it('numbers every element in one pass, whatever the case of its tag', () => {
    const html = '<section data-block="A"><P>x</P><div><span>y</span></div></section>';
    expect(numberNodes(html)).toBe(
      '<section data-pt-node="0" data-block="A"><P data-pt-node="1">x</P><div data-pt-node="2"><span data-pt-node="3">y</span></div></section>',
    );
  });

  it('numbers a large page quickly', () => {
    const rows = Array.from({ length: 4000 }, (_, i) => `<tr><td>a${i}</td><td>b</td><td>c</td><td>d</td><td>e</td><td>f</td></tr>`).join('');
    const started = performance.now();
    const out = numberNodes(`<section data-block="Big"><table>${rows}</table></section>`);
    // About 2.9 s when it rebuilt the page once per element; tens of milliseconds in one pass.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(out).toContain('data-pt-node="28001"');
  });
});

describe('who sees what in the list', () => {
  it('shows people who only see the published version its title, not the draft\'s', async () => {
    await boards().save({ name: 'titles', doc: { ...sampleDashboard(), title: 'Published title' }, source: 'web' });
    await boards().publish('titles', 'team', 1);
    await boards().save({ name: 'titles', doc: { ...sampleDashboard(), title: 'Secret draft title' }, source: 'web', baseVersion: 1 });
    const luis = (await authenticate(world.db, world.tokens.luisSpain))!;
    const viewer = new Dashboards(world.services, luis);
    const listed = (await viewer.list()).dashboards.find((d) => d.name === 'titles')!;
    expect(listed.title).toBe('Published title');
    expect((await viewer.get('titles')).title).toBe('Published title');
    expect((await viewer.list({ query: 'secret' })).dashboards).toEqual([]);
    expect((await viewer.list({ query: 'published' })).dashboards.map((d) => d.name)).toEqual(['titles']);
    // An editor sees the draft's.
    expect((await boards().list({ query: 'secret' })).dashboards.map((d) => d.title)).toEqual(['Secret draft title']);
  });

  it('lets a lead see, archive and delete a private dashboard whose owner left the team', async () => {
    const { createUser, setMember, removeMember } = await import('../src/admin.js');
    const { createToken } = await import('../src/admin.js');
    await createUser(world.db, { email: 'pia@demo.com', name: 'Pia' });
    await setMember(world.db, { team: 'demo/spain', email: 'pia@demo.com', role: 'editor' });
    const pia = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email: 'pia@demo.com' })).token))!;
    await new Dashboards(world.services, pia).save({ name: 'pias-notes', doc: { ...sampleDashboard(), title: 'Pia notes' }, source: 'web' });
    // While Pia is in the team, her private dashboard is hers alone.
    expect((await boards().list()).dashboards.map((d) => d.name)).not.toContain('pias-notes');
    await expect(boards().archive('pias-notes')).rejects.toMatchObject({ code: 'dashboard.not_found' });

    await removeMember(world.db, { team: 'demo/spain', email: 'pia@demo.com' });
    const listed = (await boards().list()).dashboards.find((d) => d.name === 'pias-notes')!;
    expect(listed).toMatchObject({ can_edit: false, can_manage: true, can_delete: true });
    expect((await boards().get('pias-notes', 'draft')).doc.title).toBe('Pia notes');
    await boards().archive('pias-notes');
    await boards().remove('pias-notes');
    expect((await world.db.query("SELECT 1 FROM dashboards WHERE slug = 'pias-notes'")).length).toBe(0);

    // Someone who is not a lead still does not see it.
    await new Dashboards(world.services, pia).save({ name: 'pias-other', doc: sampleDashboard(), source: 'web' }).catch(() => undefined);
    const luis = (await authenticate(world.db, world.tokens.luisSpain))!;
    expect((await new Dashboards(world.services, luis).list()).dashboards.map((d) => d.name)).not.toContain('pias-other');
  });
});

describe('the history of a dashboard', () => {
  it('lists each version with what it changed from the one before', async () => {
    const h = await boards().history('sales', 3);
    expect(h.versions).toHaveLength(3);
    for (const v of h.versions) expect(v.changes).toEqual(expect.objectContaining({ added: expect.any(Array), settings: expect.any(Boolean) }));
    const all = await boards().history('sales');
    expect(all.versions.at(-1)!.changes.added).toEqual(['Summary', 'By campaign', 'Detail']);
  });
});

describe('datasets that published dashboards read', () => {
  const other = { ...DATASET, sql: 'SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} AND campaign != \'\' GROUP BY campaign' };

  it('keep their query: a new one goes under a new name', async () => {
    const ws = new Workspace(world.services, ana);
    // "sales" is published and reads sales_by_campaign.
    expect((await boards().get('sales', 'published')).doc.data?.['sales']?.dataset).toBe(DATASET.name);
    await expect(ws.saveDataset(other)).rejects.toMatchObject({ code: 'dataset.published', params: { p2: DATASET.name } });
    await expect(ws.saveDataset({ ...DATASET, parameters: [{ name: 'from', type: 'date', default: '2026-01-01' }] })).rejects.toMatchObject({ code: 'dataset.published' });
    const stored = await world.db.query<{ sql: string }>('SELECT sql FROM datasets WHERE name = $1', [DATASET.name]);
    expect(stored[0]!.sql).toBe(DATASET.sql);
    // The same query again (as loading the sample data does) is fine, and so is a new name.
    expect((await ws.saveDataset({ ...DATASET, description: 'Reworded.' })).status).toBe('updated');
    expect((await ws.saveDataset({ ...other, name: 'sales_by_campaign_v2' })).status).toBe('created');
  });

  it('can change while only drafts read them', async () => {
    const ws = new Workspace(world.services, ana);
    await ws.saveDataset({ ...DATASET, name: 'draft_only' });
    await boards().save({ name: 'draft-reader', doc: sampleDashboard('draft_only'), source: 'web' });
    expect((await ws.saveDataset({ ...other, name: 'draft_only' })).status).toBe('updated');
  });
});

describe('the MCP tools', () => {
  const connect = async (source: 'mcp' | 'ai') => {
    const { buildMcpServer } = await import('../src/mcp.js');
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
    const server = buildMcpServer(world.services, ana, { source });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientSide);
    return client;
  };
  const text = (r: { content: unknown }) => (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n');

  it('mark save_dataset as able to change what others see, and cap the SQL they take', async () => {
    const client = await connect('mcp');
    const { tools } = await client.listTools();
    const save = tools.find((t) => t.name === 'save_dataset')!;
    expect(save.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    for (const name of ['run_query', 'save_dataset']) {
      const sql = (tools.find((t) => t.name === name)!.inputSchema as { properties: Record<string, { maxLength?: number }> }).properties['sql']!;
      expect(sql.maxLength).toBe(100_000);
    }
    const tooLong = await client.callTool({ name: 'run_query', arguments: { sql: `SELECT 1 ${' '.repeat(100_001)}` } });
    expect(tooLong.isError).toBe(true);
    await client.close();
  });

  it('make the assistant say which draft it edited, as save_dashboard does', async () => {
    const client = await connect('ai');
    const before = await draftOf('sales');
    for (const call of [
      { name: 'edit_dashboard_block', arguments: { name: 'sales', action: 'remove', block: 'Detail' } },
      { name: 'replace_in_dashboard', arguments: { name: 'sales', block: 'Summary', old_html: '<h2 class="title">Sales</h2>', new_html: '<h2>X</h2>' } },
    ]) {
      const r = await client.callTool(call);
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('pass base_version');
    }
    expect(await draftOf('sales')).toBe(before);
    // Claude over MCP may still leave it out.
    const mcp = await connect('mcp');
    const r = await mcp.callTool({ name: 'replace_in_dashboard', arguments: { name: 'sales', block: 'Summary', old_html: '<h2 class="title">Sales</h2>', new_html: '<h2 class="title">Sales</h2>' } });
    expect(r.isError).toBeFalsy();
    await client.close();
    await mcp.close();
  });
});
