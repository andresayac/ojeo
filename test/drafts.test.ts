import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import type { Db } from '../src/db.js';
import { Dashboards } from '../src/dashboards/service.js';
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
