import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { BetaMessage, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { addOrganizationAdmin } from '../src/access.js';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import type { ModelCall } from '../src/ai/agent.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { readableAccent, tokensFrom } from '../src/design-from-image.js';
import { accentProblem, PLATFORM_DESIGN } from '../src/shared/design.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * A design system from a picture (CRE-14): the model reads the style of a
 * report or page into the platform's tokens, which are checked and fixed
 * where needed and come back for an admin to review; nothing is saved.
 */

const ORIGIN = 'http://localhost';
/** The smallest PNG there is: what matters is that it is one. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');

let world: World;
let app: Hono;
let cookie = '';
const sent: BetaMessageStreamParams[] = [];
let answer: Record<string, unknown> = {};
const model = (): ModelCall => async (params) => {
  sent.push(params);
  return {
    id: 'msg_design',
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: [{ type: 'tool_use', id: 'toolu_design', name: 'submit_design', input: answer }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1800, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

const post = (body: Uint8Array, type = 'image/png', who = cookie) =>
  app.request(`${ORIGIN}/api/admin/orgs/demo/design-systems/from-image?language=es`, {
    method: 'POST',
    headers: { host: 'localhost', origin: ORIGIN, cookie: who, 'content-type': type },
    body,
  });

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', ai: { model } }).app as unknown as Hono;
  const login = await app.request(`${ORIGIN}/api/auth/login`, {
    method: 'POST',
    headers: { host: 'localhost', origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ana@demo.com', password: PASSWORD }),
  });
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
});

afterAll(async () => {
  await world?.db.close();
});

describe('what the model reads', () => {
  it('becomes tokens the platform accepts: a light accent darkened to be read, a short palette filled out, unknown choices left at the platform’s', () => {
    const { tokens, fixed } = tokensFrom({ accent: '#FFD400', palette: ['#ffd400', 'not a color', '#ffd400'], font: 'comic', display: 'serif', radius: 12, cards: 'shadow', tables: 'stripes' });
    expect(accentProblem(tokens.accent)).toBeNull();
    expect(tokens.accent).not.toBe('#ffd400');
    expect(tokens.palette).toHaveLength(3);
    expect(tokens.palette[0]).toBe('#ffd400');
    expect(tokens).toMatchObject({ font: PLATFORM_DESIGN.font, display: 'serif', radius: 12, cards: 'shadow', tables: 'stripes' });
    expect(fixed).toEqual(['accent_contrast', 'palette', 'font']);
    // A dark accent stays as it is.
    expect(readableAccent('#0b3d91')).toBe('#0b3d91');
  });
});

describe('a design system from a picture', () => {
  it('is for organization admins', async () => {
    expect((await post(PNG)).status).toBe(404);
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
  });

  it('needs the organization’s key for the assistant', async () => {
    expect(((await (await post(PNG)).json()) as { code: string }).code).toBe('ai.no_key');
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    await saveAiSettings(world.db, world.services.pool.box, { organizationId: who.organizationId, userId: who.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
  });

  it('sends the picture to the model once, asking for the tokens, and gives them back to review; nothing is saved', async () => {
    answer = { name: 'Informe de marca', accent: '#c8102e', palette: ['#c8102e', '#1f2a44', '#f2a900', '#5b7f95'], font: 'system', display: 'body', radius: 4, cards: 'border', tables: 'lines', notes: 'Rojo corporativo y azul marino.' };
    const res = await post(PNG);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'Informe de marca',
      tokens: { accent: '#c8102e', palette: ['#c8102e', '#1f2a44', '#f2a900', '#5b7f95'], font: 'system', display: 'body', radius: 4, cards: 'border', tables: 'lines' },
      notes: 'Rojo corporativo y azul marino.',
      fixed: [],
    });
    const call = sent.at(-1)!;
    expect(call.tool_choice).toEqual({ type: 'tool', name: 'submit_design' });
    const content = call.messages[0]!.content as { type: string; source?: { media_type: string; data: string }; text?: string }[];
    expect(content[0]).toMatchObject({ type: 'image', source: { media_type: 'image/png', data: PNG.toString('base64') } });
    expect(content[1]!.text).toContain('language: es');
    // What it cost is counted in Ana's team; no design system was made.
    expect((await world.db.query<{ n: number }>('SELECT count(*)::int AS n FROM ai_usage')).at(0)!.n).toBe(1);
    expect((await world.db.query('SELECT 1 FROM design_systems')).length).toBe(0);
  });

  it('takes only pictures, up to 5 MB', async () => {
    expect(((await (await post(Buffer.from('%PDF-1.7 not a picture'), 'application/pdf')).json()) as { code: string }).code).toBe('design.image_type');
    expect(((await (await post(new Uint8Array(0))).json()) as { code: string }).code).toBe('design.image_missing');
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(PNG);
    expect(((await (await post(big)).json()) as { code: string }).code).toBe('file.too_large');
  });

  it('an answer that says nothing gives the platform’s choices to review', async () => {
    answer = {};
    const res = await post(PNG);
    // An empty answer still gives tokens to review: every choice at the platform's.
    const body = (await res.json()) as { tokens: unknown; fixed: string[] };
    expect(body.tokens).toEqual({ ...PLATFORM_DESIGN, palette: expect.any(Array) });
    expect(body.fixed).toContain('accent');
  });
});
