import { crc32, inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { createTeam, findTeam } from '../src/admin.js';
import { buildRequest, openToolBox, type ToolBox } from '../src/ai/agent.js';
import { ANALYSIS_SYSTEM_PROMPT, ANALYSIS_TOOLS } from '../src/ai/analysis.js';
import { CHAT_SYSTEM_PROMPT, contextMessage } from '../src/ai/prompt.js';
import { importGuide } from '../src/guides.js';
import { fileIndex, findSections, headings } from '../src/guide-text.js';
import { findSkillFile, GUIDE_LIMITS, guideFileProblem } from '../src/shared/skill.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Guides that come with files (an Agent Skills folder): importing them, and
 * the assistant reading as little as it can: the guide with an index of its
 * files, then one file, one section or a few lines, or the lines a search finds.
 */

/** A paragraph of about n characters. */
const filler = (seed: string, n: number) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n).trim();

/** A long reference file with a table of contents, numbered chapters and a heading that repeats. */
function handbook(): string {
  const parts = ['# Sales handbook', '', 'How the sales team works, chapter by chapter. Read one chapter at a time.', ''];
  for (let i = 1; i <= 12; i++) {
    const title = i === 10 ? 'Investigating a lead' : i === 11 ? 'Sesión de ventas' : `Chapter ${i}`;
    parts.push(`## ${i}. ${title}`, '', filler(`Chapter ${i} text.`, 1_500), '');
    if (i === 11) parts.push('La regla de la sesión de ventas: cuenta solo la primera llamada del día.', '');
    if (i === 10 || i === 11) parts.push('### Examples', '', `An example for chapter ${i}.`, '');
  }
  parts.push('```sh', '# a comment in a code block, not a heading', '```');
  return parts.join('\n');
}

/** One section longer than a read returns. */
const huge = () => ['# Huge', '', '## Only part', '', ...Array.from({ length: 50 }, (_, i) => `Line ${i + 1}: ${filler('orders row', 990)}`)].join('\n');

const FUNNEL = '-- Funnel by stage\nSELECT stage, count() FROM orders GROUP BY stage';
const column = (i: number) => `# Column ${i}\nType: String`;

const SKILL = `---
name: sales-playbook
description: Use when someone asks about sales rules, leads or the sales funnel
---

# Sales playbook

Start with references/sales-rules.md. Column notes are in references/model/columns/.
`;

function skillFolder(prefix = 'sales-skill/', skill = SKILL): { path: string; text: string }[] {
  const files: Record<string, string> = {
    'SKILL.md': skill,
    'references/sales-rules.md': '# Sales rules\n\n## Valid sale\nA sale counts once it is paid.\n\n## Refunds\nA refund within 30 days cancels the sale.\n',
    'references/handbook.md': handbook(),
    'references/huge.md': huge(),
    'references/model/overview.md': '# Data model\nOrders and customers.',
    'sql/funnel.sql': FUNNEL,
    // Left out: hidden, another format, not text, too long, a name with a space, empty.
    '.DS_Store': 'x',
    'assets/logo.png': 'PNG',
    'notes/raw.txt': 'abc\u0000def',
    'references/too-big.md': 'x'.repeat(GUIDE_LIMITS.fileChars + 1),
    'Sales Rules.md': '# Copy',
    'empty.md': '   \n',
  };
  for (let i = 1; i <= 20; i++) files[`references/model/columns/col-${String(i).padStart(2, '0')}.md`] = column(i);
  return Object.entries(files).map(([path, text]) => ({ path: `${prefix}${path}`, text }));
}

describe('guide files, unit', () => {
  it('keeps text files with clean relative paths and leaves the rest out', () => {
    expect(guideFileProblem('references/sales-rules.md', '# x')).toBeNull();
    expect(guideFileProblem('references/año/ventas.sql', 'SELECT 1')).toBeNull();
    expect(guideFileProblem('../x.md', 'x')).toBe('path');
    expect(guideFileProblem('/etc/x.md', 'x')).toBe('path');
    expect(guideFileProblem('a//b.md', 'x')).toBe('path');
    expect(guideFileProblem('a/./b.md', 'x')).toBe('path');
    expect(guideFileProblem('a b.md', 'x')).toBe('path');
    expect(guideFileProblem('.git/config.md', 'x')).toBe('hidden');
    expect(guideFileProblem('logo.png', 'x')).toBe('extension');
    expect(guideFileProblem('LICENSE', 'x')).toBe('extension');
    expect(guideFileProblem('a.md', 'a\u0000b')).toBe('binary');
    expect(guideFileProblem('a.md', ' ')).toBe('empty');
    expect(guideFileProblem('a.md', 'x'.repeat(GUIDE_LIMITS.fileChars + 1))).toBe('too_large');
  });

  it('finds SKILL.md at the root or inside the one top folder', () => {
    expect(findSkillFile(['SKILL.md', 'a/b.md'])).toEqual({ path: 'SKILL.md', prefix: '', folder: null });
    expect(findSkillFile(['s/SKILL.md', 's/a.md', '../x.md'])).toEqual({ path: 's/SKILL.md', prefix: 's/', folder: 's' });
    expect(findSkillFile(['s\\SKILL.md'])).toEqual({ path: 's/SKILL.md', prefix: 's/', folder: 's' });
    expect(findSkillFile(['a/SKILL.md', 'b/x.md'])).toBeNull();
    expect(findSkillFile(['s/deeper/SKILL.md'])).toBeNull();
  });

  it('reads headings outside code blocks, with their sections', () => {
    const all = headings('---\nname: x\n---\n# A\ntext\n```\n# not one\n```\n## B\nb\n## C\nc\n# D');
    expect(all.map((h) => [h.level, h.text, h.parents])).toEqual([
      [1, 'A', []],
      [2, 'B', ['A']],
      [2, 'C', ['A']],
      [1, 'D', []],
    ]);
    expect(findSections(all, 'b').map((h) => h.text)).toEqual(['B']);
    expect(findSections(all, 'A > C').map((h) => h.text)).toEqual(['C']);
  });

  it('reads a line of text on its own underlined with === or --- as a heading', () => {
    // A list item, two lines of a paragraph and a code block are not headings, underlined or not.
    const rules = ['Rules', '-----', 'r', '', '- item', '---', '', 'two', 'lines', '---', '```', 'Code', '===', '```'].join('\n');
    const all = headings(['Overview', '========', 'intro', '', rules].join('\n'));
    expect(all.map((h) => [h.level, h.text, h.line, h.parents])).toEqual([
      [1, 'Overview', 1, []],
      [2, 'Rules', 5, ['Overview']],
    ]);
    expect(all[1]!.size).toBe(rules.length);
  });

  it('collapses folders of many files into one line', () => {
    const files = Array.from({ length: 13 }, (_, i) => ({ path: `cols/c${i}.md`, size: 10, title: '' }));
    expect(fileIndex([{ path: 'a.md', size: 5, title: 'A' }, ...files])).toEqual(['a.md — 5 chars — A', 'cols/ — 13 files, 130 chars, e.g. c0.md, c1.md, c2.md']);
    expect(fileIndex(files, 'cols/')).toHaveLength(13);
    // Many small folders: the index stays short all the same.
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i % 6}/x${i}.md`, size: 1, title: '' }));
    expect(fileIndex(many).length).toBeLessThanOrEqual(40);
  });
});

describe('guide files in the administration, MCP and the assistant', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let ana = '';
  let eva = '';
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
  const BASE = '/api/admin/teams/demo/spain/guides';

  /** Tools of a member, through the MCP server as the assistant uses them. */
  const tools = async (token: string) => openToolBox(world.services, (await authenticate(world.db, token))!);
  const call = async (box: ToolBox, name: string, input: Record<string, unknown>) => {
    const r = await box.call(name, input);
    return { isError: r.isError, text: r.text, data: r.isError ? undefined : JSON.parse(r.text) };
  };
  let luis: ToolBox;

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    ana = await signIn('ana@demo.com');
    eva = await signIn('eva@demo.com');
    luis = await tools(world.tokens.luisSpain);
  });

  afterAll(async () => {
    await luis?.close();
    await world?.db.close();
  });

  it('imports a skill folder whose SKILL.md is inside its own folder, leaving out what the assistant cannot read', async () => {
    const r = await req('POST', `${BASE}/import`, { files: skillFolder() }, ana);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ name: 'sales-playbook', status: 'created', files: 25 });
    expect(Object.fromEntries(r.json.skipped.map((s: { path: string; reason: string }) => [s.path, s.reason]))).toEqual({
      'sales-skill/.DS_Store': 'hidden',
      'sales-skill/assets/logo.png': 'extension',
      'sales-skill/notes/raw.txt': 'binary',
      'sales-skill/references/too-big.md': 'too_large',
      'sales-skill/Sales Rules.md': 'path',
      'sales-skill/empty.md': 'empty',
    });

    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    const g = team.json.guides.find((x: { name: string }) => x.name === 'sales-playbook');
    expect(g).toMatchObject({ files: 25, files_size: r.json.characters, updated_by: 'Ana' });

    const list = await req('GET', `${BASE}/sales-playbook/files`, undefined, ana);
    expect(list.json.files).toHaveLength(25);
    expect(list.json.files[0]).toEqual({
      path: 'references/handbook.md',
      size: expect.any(Number),
      title: 'Sales handbook',
      updated_at: expect.any(String),
      updated_by: 'Ana',
      reads: 'outline',
      mentioned: false,
    });
    const one = await req('GET', `${BASE}/sales-playbook/files/sql/funnel.sql`, undefined, ana);
    expect(one.json).toMatchObject({ path: 'sql/funnel.sql', body: expect.stringContaining('SELECT stage'), updated_by: 'Ana' });
    expect((await req('GET', `${BASE}/sales-playbook/files/sql/nope.sql`, undefined, ana)).json.code).toBe('guide.file_not_found');
    expect((await req('GET', `${BASE}/sales-playbook/files/..%2F..%2Fetc%2Fpasswd`, undefined, ana)).status).toBe(404);

    // The audit log says which guide and how many files, not what they say.
    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    const entry = log.json.entries.find((e: { action: string }) => e.action === 'guide.import');
    expect(entry).toMatchObject({ target: 'sales-playbook', details: { status: 'created', replace: false, files: 25, skipped: 6 } });
    expect(JSON.stringify(entry.details)).not.toContain('paid');
  });

  it('imports a folder with SKILL.md at its root, and refuses one without it', async () => {
    const skill = SKILL.replace('sales-playbook', 'root-guide');
    const r = await req('POST', `${BASE}/import`, { files: skillFolder('', skill).filter((f) => !f.path.includes('too-big')) }, ana);
    expect(r.json).toMatchObject({ name: 'root-guide', status: 'created', files: 25 });
    const list = await req('GET', `${BASE}/root-guide/files`, undefined, ana);
    expect(list.json.files.map((f: { path: string }) => f.path)).toContain('sql/funnel.sql');

    const none = await req('POST', `${BASE}/import`, { files: [{ path: 'x/readme.md', text: '# x' }] }, ana);
    expect(none.status).toBe(400);
    expect(none.json.code).toBe('guide.no_skill_file');
    const two = await req('POST', `${BASE}/import`, { files: [{ path: 'a/SKILL.md', text: SKILL }, { path: 'b/notes.md', text: '# b' }] }, ana);
    expect(two.json.code).toBe('guide.no_skill_file');
    // Without a name, the guide takes its folder's.
    const unnamed = await req('POST', `${BASE}/import`, { files: [{ path: 'Lead Scoring/SKILL.md', text: '---\ndescription: Scoring leads\n---\nSteps.' }] }, ana);
    expect(unnamed.json).toMatchObject({ name: 'lead-scoring', status: 'created', files: 0 });
    await req('DELETE', `${BASE}/lead-scoring`, undefined, ana);
  });

  it('leaves out paths that leave the folder', async () => {
    const files = [
      { path: 'SKILL.md', text: SKILL.replace('sales-playbook', 'paths-guide') },
      { path: '../outside.md', text: '# out' },
      { path: '/etc/passwd.md', text: '# abs' },
      { path: 'a/../../b.md', text: '# up' },
      { path: './ok.md', text: '# ok' },
    ];
    const r = await req('POST', `${BASE}/import`, { files }, ana);
    expect(r.json.files).toBe(1);
    expect(r.json.skipped.map((s: { reason: string }) => s.reason)).toEqual(['path', 'path', 'path']);
    expect((await req('GET', `${BASE}/paths-guide/files`, undefined, ana)).json.files.map((f: { path: string }) => f.path)).toEqual(['ok.md']);
    await req('DELETE', `${BASE}/paths-guide`, undefined, ana);
  });

  it('replaces a guide and all its files only when asked to', async () => {
    const files = [
      { path: 'root-guide/SKILL.md', text: SKILL.replace('sales-playbook', 'root-guide').replace('Use when', 'Use only when') },
      { path: 'root-guide/new.md', text: '# New file' },
    ];
    const again = await req('POST', `${BASE}/import`, { files }, ana);
    expect(again.status).toBe(400);
    expect(again.json.code).toBe('guide.exists');
    const r = await req('POST', `${BASE}/import`, { files, replace: true }, ana);
    expect(r.json).toMatchObject({ name: 'root-guide', status: 'replaced', files: 1 });
    expect((await req('GET', `${BASE}/root-guide/files`, undefined, ana)).json.files.map((f: { path: string }) => f.path)).toEqual(['new.md']);
    expect((await req('GET', `${BASE}/root-guide`, undefined, ana)).json.description).toMatch(/^Use only when/);
  });

  it('remembers files removed from a guide: importing its folder again leaves them out until they are allowed back', async () => {
    const files = [
      { path: 'root-guide/SKILL.md', text: SKILL.replace('sales-playbook', 'root-guide') },
      { path: 'root-guide/new.md', text: '# New file' },
      { path: 'root-guide/old.md', text: '# Old file' },
    ];
    const paths = async () => {
      const r = (await req('GET', `${BASE}/root-guide/files`, undefined, ana)).json as { files: { path: string }[]; removed: string[] };
      return { files: r.files.map((f) => f.path), removed: r.removed };
    };
    await req('POST', `${BASE}/import`, { files, replace: true }, ana);
    expect((await req('DELETE', `${BASE}/root-guide/files/old.md`, undefined, ana)).status).toBe(200);
    expect(await paths()).toEqual({ files: ['new.md'], removed: ['old.md'] });
    const again = await req('POST', `${BASE}/import`, { files, replace: true }, ana);
    expect(again.json).toMatchObject({ status: 'replaced', files: 1, skipped: [{ path: 'root-guide/old.md', reason: 'removed' }] });
    expect(await paths()).toEqual({ files: ['new.md'], removed: ['old.md'] });
    expect((await req('DELETE', `${BASE}/root-guide/removed`, undefined, eva)).status).toBe(404);
    expect((await req('DELETE', `${BASE}/root-guide/removed`, undefined, ana)).json).toEqual({ allowed: 1 });
    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    expect(log.json.entries[0]).toMatchObject({ action: 'guide.files_allowed', target: 'root-guide' });
    expect((await req('POST', `${BASE}/import`, { files, replace: true }, ana)).json).toMatchObject({ files: 2, skipped: [] });
    expect(await paths()).toEqual({ files: ['new.md', 'old.md'], removed: [] });
  });

  it('downloads a guide as the skill folder it can be imported from, zipped', async () => {
    const res = await app.request(`${ORIGIN}${BASE}/root-guide/zip`, { headers: { host: 'localhost', cookie: ana } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="root-guide.zip"');
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    expect(Object.keys(files)).toEqual(['root-guide/SKILL.md', 'root-guide/new.md', 'root-guide/old.md']);
    expect(files['root-guide/SKILL.md']).toMatch(/^---\nname: root-guide\ndescription: /);
    expect(files['root-guide/old.md']).toBe('# Old file');
    const back = await req('POST', `${BASE}/import`, { files: Object.entries(files).map(([path, text]) => ({ path, text })), replace: true }, ana);
    expect(back.json).toMatchObject({ name: 'root-guide', files: 2, skipped: [] });
    expect((await app.request(`${ORIGIN}${BASE}/root-guide/zip`, { headers: { host: 'localhost', cookie: eva } })).status).toBe(404);
  });

  it('refuses a folder over the limits of a guide', async () => {
    const tiny = Array.from({ length: GUIDE_LIMITS.files + 1 }, (_, i) => ({ path: `f/n${i}.md`, text: '# n' }));
    const many = await req('POST', `${BASE}/import`, { files: [{ path: 'f/SKILL.md', text: SKILL.replace('sales-playbook', 'many') }, ...tiny] }, ana);
    expect(many.json).toMatchObject({ code: 'guide.too_many_files', params: { p1: GUIDE_LIMITS.files, p2: GUIDE_LIMITS.files + 1 } });

    // About 4 MB of text: more than the web API takes, less than an import may send.
    const big = Array.from({ length: 21 }, (_, i) => ({ path: `big/b${i}.md`, text: 'y'.repeat(195_000) }));
    const large = await req('POST', `${BASE}/import`, { files: [{ path: 'big/SKILL.md', text: SKILL.replace('sales-playbook', 'big') }, ...big] }, ana);
    expect(large.status).toBe(400);
    expect(large.json.code).toBe('guide.too_large');
    expect((await req('GET', `${BASE}/big`, undefined, ana)).status).toBe(404);
    // Past 8 MB the request is refused before it is read.
    const huge = await req('POST', `${BASE}/import`, { files: [{ path: 'SKILL.md', text: 'w'.repeat(8 * 1024 * 1024) }] }, ana);
    expect(huge).toMatchObject({ status: 413, json: { code: 'request.too_large', params: { p1: '8 MB' } } });
  });

  it("refuses a guide that would take a team over its characters", async () => {
    await createTeam(world.db, { organization: 'demo', name: 'Limits' });
    const team = await findTeam(world.db, 'demo/limits');
    const user = (await world.db.query<{ id: string }>("SELECT id FROM users WHERE email = 'ana@demo.com'"))[0]!.id;
    const folder = (name: string) => [
      { path: 'SKILL.md', text: SKILL.replace('sales-playbook', name) },
      ...Array.from({ length: 20 }, (_, i) => ({ path: `p${i}.md`, text: 'z'.repeat(190_000) })),
    ];
    await importGuide(world.db, { teamId: team.id, userId: user, files: folder('one'), replace: false });
    await importGuide(world.db, { teamId: team.id, userId: user, files: folder('two'), replace: false });
    await expect(importGuide(world.db, { teamId: team.id, userId: user, files: folder('three'), replace: false })).rejects.toMatchObject({
      code: 'guide.team_too_large',
    });
    // Replacing a guide counts what it will have, not what it had.
    await expect(importGuide(world.db, { teamId: team.id, userId: user, files: folder('two'), replace: true })).resolves.toMatchObject({ status: 'replaced' });
  });

  it('keeps guide files to the team leads', async () => {
    expect((await req('GET', `${BASE}/sales-playbook/files`, undefined, eva)).status).toBe(404);
    expect((await req('GET', `${BASE}/sales-playbook/files/sql/funnel.sql`, undefined, eva)).status).toBe(404);
    expect((await req('DELETE', `${BASE}/sales-playbook/files/sql/funnel.sql`, undefined, eva)).status).toBe(404);
    expect((await req('POST', `${BASE}/import`, { files: skillFolder() }, eva)).status).toBe(404);
    const luisCookie = await signIn('luis@demo.com');
    expect((await req('GET', `${BASE}/sales-playbook/files`, undefined, luisCookie)).status).toBe(404);
  });

  it('gives the guide with a short index of its files, folders of many files as one line', async () => {
    const r = await call(luis, 'read_guide', { name: 'sales-playbook' });
    expect(r.data.body).toMatch(/^# Sales playbook/);
    const columns = Array.from({ length: 20 }, (_, i) => column(i + 1).length).reduce((a, b) => a + b);
    expect(r.data.files).toContain(`references/model/columns/ — 20 files, ${columns} chars, e.g. col-01.md, col-02.md, col-03.md`);
    expect(r.data.files).toContain(`sql/funnel.sql — ${FUNNEL.length} chars — Funnel by stage`);
    expect(r.data.files.some((l: string) => l.startsWith('references/sales-rules.md — ') && l.endsWith(' — Sales rules'))).toBe(true);
    expect(r.data.files.some((l: string) => l.includes('col-04'))).toBe(false);
    expect(r.data.files_note).toMatch(/^25 files, \d+ characters in all/);
    // A guide without files reads as before.
    await req('POST', BASE, { name: 'plain', description: 'Plain guide', body: 'Just steps.' }, ana);
    expect(Object.keys((await call(luis, 'read_guide', { name: 'plain' })).data).sort()).toEqual(['body', 'description', 'name', 'updated_at', 'updated_by']);
  });

  it('lists a folder, gives a short file whole and a long one as its outline', async () => {
    const folder = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/model/columns/' });
    expect(folder.data.folder).toBe('references/model/columns/');
    expect(folder.data.files).toHaveLength(20);
    expect(folder.data.files[0]).toBe(`references/model/columns/col-01.md — ${column(1).length} chars — Column 1`);
    // The folder asked for is listed whole; a folder of many files inside it stays one line.
    const model = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/model' });
    expect(model.data.files).toEqual([
      `references/model/overview.md — ${'# Data model\nOrders and customers.'.length} chars — Data model`,
      expect.stringMatching(/^references\/model\/columns\/ — 20 files/),
    ]);

    const short = await call(luis, 'read_guide', { name: 'sales-playbook', file: './references/sales-rules.md' });
    expect(short.data).toMatchObject({ guide: 'sales-playbook', file: 'references/sales-rules.md', text: expect.stringContaining('## Refunds') });

    const long = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md' });
    expect(long.data.text).toBeUndefined();
    expect(long.data.size).toBeGreaterThan(12_000);
    expect(long.data.outline[0]).toMatch(/^# Sales handbook \(\d+ chars\)$/);
    const ten = long.data.outline.indexOf(long.data.outline.find((l: string) => l.startsWith('## 10. ')));
    expect(long.data.outline[ten]).toMatch(/^## 10\. Investigating a lead \(\d+ chars\)$/);
    expect(long.data.outline[ten + 1]).toBe('### Examples (40 chars)');
    expect(long.data.outline.some((l: string) => l.includes('not a heading'))).toBe(false);
    expect(long.data.note).toMatch(/read only the section/);

    const missing = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'handbook.md' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Did you mean: references/handbook.md?');
  });

  it('reads one section by its heading, its number or without accents', async () => {
    const read = (section: string) => call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', section });
    const byText = await read('investigating a lead');
    expect(byText.data.section).toBe('Sales handbook > 10. Investigating a lead');
    expect(byText.data.text).toMatch(/^## 10\. Investigating a lead\n/);
    expect(byText.data.text).toContain('### Examples');
    expect(byText.data.text).not.toContain('## 11.');
    for (const n of ['10', '§10', '10.', '§ 10']) expect((await read(n)).data.text).toBe(byText.data.text);
    const accents = await read('SESION DE VENTAS');
    expect(accents.data.text).toMatch(/^## 11\. Sesión de ventas/);
    // Not "1" for "10": numbers match whole.
    expect((await read('1')).data.text).toMatch(/^## 1\. Chapter 1\n/);
    // The guide's own instructions have sections too.
    expect((await call(luis, 'read_guide', { name: 'sales-playbook', section: 'sales playbook' })).data.text).toMatch(/^# Sales playbook/);
  });

  it('lists the sections that match when several do, and reads one by its parent', async () => {
    const many = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', section: 'examples' });
    expect(many.data.matches).toEqual([
      'Sales handbook > 10. Investigating a lead > Examples (40 chars)',
      'Sales handbook > 11. Sesión de ventas > Examples (40 chars)',
    ]);
    const one = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', section: '11. Sesión de ventas > Examples' });
    expect(one.data.text).toBe('### Examples\n\nAn example for chapter 11.');
    // A line copied whole from the matches or the outline works too.
    for (const copied of [many.data.matches[1], '## 11. Sesión de ventas (1615 chars)']) {
      expect((await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', section: copied })).data.text).toMatch(/^#{2,3} /);
    }
    const none = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', section: 'pricing' });
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/has no section "pricing"\. Its sections: # Sales handbook/);
  });

  it('caps what one read returns and says how to read on', async () => {
    const cut = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/huge.md', section: 'only part' });
    expect(cut.data.truncated).toBe(true);
    expect(cut.data.text.length).toBeLessThanOrEqual(30_000);
    const [, from, to] = /Read on with lines "(\d+)-(\d+)"/.exec(cut.data.note)!;
    const rest = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/huge.md', lines: `${from}-${to}` });
    expect(rest.data.text.startsWith(`Line ${Number(from) - 4}:`)).toBe(true);
    expect(rest.data.text.endsWith('orders row')).toBe(true);
    expect(rest.data.lines).toBe(`${from}-${to} of ${to}`);
    const both = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/huge.md', section: 'x', lines: '1-2' });
    expect(both.isError).toBe(true);
    const sql = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'sql/funnel.sql', section: 'x' });
    expect(sql.text).toMatch(/has no sections: read it by lines/);
  });

  it('finds passages in guides and their files, without regard to case or accents', async () => {
    await req('POST', BASE, { name: 'other-guide', description: 'Calls', body: '# Calls\n\nUna sesión empieza con la PRIMERA LLAMADA.' }, ana);
    const r = await call(luis, 'search_guides', { query: 'SESION primera llamada' });
    expect(r.data.total).toBe(2);
    expect(r.data.matches).toEqual([
      { guide: 'other-guide', file: 'SKILL.md', line: 3, heading: 'Calls', text: 'Una sesión empieza con la PRIMERA LLAMADA.' },
      {
        guide: 'sales-playbook',
        file: 'references/handbook.md',
        line: expect.any(Number),
        heading: '11. Sesión de ventas',
        text: 'La regla de la sesión de ventas: cuenta solo la primera llamada del día.',
      },
    ]);
    const only = await call(luis, 'search_guides', { query: 'sesión primera', guide: 'sales-playbook' });
    expect(only.data.total).toBe(1);
    expect(only.data.matches[0].guide).toBe('sales-playbook');
    const line = only.data.matches[0].line;
    const back = await call(luis, 'read_guide', { name: 'sales-playbook', file: 'references/handbook.md', lines: `${line}-${line}` });
    expect(back.data.text).toBe(only.data.matches[0].text);

    expect((await call(luis, 'search_guides', { query: '"primera llamada", sesión.', guide: 'sales-playbook' })).data.total).toBe(1);
    // Every word must be on the same line; the instructions count too.
    expect((await call(luis, 'search_guides', { query: 'refund sesion' })).data.total).toBe(0);
    expect((await call(luis, 'search_guides', { query: 'column notes', guide: 'sales-playbook' })).data.matches[0]).toMatchObject({ file: 'SKILL.md', heading: 'Sales playbook' });
    // Many matches: the first ones and the count.
    const lots = await call(luis, 'search_guides', { query: 'orders row' });
    expect(lots.data.matches).toHaveLength(10);
    expect((await call(luis, 'search_guides', { query: 'orders row', limit: 30 })).data.matches).toHaveLength(30);
    expect(lots.data.total).toBe(50);
    expect(lots.data.note).toMatch(/first 10 of 50 lines.*limit/);
    expect((await call(luis, 'search_guides', { query: 'x', guide: 'sales-playbook' })).isError).toBe(true);
    expect((await call(luis, 'search_guides', { query: 'rules', guide: 'nope' })).text).toMatch(/There is no guide "nope"/);
  });

  it("keeps a team's guide files from other teams", async () => {
    const other = await tools(world.tokens.evaColombia);
    try {
      expect((await call(other, 'read_guide', { name: 'sales-playbook', file: 'sql/funnel.sql' })).isError).toBe(true);
      expect((await call(other, 'search_guides', { query: 'primera llamada' })).data.total).toBe(0);
      expect((await call(other, 'search_guides', { query: 'primera llamada', guide: 'sales-playbook' })).isError).toBe(true);
    } finally {
      await other.close();
    }
  });

  it('keeps the files of a renamed guide, and deletes them with it or one by one', async () => {
    const g = (await req('GET', `${BASE}/sales-playbook`, undefined, ana)).json;
    const renamed = await req('PUT', `${BASE}/sales-playbook`, { name: 'sales-guide', description: g.description, body: g.body }, ana);
    expect(renamed.json).toEqual({ name: 'sales-guide', status: 'updated' });
    expect((await req('GET', `${BASE}/sales-guide/files`, undefined, ana)).json.files).toHaveLength(25);
    expect((await call(luis, 'read_guide', { name: 'sales-guide', file: 'sql/funnel.sql' })).data.text).toContain('SELECT stage');

    expect((await req('DELETE', `${BASE}/sales-guide/files/sql/funnel.sql`, undefined, ana)).status).toBe(200);
    expect((await req('DELETE', `${BASE}/sales-guide/files/sql/funnel.sql`, undefined, ana)).status).toBe(404);
    expect((await req('GET', `${BASE}/sales-guide/files`, undefined, ana)).json.files).toHaveLength(24);
    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    expect(log.json.entries[0]).toMatchObject({ action: 'guide.file_delete', target: 'sales-guide / sql/funnel.sql' });

    expect((await req('DELETE', `${BASE}/sales-guide`, undefined, ana)).status).toBe(200);
    const left = await world.db.query<{ n: number }>("SELECT count(*)::int AS n FROM team_guide_files WHERE guide_name = 'sales-guide'");
    expect(left[0]!.n).toBe(0);
  });
});

describe("the assistant's instructions about guide files", () => {
  it('say once, in the cached system prompt, how to read files and search', () => {
    for (const prompt of [CHAT_SYSTEM_PROMPT, ANALYSIS_SYSTEM_PROMPT]) {
      expect(prompt.split('do not read files just in case').length - 1).toBe(1);
      expect(prompt.split('say what you could not check').length + prompt.split('put it in unverified instead of guessing').length - 2).toBe(1);
      expect(prompt).toContain('read_guide, with their files, and the passages search_guides finds');
    }
    // The context of each turn lists the guides and nothing more: the system prompt is the same for every team.
    const context = contextMessage({ language: 'en', guides: [{ name: 'sales-playbook', description: 'Sales rules' }] });
    expect(context).not.toMatch(/search_guides|file/);
    const tool = (name: string) => ({ name, description: name, input_schema: { type: 'object' as const } });
    const a = buildRequest('claude-opus-5-5', [tool('read_guide'), tool('search_guides')], [{ role: 'user', content: 'Hi' }]);
    const b = buildRequest('claude-opus-5-5', [tool('read_guide'), tool('search_guides')], [{ role: 'user', content: context }]);
    expect(a.system).toEqual(b.system);
    expect(ANALYSIS_TOOLS.has('search_guides')).toBe(true);
  });
});

/** The files of a zip archive, checking each one's checksum. */
function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const crc = buf.readUInt32LE(at + 14);
    const size = buf.readUInt32LE(at + 18);
    const nameLength = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + extra;
    const data = inflateRawSync(buf.subarray(start, start + size));
    expect(crc32(data)).toBe(crc);
    out[name] = data.toString('utf8');
    at = start + size;
  }
  return out;
}
