import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createToken, removeMember, revokeToken, setPluginEnabled } from '../src/admin.js';
import { buildWorld, DATASET, sampleDashboard, type World } from './helpers.js';

/** End-to-end over HTTP with the official MCP client. */

let world: World;
let base: string;
let stop: () => Promise<void>;
const clients: Client[] = [];

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
  let data: unknown;
  if (!result.isError) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError), text, data: data as any };
}

beforeAll(async () => {
  world = await buildWorld();
  const { app, close } = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stop = async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
});

afterAll(async () => {
  await stop?.();
  await world?.db.close();
});

describe('authentication', () => {
  it('rejects requests without a valid token', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers, body })).status).toBe(401);
    const wrong = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...headers, authorization: 'Bearer pt_fake' }, body });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('exposes the tools to an authenticated client', async () => {
    const { tools } = await (await connect(world.tokens.anaSpain)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'describe_table', 'edit_dashboard_block', 'get_component_guide', 'get_dashboard', 'get_dashboard_guide', 'get_page_files', 'get_shared_template', 'get_workspace', 'list_components',
        'list_dashboard_versions', 'list_dashboards', 'list_datasets', 'list_tables', 'propose_component', 'read_guide', 'replace_in_dashboard', 'run_dataset', 'run_query', 'save_dashboard', 'save_dataset', 'save_page',
        'search_guides', 'validate_dashboard',
      ].sort(),
    );
    expect(tools.some((t) => t.name.includes('publish'))).toBe(false);
  });
});

describe('team isolation', () => {
  it('shows each token only its own team and connection', async () => {
    const es = await call(await connect(world.tokens.anaSpain), 'get_workspace');
    expect(es.data.team.id).toBe('demo/spain');
    expect(es.data.you.role).toBe('lead');
    expect(es.data.connections).toEqual([expect.objectContaining({ name: 'replica', databases: ['sales_es'] })]);
    const co = await call(await connect(world.tokens.anaColombia), 'get_workspace');
    expect(co.data.team.id).toBe('demo/colombia');
    expect(co.data.you.role).toBe('viewer');
    expect(co.data.connections[0].databases).toEqual(['sales_co']);
  });

  it('runs queries with the credential of the token team', async () => {
    world.calls.length = 0;
    await call(await connect(world.tokens.anaSpain), 'run_query', { sql: 'SELECT campaign, count() FROM orders GROUP BY campaign' });
    await call(await connect(world.tokens.evaColombia), 'run_query', { sql: 'SELECT 1' });
    expect(world.calls.map((c) => [c.password, c.defaultDatabase])).toEqual([
      ['secret-spain', 'sales_es'],
      ['secret-colombia', 'sales_co'],
    ]);
  });

  it('blocks writes and other databases before reaching the driver', async () => {
    world.calls.length = 0;
    const client = await connect(world.tokens.anaSpain);
    expect((await call(client, 'run_query', { sql: 'INSERT INTO orders VALUES (1)' })).text).toMatch(/Only read queries/);
    expect((await call(client, 'run_query', { sql: 'SELECT * FROM sales_co.orders' })).text).toMatch(/"sales_co" is not one of them/);
    expect((await call(client, 'list_tables', { database: 'hr' })).text).toMatch(/"hr" is not one of them/);
    expect(world.calls).toHaveLength(0);
  });

  it('caps rows and says so', async () => {
    const r = await call(await connect(world.tokens.anaSpain), 'run_query', { sql: 'SELECT 1', max_rows: 3 });
    expect(r.data.row_count).toBe(3);
    expect(r.data.truncated).toBe(true);
    expect(r.data.note).toMatch(/more rows/);
  });
});

describe('datasets', () => {
  it('does not let a viewer save', async () => {
    const r = await call(await connect(world.tokens.luisSpain), 'save_dataset', DATASET);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/viewer/);
  });

  it('saves after a trial run, infers the columns and runs with typed parameters', async () => {
    world.calls.length = 0;
    const saved = await call(await connect(world.tokens.anaSpain), 'save_dataset', DATASET);
    expect(saved.data.status).toBe('created');
    expect(saved.data.columns).toEqual([
      { name: 'campaign', type: 'String' },
      { name: 'sales', type: 'UInt64' },
    ]);
    const run = await call(await connect(world.tokens.luisSpain), 'run_dataset', { name: DATASET.name, params: { from: '2026-11-15' } });
    expect(run.isError).toBe(false);
    expect(world.calls.at(-1)?.options.params).toEqual({ from: '2026-11-15' });
    expect((await call(await connect(world.tokens.luisSpain), 'run_dataset', { name: DATASET.name, params: { from: 'yesterday' } })).text).toMatch(/must be a date/);
  });

  it('lists datasets without their SQL, and gives one SQL by name', async () => {
    const es = await connect(world.tokens.luisSpain);
    const all = (await call(es, 'list_datasets')).data.datasets;
    expect(all.map((d: { name: string }) => d.name)).toEqual([DATASET.name]);
    expect(all[0]).not.toHaveProperty('sql');
    expect(all[0]).not.toHaveProperty('columns');
    expect(all[0].parameters).toEqual(['from']);
    const one = (await call(es, 'list_datasets', { name: DATASET.name })).data.datasets;
    expect(one).toHaveLength(1);
    expect(one[0].sql).toBe(DATASET.sql);
    expect(one[0].columns).toHaveLength(2);
    expect((await call(es, 'list_datasets', { name: 'missing' })).text).toMatch(/no dataset "missing"/);
  });

  it('keeps datasets inside their team', async () => {
    const co = await connect(world.tokens.evaColombia);
    expect((await call(co, 'list_datasets')).data.datasets).toEqual([]);
    expect((await call(co, 'list_datasets', { name: DATASET.name })).isError).toBe(true);
    expect((await call(co, 'run_dataset', { name: DATASET.name })).text).toMatch(/no dataset named/);
  });
});

describe('dashboards', () => {
  it('teaches the format and lists the team components', async () => {
    const client = await connect(world.tokens.anaSpain);
    expect((await call(client, 'get_dashboard_guide')).text).toMatch(/data-block/);
    const before = await call(client, 'list_components');
    expect(before.data.components.map((c: { tag: string }) => c.tag)).toEqual(['pt-kpi', 'pt-bar-chart', 'pt-line-chart', 'pt-table', 'pt-tree', 'pt-combo-chart', 'pt-sparkline', 'pt-progress', 'pt-pivot', 'pt-treemap', 'pt-sankey', 'pt-scatter', 'pt-histogram', 'pt-heatmap', 'pt-calendar', 'pt-timeline', 'pt-profile']);
    await setPluginEnabled(world.db, world.services.plugins, { team: 'demo/spain', plugin: 'funnel', enabled: true });
    const after = await call(client, 'list_components');
    expect(after.data.components.map((c: { tag: string }) => c.tag)).toContain('pt-funnel');
    const colombia = await call(await connect(world.tokens.evaColombia), 'list_components');
    expect(colombia.data.components.map((c: { tag: string }) => c.tag)).not.toContain('pt-funnel');
  });

  it('validates without saving and explains every problem', async () => {
    const client = await connect(world.tokens.anaSpain);
    const bad = await call(client, 'validate_dashboard', {
      doc: { ...sampleDashboard(), html: '<section data-block="A"><pt-bar-chart data="sales" x="nope" y="sales"></pt-bar-chart><script>x</script></section>' },
    });
    expect(bad.data.valid).toBe(false);
    expect(bad.data.errors).toHaveLength(2);
    expect((await call(client, 'list_dashboards')).data.dashboards).toEqual([]);
  });

  it('keeps tabs and detail lists from the document', async () => {
    const client = await connect(world.tokens.anaSpain);
    const doc = sampleDashboard();
    const withTabs = {
      ...doc,
      tabs: [{ id: 'main', label: 'Main' }],
      drill: { orders: { dataset: 'sales_by_campaign', params: {}, inputs: ['from'] } },
      html: doc.html.replace(/<section data-block="([^"]+)"/g, '<section data-block="$1" data-tab="main"').replace('<td>{{r.campaign}}</td>', '<td data-drill="orders">{{r.campaign}}</td>'),
    };
    const r = await call(client, 'validate_dashboard', { doc: withTabs });
    expect(r.data.errors).toEqual([]);
    const missing = await call(client, 'validate_dashboard', { doc: { ...withTabs, tabs: undefined } });
    expect(missing.data.errors.join('\n')).toMatch(/data-tab needs tabs declared/);
  });

  it('saves drafts, edits a block and never publishes', async () => {
    const client = await connect(world.tokens.anaSpain);
    const refused = await call(client, 'save_dashboard', { name: 'sales', doc: { ...sampleDashboard(), html: '<p>x</p>' } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/was not saved/);

    const saved = await call(client, 'save_dashboard', { name: 'sales', doc: sampleDashboard() });
    expect(saved.data).toMatchObject({ name: 'sales', status: 'created', version: 1 });
    expect(saved.data.url).toBe('http://127.0.0.1:4000/d/sales?version=draft');

    const edited = await call(client, 'edit_dashboard_block', {
      name: 'sales',
      action: 'insert_after',
      block: 'Summary',
      html: '<section data-block="Note"><p class="muted">Orders confirmed by the back office.</p></section>',
    });
    expect(edited.data).toMatchObject({ status: 'updated', version: 2, blocks: ['Summary', 'Note', 'By campaign', 'Detail'] });

    const missing = await call(client, 'edit_dashboard_block', { name: 'sales', action: 'remove', block: 'Nope' });
    expect(missing.text).toMatch(/no block "Nope"/);

    const got = await call(client, 'get_dashboard', { name: 'sales' });
    expect(got.data.version).toMatchObject({ kind: 'draft', number: 2 });
    expect(got.data.published).toBe(false);
  });

  it('never overwrites a draft saved after the one that was read', async () => {
    const client = await connect(world.tokens.anaSpain);
    const read = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data;
    const base = read.version.number as number;
    // Someone else saves in between.
    await call(client, 'edit_dashboard_block', { name: 'sales', action: 'remove', block: 'Note' });
    const stale = await call(client, 'save_dashboard', { name: 'sales', doc: read.doc, base_version: base });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(new RegExp(`now version ${base + 1}, not version ${base}`));
    const staleEdit = await call(client, 'edit_dashboard_block', { name: 'sales', action: 'remove', block: 'Detail', base_version: base });
    expect(staleEdit.text).toMatch(/Nothing was saved/);
    expect((await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data.version.number).toBe(base + 1);
    const fresh = await call(client, 'save_dashboard', { name: 'sales', doc: read.doc, base_version: base + 1 });
    expect(fresh.data).toMatchObject({ status: 'updated', version: base + 2 });
  });

  it('changes one exact piece of a block, and only when it appears once', async () => {
    const client = await connect(world.tokens.anaSpain);
    const before = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data;
    const changed = await call(client, 'replace_in_dashboard', {
      name: 'sales',
      block: 'Summary',
      old_html: '<h2 class="title">Sales</h2>',
      new_html: '<h2 class="title">Sales this period</h2>',
      base_version: before.version.number,
    });
    expect(changed.data).toMatchObject({ status: 'updated', version: before.version.number + 1 });
    const after = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data.doc.html as string;
    expect(after.replace('Sales this period', 'Sales')).toBe(before.doc.html);
    const elsewhere = await call(client, 'replace_in_dashboard', { name: 'sales', block: 'Detail', old_html: '<h2 class="title">Sales this period</h2>', new_html: 'x' });
    expect(elsewhere.text).toMatch(/does not appear in block "Detail"/);
    const twice = await call(client, 'replace_in_dashboard', { name: 'sales', block: 'Detail', old_html: '<td', new_html: '<td' });
    expect(twice.text).toMatch(/appears 2 times/);
    const stale = await call(client, 'replace_in_dashboard', { name: 'sales', block: 'Summary', old_html: 'Sales this period', new_html: 'Sales', base_version: before.version.number });
    expect(stale.text).toMatch(/Nothing was saved/);
  });

  it('adds, replaces and removes data sources together with a block', async () => {
    const client = await connect(world.tokens.anaSpain);
    const added = await call(client, 'edit_dashboard_block', {
      name: 'sales',
      action: 'insert_after',
      block: 'Summary',
      html: '<section data-block="Trend"><pt-bar-chart data="trend" x="campaign" y="sales"></pt-bar-chart></section>',
      data: { trend: { dataset: DATASET.name, params: { from: '{{filters.period.from}}' } } },
    });
    expect(added.isError).toBe(false);
    let doc = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data.doc;
    expect(Object.keys(doc.data).sort()).toEqual(['sales', 'trend']);
    // A block that uses a source that does not exist is refused, and nothing is saved.
    const broken = await call(client, 'edit_dashboard_block', { name: 'sales', action: 'remove', block: 'Trend', data: { sales: null } });
    expect(broken.isError).toBe(true);
    const removed = await call(client, 'edit_dashboard_block', { name: 'sales', action: 'remove', block: 'Trend', data: { trend: null } });
    expect(removed.isError).toBe(false);
    doc = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data.doc;
    expect(Object.keys(doc.data)).toEqual(['sales']);
  });

  it('does not save a new version when nothing changed', async () => {
    const client = await connect(world.tokens.anaSpain);
    const read = (await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data;
    const same = await call(client, 'save_dashboard', { name: 'sales', doc: read.doc, base_version: read.version.number });
    expect(same.data).toMatchObject({ status: 'unchanged', version: read.version.number });
    const noop = await call(client, 'replace_in_dashboard', { name: 'sales', block: 'Summary', old_html: '<h2 class="title">', new_html: '<h2 class="title">' });
    expect(noop.data).toMatchObject({ status: 'unchanged', version: read.version.number });
    expect((await call(client, 'get_dashboard', { name: 'sales', version: 'draft' })).data.version.number).toBe(read.version.number);
  });

  it('lists the versions and reads an earlier one, for editors', async () => {
    const client = await connect(world.tokens.anaSpain);
    const history = await call(client, 'list_dashboard_versions', { name: 'sales', limit: 3 });
    expect(history.isError).toBe(false);
    expect(history.data.versions).toHaveLength(3);
    expect(history.data.versions[0].number).toBe(history.data.draft);
    expect(history.data.versions[0]).toHaveProperty('changes.changed');
    const first = await call(client, 'get_dashboard', { name: 'sales', version: 1 });
    expect(first.data.version).toMatchObject({ kind: 'history', number: 1 });
    expect(first.data.doc.html).toBe(sampleDashboard().html);
    expect(first.data.url).toBe('http://127.0.0.1:4000/d/sales?version=1');
    const beyond = await call(client, 'get_dashboard', { name: 'sales', version: history.data.draft + 1 });
    expect(beyond.isError).toBe(true);
  });

  it('keeps private drafts away from other people and teams', async () => {
    const viewer = await call(await connect(world.tokens.luisSpain), 'get_dashboard', { name: 'sales' });
    expect(viewer.text).toMatch(/no dashboard "sales" that you can see/);
    const otherTeam = await call(await connect(world.tokens.evaColombia), 'list_dashboards');
    expect(otherTeam.data.dashboards).toEqual([]);
    const taken = await call(await connect(world.tokens.luisSpain), 'save_dashboard', { name: 'sales', doc: sampleDashboard() });
    expect(taken.text).toMatch(/already used/);
  });
});

describe('token lifecycle', () => {
  it('stops working when revoked or when the person leaves the team', async () => {
    const extra = await createToken(world.db, { team: 'demo/colombia', email: 'eva@demo.com', name: 'temporary' });
    await call(await connect(extra.token), 'get_workspace');
    await revokeToken(world.db, extra.prefix);
    await expect(connect(extra.token)).rejects.toThrow();
    await removeMember(world.db, { team: 'demo/colombia', email: 'ana@demo.com' });
    await expect(connect(world.tokens.anaColombia)).rejects.toThrow();
  });
});
