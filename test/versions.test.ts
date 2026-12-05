import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { createConnection, deleteConnection } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { deleteDataset, setCertified, teamDatasets } from '../src/catalog.js';
import { SecretBox } from '../src/crypto.js';
import type { Db } from '../src/db.js';
import { diffDashboards } from '../src/dashboards/diff.js';
import { Dashboards } from '../src/dashboards/service.js';
import type { DashboardDoc } from '../src/dashboards/validate.js';
import { importTable } from '../src/imports.js';
import { migrate } from '../src/migrations.js';
import { createShareLink } from '../src/shares.js';
import { pinOf, Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * Dataset versions: a published dashboard (and its share links) reads the
 * dataset versions it was published with until a person publishes it again,
 * and the version history stores what each version changed.
 */

const ORIGIN = 'http://localhost';
/** The same dataset with a second and a third query; rows say which one ran (see tagRows). */
const V2 = `SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} AND campaign != 'v2' GROUP BY campaign`;
const V3 = `SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} AND campaign != 'v3' GROUP BY campaign`;

/** Database rows that say which query made them: 'v2' or 'v3' when the query names it, else 'v1'. */
function tagRows(world: World) {
  const original = world.services.pool.get.bind(world.services.pool);
  world.services.pool.get = (conn) => {
    const connector = original(conn);
    if (conn.kind !== 'clickhouse') return connector;
    return {
      ...connector,
      query: async (sql, options) => ({ ...(await connector.query(sql, options)), rows: [[/'(v\d)'/.exec(sql)?.[1] ?? 'v1', 1]] }),
    };
  };
}

/** Which query a data source ran, from its rows. */
const ran = (r: { rows: unknown[][] } | { error: string } | undefined) => (r && 'rows' in r ? r.rows[0]?.[0] : r);

const signIn = async (app: Hono, email: string) => {
  const post = (path: string, body: unknown, cookie = '') =>
    app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { host: 'localhost', origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const cookie = (await post('/api/auth/login', { email, password: PASSWORD })).headers.get('set-cookie')!.split(';')[0]!;
  await post('/api/me/team', { team: 'demo/spain' }, cookie);
  return cookie;
};

describe('saving a dataset', () => {
  let world: World;
  let ana: Principal;
  const ws = () => new Workspace(world.services, ana);
  const versions = async (name: string) =>
    world.db.query<{ version: number; sql: string; parameters: unknown[]; created_by: string | null }>(
      'SELECT v.version, v.sql, v.parameters, v.created_by FROM dataset_versions v JOIN datasets d ON d.id = v.dataset_id WHERE d.name = $1 ORDER BY v.version',
      [name],
    );

  beforeAll(async () => {
    world = await buildWorld();
    ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('adds a version for a new query or new parameters, and none for the same query', async () => {
    expect(await ws().saveDataset(DATASET)).toMatchObject({ status: 'created', version: 1 });
    expect(await ws().saveDataset({ ...DATASET, description: 'Only the description changes.' })).toMatchObject({ status: 'updated', version: 1 });
    expect(await ws().saveDataset({ ...DATASET, sql: V2 })).toMatchObject({ status: 'updated', version: 2 });
    const parameters = [{ name: 'from', type: 'date' as const, default: '2026-01-01' }];
    expect(await ws().saveDataset({ ...DATASET, sql: V2, parameters })).toMatchObject({ version: 3 });
    // The database stores the parameters with their keys in its own order: still the same query.
    expect(await ws().saveDataset({ ...DATASET, sql: V2, parameters: [{ default: '2026-01-01', type: 'date', name: 'from' }] })).toMatchObject({ version: 3 });
    const saved = await versions(DATASET.name);
    expect(saved.map((v) => [v.version, v.sql])).toEqual([
      [1, DATASET.sql],
      [2, V2],
      [3, V2],
    ]);
    expect(saved[2]!.parameters).toEqual(parameters);
    expect(saved.every((v) => v.created_by === ana.userId)).toBe(true);
    // The dataset row is the latest version.
    const row = (await world.db.query<{ version: number; sql: string }>('SELECT version, sql FROM datasets WHERE name = $1', [DATASET.name]))[0]!;
    expect(row).toEqual({ version: 3, sql: V2 });
    expect((await ws().listDatasets({ name: DATASET.name })).datasets[0]).toMatchObject({ version: 3, sql: V2 });
    expect((await teamDatasets(world.db, ana.teamId)).find((d) => d.name === DATASET.name)).toMatchObject({ version: 3 });
  });

  it('keeps the certification on the same query and clears it with a new version', async () => {
    await setCertified(world.db, ana.teamId, DATASET.name, ana.userId);
    expect(await ws().saveDataset({ ...DATASET, sql: V2, parameters: [{ name: 'from', type: 'date', default: '2026-01-01' }] })).toMatchObject({ version: 3, certified: true });
    const changed = await ws().saveDataset({ ...DATASET, sql: V3 });
    expect(changed).toMatchObject({ version: 4, certified: false });
    expect(changed.note).toMatch(/removed the certification/);
  });

  it('runs the latest version for the assistant', async () => {
    world.calls.length = 0;
    await ws().runDataset({ name: DATASET.name });
    expect(world.calls[0]!.sql).toContain("'v3'");
  });
});

describe('a published dashboard and the datasets it reads', () => {
  let world: World;
  let app: Hono;
  let ana: Principal;
  let token = '';
  const ws = () => new Workspace(world.services, ana);
  const boards = () => new Dashboards(world.services, ana);
  const doc = { ...sampleDashboard(), drill: { orders: { dataset: DATASET.name, params: { from: '{{filters.period.from}}' }, inputs: [] } } };
  const shared = async (path: string) => {
    const res = await app.request(`${ORIGIN}/api/shared/${token}${path}`, { headers: { host: 'localhost' } });
    return (await res.json()) as { data: Record<string, { rows: unknown[][] }>; rows: unknown[][] };
  };
  const pins = async (slug: string) =>
    (
      await world.db.query<{ version: number; dataset_pins: unknown }>(
        'SELECT v.version, v.dataset_pins FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE d.slug = $1 ORDER BY v.version',
        [slug],
      )
    ).map((r) => [r.version, r.dataset_pins]);
  const datasetId = async (name: string) => (await world.db.query<{ id: string }>('SELECT id FROM datasets WHERE name = $1', [name]))[0]!.id;

  beforeAll(async () => {
    world = await buildWorld();
    tagRows(world);
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await ws().saveDataset(DATASET);
    await boards().save({ name: 'sales', doc, source: 'mcp' });
    await boards().publish('sales', 'team', 1);
    const id = (await world.db.query<{ id: string }>("SELECT id FROM dashboards WHERE slug = 'sales'"))[0]!.id;
    token = (await createShareLink(world.db, ana, id, { expiresDays: 30 })).token;
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('records the dataset versions it was published with', async () => {
    expect(await pins('sales')).toEqual([[1, { [DATASET.name]: { id: await datasetId(DATASET.name), version: 1 } }]]);
  });

  it('keeps showing the old query, also through a share link, until it is published again', async () => {
    const saved = await ws().saveDataset({ ...DATASET, sql: V2 });
    expect(saved).toMatchObject({ version: 2 });
    expect(saved.note).toMatch(/the published dashboards "Sales" keep showing the version they were published with/);

    // People who open the published page, its CSV, its detail lists and its share link see version 1.
    expect(ran((await boards().data('sales', 'published', {})).data['sales'])).toBe('v1');
    expect(ran(await boards().sourceRows('sales', 'published', {}, 'sales'))).toBe('v1');
    expect(ran(await boards().drill('sales', 'published', {}, 'orders', {}))).toBe('v1');
    expect(ran((await shared('/data')).data['sales'])).toBe('v1');
    expect(ran(await shared('/drill/orders'))).toBe('v1');
    // Viewers too: the published version is what they get by default.
    const luis = new Dashboards(world.services, (await authenticate(world.db, world.tokens.luisSpain))!);
    expect(ran((await luis.data('sales', undefined, {})).data['sales'])).toBe('v1');
    // The draft, and earlier versions viewed by editors, read the latest version.
    expect(ran((await boards().data('sales', 'draft', {})).data['sales'])).toBe('v2');
    expect(ran((await boards().data('sales', 1, {})).data['sales'])).toBe('v2');
    expect(ran(await boards().drill('sales', 'draft', {}, 'orders', {}))).toBe('v2');
    // Where a figure comes from: the query of the version that runs.
    expect(await boards().sourceInfo('sales', 'published', 'sales')).toMatchObject({ dataset_version: 1, sql: DATASET.sql });
    expect(await boards().sourceInfo('sales', 'draft', 'sales')).toMatchObject({ dataset_version: 2, sql: V2 });

    // Publishing again, even the same draft, moves the published page to the latest version.
    await boards().publish('sales', 'team', 1);
    expect(await pins('sales')).toEqual([[1, { [DATASET.name]: { id: await datasetId(DATASET.name), version: 2 } }]]);
    expect(ran((await boards().data('sales', 'published', {})).data['sales'])).toBe('v2');
    expect(ran((await shared('/data')).data['sales'])).toBe('v2');
    expect(ran(await shared('/drill/orders'))).toBe('v2');
    // Nothing is left to tell the person.
    expect(await ws().saveDataset({ ...DATASET, sql: V2, description: 'Same query.' })).not.toHaveProperty('note');
  });

  it('pins a new published version to the versions of the datasets it reads then', async () => {
    await ws().saveDataset({ ...DATASET, name: 'other_sales' });
    await boards().save({ name: 'sales', doc: { ...doc, data: { sales: { dataset: 'other_sales', params: { from: '{{filters.period.from}}' } } } }, source: 'web', baseVersion: 1 });
    await boards().publish('sales', 'team', 2);
    const id = await datasetId(DATASET.name);
    expect(await pins('sales')).toEqual([
      // The version published before keeps what it was published with; only the published one counts.
      [1, { [DATASET.name]: { id, version: 2 } }],
      // The detail list still reads sales_by_campaign.
      [2, { [DATASET.name]: { id, version: 2 }, other_sales: { id: await datasetId('other_sales'), version: 1 } }],
    ]);
  });

  it('never serves one version of a dataset with the rows of another from the cache', async () => {
    await ws().saveDataset({ ...DATASET, name: 'cached' });
    await boards().save({ name: 'cache', doc: sampleDashboard('cached'), source: 'web' });
    await boards().publish('cache', 'team', 1);
    await ws().saveDataset({ ...DATASET, name: 'cached', sql: V2 });
    world.calls.length = 0;
    const published = async () => ran((await boards().data('cache', 'published', {})).data['sales']);
    const draft = async () => ran((await boards().data('cache', 'draft', {})).data['sales']);
    expect(await published()).toBe('v1');
    expect(await draft()).toBe('v2');
    expect(world.calls).toHaveLength(2);
    // Each version's rows are reused for that version only.
    expect(await published()).toBe('v1');
    expect(await draft()).toBe('v2');
    expect(world.calls).toHaveLength(2);
    // Published again, the page reads version 2, whose rows are already there.
    await boards().publish('cache', 'team', 1);
    expect(await published()).toBe('v2');
    expect(world.calls).toHaveLength(2);
    // A third version runs for the draft; the published page stays on version 2.
    await ws().saveDataset({ ...DATASET, name: 'cached', sql: V3 });
    world.calls.length = 0;
    expect(await draft()).toBe('v3');
    expect(await published()).toBe('v2');
    expect(world.calls).toHaveLength(1);
    // A description change is not a new version and keeps the rows.
    await ws().saveDataset({ ...DATASET, name: 'cached', sql: V3, description: 'Reworded.' });
    world.calls.length = 0;
    expect(await draft()).toBe('v3');
    expect(world.calls).toHaveLength(0);
  });

  it('shows "certified" only for the version a lead certified: the latest', async () => {
    await ws().saveDataset({ ...DATASET, name: 'checked' });
    await boards().save({ name: 'checked', doc: sampleDashboard('checked'), source: 'web' });
    await boards().publish('checked', 'team', 1);
    await setCertified(world.db, ana.teamId, 'checked', ana.userId);
    const info = (kind: 'draft' | 'published') => boards().sourceInfo('checked', kind, 'sales');
    expect(await info('published')).toMatchObject({ certified: true, certified_by: 'Ana', dataset_version: 1 });
    await ws().saveDataset({ ...DATASET, name: 'checked', sql: V2 });
    expect(await info('published')).toMatchObject({ certified: false, certified_by: null });
    // A lead certifies version 2: the draft reads it, the published page still reads version 1.
    await setCertified(world.db, ana.teamId, 'checked', ana.userId);
    expect(await info('draft')).toMatchObject({ certified: true, dataset_version: 2 });
    expect(await info('published')).toMatchObject({ certified: false, dataset_version: 1 });
    await boards().publish('checked', 'team', 1);
    expect(await info('published')).toMatchObject({ certified: true, dataset_version: 2 });
  });

  it('refuses to delete a dataset that a published dashboard was published with', async () => {
    await ws().saveDataset({ ...DATASET, name: 'old_rule' });
    await ws().saveDataset({ ...DATASET, name: 'new_rule' });
    await boards().save({ name: 'rules', doc: sampleDashboard('old_rule'), source: 'web' });
    await boards().publish('rules', 'team', 1);
    await ws().saveDataset({ ...DATASET, name: 'old_rule', sql: V2 });
    // The draft moves to another dataset; the published page still reads version 1 of old_rule.
    await boards().save({ name: 'rules', doc: sampleDashboard('new_rule'), source: 'web', baseVersion: 1 });
    await expect(deleteDataset(world.db, ana.teamId, 'old_rule')).rejects.toMatchObject({ code: 'dataset.in_use', params: { p1: 'old_rule' } });
    // The pins count on their own, whatever the published page names.
    await world.db.query(
      "UPDATE dashboard_versions v SET doc = jsonb_set(v.doc, '{data,sales,dataset}', '\"new_rule\"') FROM dashboards d WHERE d.id = v.dashboard_id AND d.slug = 'rules' AND v.version = 1",
    );
    await expect(deleteDataset(world.db, ana.teamId, 'old_rule')).rejects.toMatchObject({ code: 'dataset.in_use' });
    // Published again, the page reads new_rule only: old_rule and its versions can go.
    await boards().publish('rules', 'team', 2);
    await deleteDataset(world.db, ana.teamId, 'old_rule');
    expect(await world.db.query("SELECT 1 FROM datasets WHERE name = 'old_rule'")).toEqual([]);
    expect(
      await world.db.query("SELECT 1 FROM dataset_versions v WHERE NOT EXISTS (SELECT 1 FROM datasets d WHERE d.id = v.dataset_id)"),
    ).toEqual([]);
  });

  it('keeps a connection that a published dashboard still reads through an older version', async () => {
    await createConnection(world.db, new SecretBox(randomBytes(32)), {
      kind: 'clickhouse',
      url: 'http://ch-old.local:8123',
      team: 'demo/spain',
      name: 'old',
      username: 'reader',
      password: 'unused',
      databases: ['sales_es'],
    });
    const old = (await world.db.query<{ id: string }>("SELECT c.id FROM connections c JOIN teams t ON t.id = c.team_id WHERE t.slug = 'spain' AND c.name = 'old'"))[0]!.id;
    await ws().saveDataset({ ...DATASET, name: 'moved', connection: 'replica' });
    await boards().save({ name: 'moved', doc: sampleDashboard('moved'), source: 'web' });
    await boards().publish('moved', 'team', 1);
    await ws().saveDataset({ ...DATASET, name: 'moved', sql: V2, connection: 'replica' });
    // Version 1 read the old connection (it moved to "replica" in version 2).
    await world.db.query("UPDATE dataset_versions SET connection_id = $1 WHERE version = 1 AND dataset_id = (SELECT id FROM datasets WHERE name = 'moved')", [old]);
    await expect(deleteConnection(world.db, { team: 'demo/spain', name: 'old' })).rejects.toMatchObject({ code: 'connection.in_use', params: { p1: 1, p2: 'moved' } });
    await boards().publish('moved', 'team', 1);
    await deleteConnection(world.db, { team: 'demo/spain', name: 'old' });
    // The version nobody reads any more forgets the connection.
    const v1 = await world.db.query<{ connection_id: string | null }>(
      "SELECT connection_id FROM dataset_versions WHERE version = 1 AND dataset_id = (SELECT id FROM datasets WHERE name = 'moved')",
    );
    expect(v1).toEqual([{ connection_id: null }]);
  });

  it('reads pins only from the page itself', () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect(pinOf({ sales: { id, version: 2 } }, 'sales')).toEqual({ id, version: 2 });
    expect(pinOf({}, 'constructor')).toBeUndefined();
    expect(pinOf(null, 'sales')).toBeUndefined();
    expect(pinOf({ sales: { id: 'x', version: 2 } }, 'sales')).toBeUndefined();
    expect(pinOf({ sales: { id, version: '2' } } as never, 'sales')).toBeUndefined();
  });
});

describe('an imported table that a published dashboard reads', () => {
  let world: World;
  let app: Hono;

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('cannot be deleted while a pinned older version reads it', async () => {
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    const rows = [
      ['Lamp', '3'],
      ['Desk', '5'],
    ];
    let connection = '';
    for (const table of ['stock_old', 'stock_new']) {
      connection = (await importTable(world.db, world.files, world.services.pool, ana, { table, fileName: `${table}.csv`, header: ['product', 'units'], rows, commaDecimals: false, replace: false })).connection;
    }
    const ws = new Workspace(world.services, ana);
    const boards = new Dashboards(world.services, ana);
    const stock = (table: string) => ({ name: 'stock_sales', connection, sql: `SELECT product AS campaign, sum(units) AS sales FROM ${table} GROUP BY product` });
    await ws.saveDataset(stock('stock_old'));
    await boards.save({ name: 'stock', doc: { ...sampleDashboard('stock_sales'), data: { sales: { dataset: 'stock_sales' } } }, source: 'web' });
    await boards.publish('stock', 'team', 1);
    await ws.saveDataset(stock('stock_new'));

    const cookie = await signIn(app, 'ana@demo.com');
    const remove = async (table: string) => {
      const res = await app.request(`${ORIGIN}/api/files/${table}`, { method: 'DELETE', headers: { host: 'localhost', origin: ORIGIN, cookie } });
      return { status: res.status, json: (await res.json()) as { code?: string } };
    };
    expect(await remove('stock_old')).toMatchObject({ status: 400, json: { code: 'import.in_use' } });
    await boards.publish('stock', 'team', 1);
    expect((await remove('stock_old')).status).toBe(200);
  });
});

describe('migration 19 on an existing installation', () => {
  let world: World;
  afterAll(async () => {
    await world?.db.close();
  });

  it('gives every dataset version 1 and pins published dashboards to it', async () => {
    world = await buildWorld();
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    const ws = new Workspace(world.services, ana);
    const boards = new Dashboards(world.services, ana);
    await ws.saveDataset(DATASET);
    await ws.saveDataset({ ...DATASET, name: 'details' });
    await ws.saveDataset({ ...DATASET, name: 'unused' });
    const doc = { ...sampleDashboard(), drill: { orders: { dataset: 'details', params: { from: '{{filters.period.from}}' }, inputs: [] } } };
    await boards.save({ name: 'sales', doc, source: 'mcp' });
    await boards.publish('sales', 'team', 1);
    await boards.save({ name: 'sales', doc: { ...doc, title: 'Draft' }, source: 'mcp', baseVersion: 1 });
    await boards.save({ name: 'draft-only', doc: sampleDashboard('unused'), source: 'mcp' });
    // A query changed before versions existed: the backfill takes the current one.
    await ws.saveDataset({ ...DATASET, sql: V2 });

    // The database as version 18 left it.
    await world.db.exec(`
      DROP TABLE dataset_versions CASCADE;
      ALTER TABLE datasets DROP COLUMN version CASCADE;
      ALTER TABLE dashboard_versions DROP COLUMN dataset_pins CASCADE;
      ALTER TABLE dashboard_versions DROP COLUMN changes CASCADE;
      DELETE FROM schema_migrations WHERE version = 19;
    `);
    await migrate(world.db);

    const versions = await world.db.query<{ name: string; version: number; sql: string; latest: number }>(
      'SELECT d.name, v.version, v.sql, d.version AS latest FROM dataset_versions v JOIN datasets d ON d.id = v.dataset_id ORDER BY d.name',
    );
    expect(versions).toEqual([
      { name: 'details', version: 1, sql: DATASET.sql, latest: 1 },
      { name: DATASET.name, version: 1, sql: V2, latest: 1 },
      { name: 'unused', version: 1, sql: DATASET.sql, latest: 1 },
    ]);
    const ids = Object.fromEntries((await world.db.query<{ name: string; id: string }>('SELECT name, id FROM datasets')).map((r) => [r.name, r.id]));
    const pins = await world.db.query<{ slug: string; version: number; dataset_pins: unknown; changes: unknown }>(
      'SELECT d.slug, v.version, v.dataset_pins, v.changes FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id ORDER BY d.slug, v.version',
    );
    expect(pins).toEqual([
      { slug: 'draft-only', version: 1, dataset_pins: null, changes: null },
      { slug: 'sales', version: 1, dataset_pins: { [DATASET.name]: { id: ids[DATASET.name], version: 1 }, details: { id: ids['details'], version: 1 } }, changes: null },
      { slug: 'sales', version: 2, dataset_pins: null, changes: null },
    ]);

    // It all keeps working: the published page reads version 1, a new query is version 2.
    expect((await boards.sourceInfo('sales', 'published', 'sales')).sql).toBe(V2);
    expect(await ws.saveDataset({ ...DATASET, sql: V3 })).toMatchObject({ version: 2 });
    expect((await boards.sourceInfo('sales', 'published', 'sales')).sql).toBe(V2);
    expect((await boards.history('sales')).versions.map((v) => v.changes)).toEqual([
      { added: [], changed: [], removed: [], settings: true },
      { added: ['Summary', 'By campaign', 'Detail'], changed: [], removed: [], settings: false },
    ]);
  });
});

describe('the history of a dashboard', () => {
  let world: World;
  let ana: Principal;
  const boards = (db?: Db) => new Dashboards(db ? { ...world.services, db } : world.services, ana);

  /** The database, noting every statement it runs, also inside transactions. */
  const counting = (db: Db, seen: string[]): Db => ({
    kind: db.kind,
    query: <T,>(sql: string, params?: unknown[]) => {
      seen.push(sql);
      return db.query<T>(sql, params);
    },
    exec: (sql: string) => db.exec(sql),
    transaction: <T,>(fn: (tx: Db) => Promise<T>) => db.transaction((tx) => fn(counting(tx, seen))),
    close: () => db.close(),
  });
  /** Statements that read whole pages. */
  const pageReads = (seen: string[]) => seen.filter((sql) => /^\s*SELECT\b/i.test(sql) && /\bdoc\b/.test(sql));
  const history = async (name: string, limit?: number) => {
    const seen: string[] = [];
    const h = await boards(counting(world.db, seen)).history(name, limit);
    return { changes: h.versions.map((v) => [v.number, v.changes] as const), pageReads: pageReads(seen).length };
  };
  /** What the history listed before changes were stored: each page compared with the one before it. */
  const expected = async (name: string) => {
    const docs = await world.db.query<{ version: number; doc: DashboardDoc }>(
      'SELECT v.version, v.doc FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE d.slug = $1 ORDER BY v.version',
      [name],
    );
    return docs.map((r, i) => [r.version, diffDashboards(i ? docs[i - 1]!.doc : null, r.doc)] as const).reverse();
  };

  beforeAll(async () => {
    world = await buildWorld();
    ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset(DATASET);
    const b = boards();
    await b.save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    await b.save({ name: 'sales', doc: { ...sampleDashboard(), title: 'Sales by campaign' }, source: 'web', baseVersion: 1 });
    await b.editBlock({ name: 'sales', action: 'remove', block: 'Detail', source: 'mcp', baseVersion: 2 });
    await b.touch('sales', { op: 'width', block: 'By campaign', width: 'full' }, 3, 'copy');
    await b.revert('sales', 1, 4);
    await b.editBlock({ name: 'sales', action: 'insert_after', block: 'Summary', html: '<section data-block="Notes"><p>Read me.</p></section>', source: 'ai', baseVersion: 5 });
    await b.publish('sales', 'team', 6);
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('lists what each version changed without reading any page', async () => {
    const h = await history('sales');
    expect(h.pageReads).toBe(0);
    expect(h.changes).toEqual(await expected('sales'));
    expect(h.changes).toEqual([
      [6, { added: ['Notes'], changed: [], removed: [], settings: false }],
      [5, { added: ['Detail'], changed: ['By campaign'], removed: [], settings: true }],
      [4, { added: [], changed: ['By campaign'], removed: [], settings: false }],
      [3, { added: [], changed: [], removed: ['Detail'], settings: false }],
      [2, { added: [], changed: [], removed: [], settings: true }],
      [1, { added: ['Summary', 'By campaign', 'Detail'], changed: [], removed: [], settings: false }],
    ]);
    // Publishing changes no page.
    const shape = await boards().history('sales', 2);
    expect(shape).toMatchObject({ draft: 6, published: 6, versions: [{ number: 6, author: 'Ana', source: 'ai' }, { number: 5, source: 'web' }] });
  });

  it('works out the changes of versions saved before they were stored, once', async () => {
    const all = await expected('sales');
    await world.db.query("UPDATE dashboard_versions SET changes = NULL WHERE dashboard_id = (SELECT id FROM dashboards WHERE slug = 'sales') AND version <= 3");
    // Only the versions listed are worked out: version 3, from its page and version 2's, in one read.
    const recent = await history('sales', 4);
    expect(recent).toEqual({ changes: all.slice(0, 4), pageReads: 1 });
    const stillMissing = await world.db.query<{ version: number }>(
      "SELECT version FROM dashboard_versions WHERE changes IS NULL AND dashboard_id = (SELECT id FROM dashboards WHERE slug = 'sales') ORDER BY version",
    );
    expect(stillMissing.map((r) => r.version)).toEqual([1, 2]);
    expect(await history('sales')).toEqual({ changes: all, pageReads: 1 });
    expect(await history('sales')).toEqual({ changes: all, pageReads: 0 });
  });

  it('compares a save with the version just before it, even one saved after it read the draft', async () => {
    const current = await boards().get('sales', 'draft');
    // Someone adds a block between this save's read and its write (no base_version, as Claude over MCP may do).
    let fired = false;
    const racing: Db = {
      kind: world.db.kind,
      query:<T,>(sql: string, params?: unknown[]) => world.db.query<T>(sql, params),
      exec: (sql: string) => world.db.exec(sql),
      close: () => world.db.close(),
      async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
        if (!fired) {
          fired = true;
          await boards().editBlock({ name: 'sales', action: 'insert_after', block: 'Summary', html: '<section data-block="Extra"><p>x</p></section>', source: 'web' });
        }
        return world.db.transaction(fn);
      },
    };
    const saved = await boards(racing).save({ name: 'sales', doc: { ...current.doc, title: 'Mine' }, source: 'mcp' });
    expect(saved.version).toBe(current.version.number + 2);
    const h = await history('sales', 2);
    expect(h.changes).toEqual([
      [current.version.number + 2, { added: [], changed: [], removed: ['Extra'], settings: true }],
      [current.version.number + 1, { added: ['Extra'], changed: [], removed: [], settings: false }],
    ]);
    expect(h.changes).toEqual((await expected('sales')).slice(0, 2));
  });
});
