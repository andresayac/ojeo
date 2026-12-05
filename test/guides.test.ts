import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { openToolBox } from '../src/ai/agent.js';
import { contextMessage } from '../src/ai/prompt.js';
import { guideContextLines, guideProblems, parseSkillFile, skillFile } from '../src/shared/skill.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** Guides the team's leads write for the assistant (Agent Skills format). */

describe('SKILL.md files', () => {
  it('reads the header and the instructions', () => {
    const g = parseSkillFile('\uFEFF---\r\nname: sales-drop\r\ndescription: "Use when sales drop: check \\"spend\\" first"\r\nlicense: MIT\r\n---\r\n\r\n# Steps\r\n1. Compare periods.\r\n');
    expect(g).toEqual({ name: 'sales-drop', description: 'Use when sales drop: check "spend" first', body: '# Steps\n1. Compare periods.' });
  });

  it('reads folded and literal descriptions, and a file without a header', () => {
    const folded = parseSkillFile("---\nname: leads\ndescription: >\n  Use when someone asks\n  about leads.\nother: 'x'\n---\nBody");
    expect(folded).toEqual({ name: 'leads', description: 'Use when someone asks about leads.', body: 'Body' });
    const literal = parseSkillFile('---\nname: a\ndescription: |\n  line one\n  line two\n---\nB');
    expect(literal.description).toBe('line one\nline two');
    expect(parseSkillFile('Just instructions')).toEqual({ name: '', description: '', body: 'Just instructions' });
  });

  it('writes a file that reads back the same', () => {
    const g = { name: 'sales-drop', description: 'When "sales" drop: by brand', body: '1. Do this.\n2. Then that.' };
    expect(parseSkillFile(skillFile(g))).toEqual(g);
    expect(guideProblems(g)).toEqual([]);
    expect(guideProblems({ name: 'Sales Drop', description: '', body: ' ' })).toEqual(['guide.name', 'guide.description', 'guide.body']);
  });
});

describe('guides in the team administration, MCP and the assistant', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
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
  const GUIDE = { name: 'sales-drop', description: 'When someone asks why sales dropped', body: '1. Compare with the previous period.\n2. Check spend by brand.' };
  let ana = '';

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    ana = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('lets a lead create, read, rename and delete guides', async () => {
    const created = await req('POST', '/api/admin/teams/demo/spain/guides', GUIDE, ana);
    expect(created.status).toBe(200);
    expect(created.json).toEqual({ name: 'sales-drop', status: 'created' });
    const again = await req('POST', '/api/admin/teams/demo/spain/guides', GUIDE, ana);
    expect(again.status).toBe(400);
    expect(again.json.code).toBe('guide.exists');
    const bad = await req('POST', '/api/admin/teams/demo/spain/guides', { ...GUIDE, name: 'Sales drop!' }, ana);
    expect(bad.json.code).toBe('guide.invalid_name');
    const empty = await req('POST', '/api/admin/teams/demo/spain/guides', { ...GUIDE, name: 'x', body: '  ' }, ana);
    expect(empty.json.code).toBe('guide.invalid_body');

    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.guides).toEqual([
      { name: 'sales-drop', description: GUIDE.description, size: GUIDE.body.length, updated_at: expect.any(String), updated_by: 'Ana', files: 0, files_size: 0, unmentioned: 0 },
    ]);
    const one = await req('GET', '/api/admin/teams/demo/spain/guides/sales-drop', undefined, ana);
    expect(one.json).toMatchObject({ ...GUIDE, updated_by: 'Ana' });

    await req('POST', '/api/admin/teams/demo/spain/guides', { ...GUIDE, name: 'other' }, ana);
    const clash = await req('PUT', '/api/admin/teams/demo/spain/guides/other', { ...GUIDE, name: 'sales-drop' }, ana);
    expect(clash.json.code).toBe('guide.exists');
    const renamed = await req('PUT', '/api/admin/teams/demo/spain/guides/other', { ...GUIDE, name: 'leads-drop', description: 'When leads drop' }, ana);
    expect(renamed.json).toEqual({ name: 'leads-drop', status: 'updated' });
    const missing = await req('PUT', '/api/admin/teams/demo/spain/guides/other', { ...GUIDE, name: 'brand-new' }, ana);
    expect(missing.status).toBe(404);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/guides/leads-drop', undefined, ana)).status).toBe(200);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/guides/leads-drop', undefined, ana)).status).toBe(404);
  });

  it('keeps guides to the team leads: viewers, editors and other teams cannot manage them', async () => {
    const luis = await signIn('luis@demo.com');
    expect((await req('GET', '/api/admin/teams/demo/spain/guides/sales-drop', undefined, luis)).status).toBe(404);
    expect((await req('POST', '/api/admin/teams/demo/spain/guides', { ...GUIDE, name: 'mine' }, luis)).status).toBe(404);
    const eva = await signIn('eva@demo.com');
    expect((await req('GET', '/api/admin/teams/demo/spain/guides/sales-drop', undefined, eva)).status).toBe(404);
    expect((await req('POST', '/api/admin/teams/demo/colombia/guides', { ...GUIDE, name: 'mine' }, eva)).status).toBe(404);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/guides/sales-drop', undefined, eva)).status).toBe(404);
  });

  it('gives every member the guides of their own team over MCP', async () => {
    const luis = (await authenticate(world.db, world.tokens.luisSpain))!;
    const box = await openToolBox(world.services, luis);
    try {
      expect(box.tools.map((t) => t.name)).toContain('read_guide');
      const ws = JSON.parse((await box.call('get_workspace', {})).text);
      expect(ws.guides).toEqual([{ name: 'sales-drop', description: GUIDE.description }]);
      const read = await box.call('read_guide', { name: 'sales-drop' });
      expect(read.isError).toBe(false);
      expect(JSON.parse(read.text)).toMatchObject(GUIDE);
      const unknown = await box.call('read_guide', { name: 'nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toMatch(/Guides: sales-drop/);
    } finally {
      await box.close();
    }
    const eva = (await authenticate(world.db, world.tokens.evaColombia))!;
    const other = await openToolBox(world.services, eva);
    try {
      expect(JSON.parse((await other.call('get_workspace', {})).text).guides).toEqual([]);
      const read = await other.call('read_guide', { name: 'sales-drop' });
      expect(read.isError).toBe(true);
      expect(read.text).toMatch(/Guides: none/);
    } finally {
      await other.close();
    }
  });

  it("lists the guides in the assistant's context", () => {
    const text = contextMessage({ language: 'es', guides: [{ name: 'sales-drop', description: 'When "sales" drop' }] });
    expect(text).toContain("- The team's guides (read one with read_guide when it fits the request):\n  - sales-drop: \"When \\\"sales\\\" drop\"");
    expect(contextMessage({ language: 'es' })).not.toContain('guides');
    // The administration shows the leads these same lines, from the same function.
    const guides = [
      { name: 'campaign-review', description: 'When someone asks how a campaign did' },
      { name: 'sales-drop', description: 'When "sales" drop\nby region' },
    ];
    expect(contextMessage({ language: 'en', guides })).toContain(`\n${guideContextLines(guides).join('\n')}`);
    expect(guideContextLines([])).toEqual([]);
  });
});
