import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAreaMember, createArea, createToken, createUser, removeMember, setMember } from '../src/admin.js';
import { authenticate, type Principal } from '../src/auth.js';
import { edits, seesPublished, type AccessFacts } from '../src/dashboards/access.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, sampleDashboard, type World } from './helpers.js';

/**
 * Who sees and edits a dashboard: private, area and team dashboards, access
 * granted to one person (which extends their role), editing kept to the people
 * listed, and who may change all that.
 *
 * Team demo/spain: Ana (lead), Luis (viewer), and here Marta (editor, in the
 * area marketing), Pablo (editor, not in it) and Rosa (viewer, in it).
 */

let world: World;
const who: Record<string, Principal> = {};
const boards = (name: string) => new Dashboards(world.services, who[name]!);

beforeAll(async () => {
  world = await buildWorld();
  await createArea(world.db, { team: 'demo/spain', name: 'Marketing', slug: 'marketing' });
  for (const [email, name, role] of [
    ['marta@demo.com', 'Marta', 'editor'],
    ['pablo@demo.com', 'Pablo', 'editor'],
    ['rosa@demo.com', 'Rosa', 'viewer'],
  ] as const) {
    await createUser(world.db, { email, name });
    await setMember(world.db, { team: 'demo/spain', email, role });
  }
  await addAreaMember(world.db, { team: 'demo/spain', area: 'marketing', email: 'marta@demo.com' });
  await addAreaMember(world.db, { team: 'demo/spain', area: 'marketing', email: 'rosa@demo.com' });
  for (const [key, email] of [
    ['ana', 'ana@demo.com'],
    ['luis', 'luis@demo.com'],
    ['marta', 'marta@demo.com'],
    ['pablo', 'pablo@demo.com'],
    ['rosa', 'rosa@demo.com'],
  ] as const) {
    who[key] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email })).token))!;
  }
  who['eva'] = (await authenticate(world.db, world.tokens.evaColombia))!;
  await new Workspace(world.services, who['ana']!).saveDataset(DATASET);
});
afterAll(async () => {
  await world?.db.close();
});

/** Can each person see the published version and edit the draft? */
async function reach(name: string) {
  const out: Record<string, string> = {};
  for (const person of ['ana', 'luis', 'marta', 'pablo', 'rosa']) {
    const list = await boards(person).list();
    const row = list.dashboards.find((d) => d.name === name);
    out[person] = !row ? '-' : row.can_edit ? 'edit' : 'view';
  }
  return out;
}

describe('the rules', () => {
  const f = (over: Partial<AccessFacts>): AccessFacts => ({ visibility: 'team', edit_policy: 'role', owner: false, role: 'viewer', in_area: false, grant: null, ...over });
  it('edit and see by role, visibility, area, grant and policy', () => {
    expect(edits(f({ role: 'editor' }))).toBe(true);
    expect(edits(f({ role: 'viewer' }))).toBe(false);
    expect(edits(f({ role: 'viewer', grant: 'edit' }))).toBe(true);
    expect(edits(f({ role: 'editor', edit_policy: 'listed' }))).toBe(false);
    expect(edits(f({ role: 'lead', edit_policy: 'listed' }))).toBe(true);
    expect(edits(f({ role: 'editor', visibility: 'area' }))).toBe(false);
    expect(edits(f({ role: 'editor', visibility: 'area', in_area: true }))).toBe(true);
    expect(edits(f({ role: 'lead', visibility: 'private' }))).toBe(false);
    expect(seesPublished(f({ visibility: 'area' }))).toBe(false);
    expect(seesPublished(f({ visibility: 'area', in_area: true }))).toBe(true);
    expect(seesPublished(f({ visibility: 'area', role: 'lead' }))).toBe(true);
    expect(seesPublished(f({ visibility: 'private', grant: 'view' }))).toBe(true);
  });
});

describe('area dashboards', () => {
  it('are for the members of their area and the team’s leads; its editors edit, others do not', async () => {
    const marta = boards('marta');
    const saved = await marta.save({ name: 'campaigns', doc: sampleDashboard(), area: 'marketing', source: 'web' });
    await marta.publish('campaigns', 'area', saved.version);
    expect(await reach('campaigns')).toEqual({ ana: 'edit', luis: '-', marta: 'edit', pablo: '-', rosa: 'view' });
    // The team's list shows it only to those who can see it.
    expect((await boards('rosa').list({ scope: 'team' })).dashboards.map((d) => d.name)).toContain('campaigns');
    expect((await boards('pablo').list({ scope: 'team' })).dashboards.map((d) => d.name)).not.toContain('campaigns');
    await expect(boards('pablo').get('campaigns')).rejects.toThrow(/no dashboard "campaigns"/);
  });

  it('need an area to be published for one', async () => {
    const pablo = boards('pablo');
    const saved = await pablo.save({ name: 'loose', doc: sampleDashboard(), source: 'web' });
    expect((await pablo.get('loose')).can_publish_area).toBe(false);
    await expect(pablo.publish('loose', 'area', saved.version)).rejects.toThrow(/in an area before/);
  });
});

describe('access granted to a person', () => {
  it('lets someone outside the area see it, and a viewer edit it without widening who sees it', async () => {
    const ana = boards('ana');
    let access = await ana.setAccess('campaigns', {
      grants: [
        { email: 'pablo@demo.com', can_edit: false },
        { email: 'luis@demo.com', can_edit: true },
      ],
    });
    expect(access.members.find((m) => m.email === 'pablo@demo.com')).toMatchObject({ grant: 'view', sees: true, edits: false });
    expect(access.members.find((m) => m.email === 'luis@demo.com')).toMatchObject({ role: 'viewer', grant: 'edit', sees: true, edits: true });
    expect(await reach('campaigns')).toEqual({ ana: 'edit', luis: 'edit', marta: 'edit', pablo: 'view', rosa: 'view' });
    // "Shared with me" lists what someone gave you access to, and only that.
    expect((await boards('pablo').list({ scope: 'shared' })).dashboards.map((d) => d.name)).toEqual(['campaigns']);
    expect((await boards('rosa').list({ scope: 'shared' })).dashboards).toEqual([]);
    // Luis saves drafts, but a viewer does not publish it for the team.
    const luis = boards('luis');
    const draft = await luis.save({ name: 'campaigns', doc: { ...sampleDashboard(), title: 'Campaigns by Luis' }, source: 'web', baseVersion: (await luis.get('campaigns', 'draft')).draft_version });
    expect(draft.version).toBeGreaterThan(1);
    await expect(luis.publish('campaigns', 'team', draft.version)).rejects.toThrow(/editor or lead role/);
    // Granting again replaces the list.
    access = await ana.setAccess('campaigns', { grants: [{ email: 'pablo@demo.com', can_edit: false }] });
    expect(access.members.filter((m) => m.grant).map((m) => m.email)).toEqual(['pablo@demo.com']);
    expect((await reach('campaigns')).luis).toBe('-');
  });

  it('only goes to members of the team, and the owner needs none', async () => {
    const ana = boards('ana');
    await expect(ana.setAccess('campaigns', { grants: [{ email: 'eva@demo.com', can_edit: true }] })).rejects.toThrow(/Not members of this team: eva@demo.com/);
    const access = await ana.setAccess('campaigns', { grants: [{ email: 'marta@demo.com', can_edit: false }] });
    expect(access.members.find((m) => m.email === 'marta@demo.com')).toMatchObject({ owner: true, grant: null, edits: true });
  });

  it('ends when the person leaves the team', async () => {
    await boards('ana').setAccess('campaigns', { grants: [{ email: 'pablo@demo.com', can_edit: true }] });
    await removeMember(world.db, { team: 'demo/spain', email: 'pablo@demo.com' });
    const rows = await world.db.query("SELECT 1 FROM dashboard_access g JOIN users u ON u.id = g.user_id WHERE u.email = 'pablo@demo.com'");
    expect(rows).toEqual([]);
    await setMember(world.db, { team: 'demo/spain', email: 'pablo@demo.com', role: 'editor' });
    expect((await reach('campaigns')).pablo).toBe('-');
  });
});

describe('editing only for the people listed', () => {
  it('keeps editors of a team dashboard out unless granted; leads still edit', async () => {
    const marta = boards('marta');
    const saved = await marta.save({ name: 'weekly', doc: sampleDashboard(), source: 'web' });
    await marta.publish('weekly', 'team', saved.version);
    expect(await reach('weekly')).toEqual({ ana: 'edit', luis: 'view', marta: 'edit', pablo: 'edit', rosa: 'view' });
    await boards('ana').setAccess('weekly', { editPolicy: 'listed', grants: [{ email: 'rosa@demo.com', can_edit: true }] });
    expect(await reach('weekly')).toEqual({ ana: 'edit', luis: 'view', marta: 'edit', pablo: 'view', rosa: 'edit' });
    await expect(boards('ana').setAccess('weekly', { editPolicy: 'nobody' })).rejects.toThrow(/role or listed/);
  });

  it('is changed only by the owner or a lead', async () => {
    await expect(boards('pablo').access('weekly')).rejects.toThrow(/Only the owner of "weekly" or a lead/);
    await expect(boards('rosa').setAccess('weekly', { editPolicy: 'role' })).rejects.toThrow(/Only the owner/);
    expect((await boards('marta').access('weekly')).edit_policy).toBe('listed');
  });

  it('of a private dashboard, only by its owner: a lead given access does not widen it', async () => {
    const pablo = boards('pablo');
    const saved = await pablo.save({ name: 'notes', doc: sampleDashboard(), source: 'web' });
    await pablo.publish('notes', 'private', saved.version);
    await pablo.setAccess('notes', { grants: [{ email: 'ana@demo.com', can_edit: false }] });
    expect((await boards('ana').get('notes')).can_share).toBe(false);
    await expect(boards('ana').setAccess('notes', { grants: [{ email: 'ana@demo.com', can_edit: true }] })).rejects.toThrow(/Only the owner/);
    expect(await reach('notes')).toEqual({ ana: 'view', luis: '-', marta: '-', pablo: 'edit', rosa: '-' });
  });
});

describe('the name of a dashboard by its id', () => {
  it('is given only to people who can see it', async () => {
    const id = (await world.db.query<{ id: string }>("SELECT id FROM dashboards WHERE slug = 'campaigns'"))[0]!.id;
    expect(await boards('rosa').nameIfVisible(id)).toBe('campaigns');
    expect(await boards('luis').nameIfVisible(id)).toBeNull();
    expect(await new Dashboards(world.services, who['eva']!).nameIfVisible(id)).toBeNull();
  });
});
