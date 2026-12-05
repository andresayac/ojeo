import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { setMember } from '../src/admin.js';
import { mentionedFiles } from '../src/guide-text.js';
import { GUIDE_ADMIN_MATCHES, searchWords } from '../src/guides.js';
import { GUIDE_READ, guideReadMode } from '../src/shared/skill.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * What the guide reader in the administration asks of the server: each file
 * with how the assistant reads it and whether anything mentions it, and a
 * search of one guide with more matches than the assistant gets.
 */

describe('which files of a guide something mentions', () => {
  const files = (paths: Record<string, string>) => Object.entries(paths).map(([path, body]) => ({ path, body }));

  it('counts a path or a file name named by the instructions or another file, not by the file itself', () => {
    const found = mentionedFiles('Start with `references/sales-rules.md`, then read ./refunds.md.', files({
      'references/sales-rules.md': '# Sales rules\nSee ../sql/orders.sql for the query.',
      'references/refunds.md': '# Refunds',
      'sql/orders.sql': '-- Orders',
      'notes/self.md': '# Self\nThis is notes/self.md, named only here.',
      'notes/old-rules.md': '# Old',
    }));
    expect([...found].sort()).toEqual(['references/refunds.md', 'references/sales-rules.md', 'sql/orders.sql']);
  });

  it('reads whole names: a name inside another one, or a word, does not count', () => {
    const found = mentionedFiles('Read sales-rules.md first. Write the sql by hand. The README.md. is long...', files({
      'rules.md': '# Rules',
      'sales-rules.md': '# Sales rules',
      'sql/funnel.sql': '-- Funnel',
      'README.md': '# Read me',
    }));
    // "rules.md" is only part of "sales-rules.md"; "sql" is a word, not the folder "sql/"; a full stop ends a sentence.
    expect([...found].sort()).toEqual(['README.md', 'sales-rules.md']);
  });

  it('counts the folder a file is in, with its slash or with more than one part, but not a folder further up', () => {
    const many = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`model/columns/col-${i}.md`, `# Column ${i}`]));
    const all = files({ ...many, 'model/deep/inner/x.md': '# x', 'model/overview.md': '# Overview', 'sql/a.sql': '-- a' });
    expect([...mentionedFiles('Column notes: model/columns. The model/ folder has more.', all)].sort()).toEqual([
      'model/columns/col-0.md',
      'model/columns/col-1.md',
      'model/columns/col-2.md',
      'model/columns/col-3.md',
      'model/overview.md',
    ]);
    expect([...mentionedFiles('Queries live in sql/.', all)]).toEqual(['sql/a.sql']);
    expect([...mentionedFiles('Columns are in columns/', all)]).toHaveLength(4);
  });
});

describe('how the assistant reads a file', () => {
  it('goes by the same limits as read_guide', () => {
    expect(guideReadMode(GUIDE_READ.longFile, false)).toBe('whole');
    expect(guideReadMode(GUIDE_READ.longFile + 1, true)).toBe('outline');
    expect(guideReadMode(GUIDE_READ.longFile + 1, false)).toBe('lines');
    // The guide's own instructions always go whole.
    expect(guideReadMode(GUIDE_READ.longFile * 3, true, true)).toBe('whole');
  });

  it('folds the words searched for and drops the punctuation around them', () => {
    expect(searchWords('"Sesión  de" ventas, VÁLIDAS.')).toEqual(['sesion', 'de', 'ventas', 'validas']);
  });
});

describe('the guide reader in the administration', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let ana = '';
  let eva = '';
  let luis = '';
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
    const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.status, json, cookie: set ? set.split(';')[0]! : cookie };
  };
  const signIn = async (email: string) => (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
  const SPAIN = '/api/admin/teams/demo/spain/guides';
  const COLOMBIA = '/api/admin/teams/demo/colombia/guides';

  const SKILL = `---
name: orders-guide
description: Use when someone asks about orders and campaigns
---

# Orders guide

Read references/order-rules.md first. Campaign notes are in references/campaigns/.
`;
  /** A long file with sections, a long one without, and a line about refunds repeated many times. */
  const folder = (skill = SKILL) => [
    { path: 'orders-guide/SKILL.md', text: skill },
    { path: 'orders-guide/references/order-rules.md', text: '# Order rules\n\n## Refunds\nA refund within 30 days cancels the order.\n' },
    { path: 'orders-guide/references/handbook.md', text: `# Handbook\n\n## Part one\n${'Refund line about orders.\n'.repeat(700)}` },
    { path: 'orders-guide/references/campaigns/spring.md', text: '# Spring campaign' },
    { path: 'orders-guide/sql/big.sql', text: `-- Big\n${'SELECT 1; -- refund orders\n'.repeat(600)}` },
    { path: 'orders-guide/notes/leftover.md', text: '# Leftover notes' },
  ];

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    // Eva leads Colombia, which has a guide of the same name with other words.
    await setMember(world.db, { team: 'demo/colombia', email: 'eva@demo.com', role: 'lead' });
    ana = await signIn('ana@demo.com');
    eva = await signIn('eva@demo.com');
    luis = await signIn('luis@demo.com');
    expect((await req('POST', `${SPAIN}/import`, { files: folder() }, ana)).status).toBe(200);
    const colombia = [{ path: 'SKILL.md', text: SKILL.replace('first.', 'first. Bogotá cohort.') }, { path: 'cohorts.md', text: '# Cohorts\nThe Bogotá cohort.' }];
    expect((await req('POST', `${COLOMBIA}/import`, { files: colombia }, eva)).status).toBe(200);
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('lists each file with how the assistant reads it and whether anything mentions it', async () => {
    const r = await req('GET', `${SPAIN}/orders-guide/files`, undefined, ana);
    expect(r.status).toBe(200);
    const byPath = Object.fromEntries(r.json.files.map((f: { path: string }) => [f.path, f]));
    expect(byPath['references/order-rules.md']).toMatchObject({ reads: 'whole', mentioned: true, title: 'Order rules', updated_by: 'Ana' });
    expect(byPath['references/handbook.md']).toMatchObject({ reads: 'outline', mentioned: false });
    expect(byPath['sql/big.sql']).toMatchObject({ reads: 'lines', mentioned: false });
    expect(byPath['references/campaigns/spring.md']).toMatchObject({ reads: 'whole', mentioned: true });
    expect(byPath['notes/leftover.md']).toMatchObject({ mentioned: false });
    expect(byPath['sql/big.sql'].size).toBeGreaterThan(GUIDE_READ.longFile);
  });

  it('searches one guide with more matches than the assistant gets, and says which words it looked for', async () => {
    const r = await req('GET', `${SPAIN}/orders-guide/search?q=${encodeURIComponent('REFUND, orders')}`, undefined, ana);
    expect(r.status).toBe(200);
    expect(r.json.words).toEqual(['refund', 'orders']);
    expect(r.json.total).toBeGreaterThan(GUIDE_ADMIN_MATCHES);
    expect(r.json.matches).toHaveLength(GUIDE_ADMIN_MATCHES);
    expect(r.json.matches[0]).toMatchObject({ guide: 'orders-guide', file: 'references/handbook.md', heading: 'Part one', text: 'Refund line about orders.' });
    // The note for the assistant (how to ask for more) is not for people.
    expect(r.json.note).toBeUndefined();

    const instructions = await req('GET', `${SPAIN}/orders-guide/search?q=campaign+notes`, undefined, ana);
    expect(instructions.json.matches).toEqual([{ guide: 'orders-guide', file: 'SKILL.md', line: 3, heading: 'Orders guide', text: expect.stringContaining('Campaign notes') }]);
    const short = await req('GET', `${SPAIN}/orders-guide/search?q=a`, undefined, ana);
    expect(short).toMatchObject({ status: 400, json: { code: 'guide.search_too_short' } });
    expect((await req('GET', `${SPAIN}/nope/search?q=orders`, undefined, ana)).json.code).toBe('guide.not_found');
  });

  it("keeps the search to the team's leads and to the team's own guide", async () => {
    // A viewer of the team, and the lead of another team, are not let in.
    expect((await req('GET', `${SPAIN}/orders-guide/search?q=refund`, undefined, luis)).status).toBe(404);
    expect((await req('GET', `${SPAIN}/orders-guide/search?q=refund`, undefined, eva)).status).toBe(404);
    expect((await req('GET', `${SPAIN}/orders-guide/search?q=refund`, undefined, '')).status).toBe(401);
    // Each lead searches the guide of that name in their own team only.
    expect((await req('GET', `${COLOMBIA}/orders-guide/search?q=bogota+cohort`, undefined, eva)).json.total).toBe(2);
    expect((await req('GET', `${SPAIN}/orders-guide/search?q=bogota+cohort`, undefined, ana)).json.total).toBe(0);
    expect((await req('GET', `${COLOMBIA}/orders-guide/search?q=refund`, undefined, eva)).json.total).toBe(0);
    expect((await req('GET', `${COLOMBIA}/orders-guide/search?q=refund`, undefined, ana)).status).toBe(404);
  });

  it('counts, in the list of guides, the files nothing mentions, and counts again once the guide changes', async () => {
    const counted = async (team: string, cookie: string) =>
      ((await req('GET', `/api/admin/teams/demo/${team}`, undefined, cookie)).json.guides as { name: string; unmentioned: number; files: number }[]).find(
        (g) => g.name === 'orders-guide',
      );
    // The handbook, the big query and the leftover notes; each team's guide of that name on its own.
    expect(await counted('spain', ana)).toMatchObject({ files: 5, unmentioned: 3 });
    expect(await counted('colombia', eva)).toMatchObject({ files: 1, unmentioned: 1 });
    // The same count as the reader's filter.
    const files = (await req('GET', `${SPAIN}/orders-guide/files`, undefined, ana)).json.files as { mentioned: boolean }[];
    expect(files.filter((f) => !f.mentioned)).toHaveLength(3);

    expect((await req('DELETE', `${SPAIN}/orders-guide/files/notes/leftover.md`, undefined, ana)).status).toBe(200);
    expect(await counted('spain', ana)).toMatchObject({ files: 4, unmentioned: 2 });

    // Instructions that now name the big query; then a new name, which keeps the count.
    const guide = (await req('GET', `${SPAIN}/orders-guide`, undefined, ana)).json as { description: string; body: string };
    const body = `${guide.body}\nLong runs are in sql/big.sql.`;
    expect((await req('PUT', `${SPAIN}/orders-guide`, { name: 'orders-guide', description: guide.description, body }, ana)).status).toBe(200);
    expect(await counted('spain', ana)).toMatchObject({ unmentioned: 1 });
    expect((await req('PUT', `${SPAIN}/orders-guide`, { name: 'orders-rules', description: guide.description, body }, ana)).status).toBe(200);
    const renamed = (await req('GET', '/api/admin/teams/demo/spain', undefined, ana)).json.guides.find((g: { name: string }) => g.name === 'orders-rules');
    expect(renamed).toMatchObject({ files: 4, unmentioned: 1 });
    expect(await counted('colombia', eva)).toMatchObject({ unmentioned: 1 });
  });
});
