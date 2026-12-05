import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createToken, createUser, removeMember, setMember } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { wizardLines } from '../src/ai/create.js';
import { Dashboards } from '../src/dashboards/service.js';
import { TeamShares } from '../src/dashboards/team-shares.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * Sharing a dashboard with another team of the organization: with its data
 * (read-only, as whoever shared it) or as a template (a start for a dashboard
 * of the other team's own). Who may, what the other team reaches, and when it stops.
 *
 * demo/spain: Ana (lead), Luis (viewer), Marta (editor). demo/colombia: Eva (editor), Ana (viewer).
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
const who: Record<string, Principal> = {};
const shares = (name: string) => new TeamShares(world.services, who[name]!);
const boards = (name: string) => new Dashboards(world.services, who[name]!);
const lastAudit = async (action: string) =>
  (await world.db.query<{ target: string; details: Record<string, unknown> }>('SELECT target, details FROM audit_log WHERE action = $1 ORDER BY created_at DESC LIMIT 1', [action]))[0];

const req = async (method: string, path: string, body: unknown, cookie: string) => {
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
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers, cookie: set ? set.split(';')[0]! : cookie };
};
const signIn = async (email: string, team: string) => {
  const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
  await req('POST', '/api/me/team', { team }, cookie);
  return cookie;
};

let eva = '';
let luis = '';
let anaInSpain = '';
let id = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  await createUser(world.db, { email: 'marta@demo.com', name: 'Marta' });
  await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  who['marta'] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email: 'marta@demo.com' })).token))!;
  who['ana'] = (await authenticate(world.db, world.tokens.anaSpain))!;
  who['luis'] = (await authenticate(world.db, world.tokens.luisSpain))!;
  who['eva'] = (await authenticate(world.db, world.tokens.evaColombia))!;
  await new Workspace(world.services, who['ana']!).saveDataset(DATASET);
  await boards('marta').save({ name: 'sales', doc: sampleDashboard(), source: 'web' });
  eva = await signIn('eva@demo.com', 'demo/colombia');
  luis = await signIn('luis@demo.com', 'demo/spain');
  anaInSpain = await signIn('ana@demo.com', 'demo/spain');
});
afterAll(async () => {
  await world?.db.close();
});

describe('sharing with another team', () => {
  it('is for whoever may share a dashboard published for the team or an area, with the other teams of the organization', async () => {
    const before = await shares('marta').forDashboard('sales');
    expect(before).toMatchObject({ can_share: false, published: false, teams: [{ ref: 'demo/colombia', name: 'Colombia' }], shares: [] });
    await expect(shares('marta').share('sales', { team: 'demo/colombia', mode: 'data' })).rejects.toThrow(/Publish "sales" first/);
    await boards('marta').publish('sales', 'private', 1);
    await expect(shares('marta').share('sales', { team: 'demo/colombia', mode: 'data' })).rejects.toThrow(/published for you only/);
    await boards('marta').publish('sales', 'team', 1);
    await expect(shares('luis').forDashboard('sales')).rejects.toThrow(/Only the owner of "sales" or a lead/);
    await expect(shares('marta').share('sales', { team: 'demo/colombia', mode: 'copy' })).rejects.toThrow(/mode must be/);
    await expect(shares('marta').share('sales', { team: 'demo/spain', mode: 'data' })).rejects.toThrow(/no other team "demo\/spain"/);
    await expect(shares('marta').share('sales', { team: 'acme/spain', mode: 'data' })).rejects.toThrow(/no other team/);

    const after = await shares('marta').share('sales', { team: 'demo/colombia', mode: 'data' });
    expect(after).toMatchObject({ can_share: true, shares: [{ team: 'demo/colombia', team_name: 'Colombia', mode: 'data', shared_by: 'Marta', working: true }] });
    expect(await lastAudit('dashboard.team_share')).toEqual({ target: 'sales', details: { team: 'demo/colombia', mode: 'data' } });
  });

  it('with its data: the other team opens the published version as whoever shared it sees it, and nothing else', async () => {
    const received = await shares('eva').received();
    expect(received).toEqual([{ id: expect.any(String), title: 'Sales', team: 'Spain', mode: 'data', shared_by: 'Marta', shared_at: expect.any(String) }]);
    id = received[0]!.id;
    expect((await req('GET', '/api/team-shares', undefined, eva)).json.shares).toHaveLength(1);

    const page = await req('GET', `/api/team-shares/${id}`, undefined, eva);
    expect(page.status).toBe(200);
    expect(page.json).toMatchObject({ title: 'Sales', team: 'Spain', doc: { data: { sales: { label: 'sales' } } } });
    // Not which dataset or query is behind it.
    expect(page.text).not.toContain('sales_by_campaign');
    const data = await req('GET', `/api/team-shares/${id}/data?period=last_7_days`, undefined, eva);
    expect(data.status).toBe(200);
    expect(data.json.data.sales.rows.length).toBeGreaterThan(0);
    const csv = await req('GET', `/api/team-shares/${id}/csv/sales?period=last_7_days`, undefined, eva);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');

    // Only members of the team it was shared with, whichever of their teams they work in.
    expect((await req('GET', `/api/team-shares/${id}`, undefined, luis)).status).toBe(404);
    expect((await req('GET', `/api/team-shares/${id}`, undefined, anaInSpain)).status).toBe(200);
    expect((await req('GET', `/api/team-shares/${id}`, undefined, '')).status).toBe(401);
    // The rest of the other team stays out of reach.
    expect((await req('GET', '/api/dashboards/sales', undefined, eva)).status).toBe(404);
    expect((await req('GET', `/api/team-shares/not-an-id`, undefined, eva)).status).toBe(404);
  });

  it('stops while it may not be shared: made private, or whoever shared it gone from the team', async () => {
    await boards('marta').publish('sales', 'private', 1);
    expect(await shares('eva').received()).toEqual([]);
    expect((await req('GET', `/api/team-shares/${id}/data`, undefined, eva)).status).toBe(404);
    expect((await shares('marta').forDashboard('sales')).shares[0]).toMatchObject({ working: false });
    await boards('marta').publish('sales', 'team', 1);
    expect(await shares('eva').received()).toHaveLength(1);

    await removeMember(world.db, { team: 'demo/spain', email: 'marta@demo.com' });
    expect((await req('GET', `/api/team-shares/${id}`, undefined, eva)).status).toBe(404);
    await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
    expect((await req('GET', `/api/team-shares/${id}`, undefined, eva)).status).toBe(200);
  });

  it('is revoked by anyone who may share it, and the log says so', async () => {
    const left = await shares('ana').unshare('sales', 'demo/colombia');
    expect(left.shares).toEqual([]);
    expect(await lastAudit('dashboard.team_unshare')).toEqual({ target: 'sales', details: { team: 'demo/colombia' } });
    expect((await req('GET', `/api/team-shares/${id}`, undefined, eva)).status).toBe(404);
    await expect(shares('ana').unshare('sales', 'demo/colombia')).rejects.toThrow(/not shared with Colombia/);
  });

  it('as a template: the other team starts a dashboard of its own from it, with no data of the first', async () => {
    await shares('marta').share('sales', { team: 'demo/colombia', mode: 'template' });
    const [shared] = await shares('eva').received();
    expect(shared).toMatchObject({ title: 'Sales', team: 'Spain', mode: 'template' });
    // A template is not a way into the data.
    expect((await req('GET', `/api/team-shares/${shared!.id}/data`, undefined, eva)).status).toBe(404);

    const template = await shares('eva').template(shared!.id);
    expect(template).toMatchObject({ title: 'Sales', team: 'Spain', shared_by: 'Marta', doc: { title: 'Sales', filters: [{ name: 'period' }] } });
    expect(template.doc.html).toContain('<pt-kpi');
    expect(template.doc.data).toEqual({ sales: { label: 'sales', holds: DATASET.description, columns: expect.any(Array) } });
    const text = JSON.stringify(template);
    expect(text).not.toContain('sales_by_campaign');
    expect(text).not.toContain('SELECT');
    // Only for the team it is shared with, in the team the person works in.
    await expect(shares('ana').template(shared!.id)).rejects.toThrow(/not available/);

    const options = await req('GET', '/api/create/options', undefined, eva);
    expect(options.json.shared_templates).toEqual([{ id: shared!.id, title: 'Sales', team: 'Spain' }]);
    const lines = wizardLines({ phase: 'plan', start: 'template', canSaveDatasets: true, template: { shared: shared!.id, title: 'Sales', team: 'Spain' } });
    expect(lines.join('\n')).toContain(`get_shared_template (id "${shared!.id}")`);
  });
});
