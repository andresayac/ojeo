import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createUser, setPassword } from '../src/admin.js';
import { allowResetRequest } from '../src/access.js';
import type { ModelCall } from '../src/ai/agent.js';
import { Conversations } from '../src/ai/conversations.js';
import { saveAiSettings } from '../src/ai/settings.js';
import { authenticate, type Principal } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { Dashboards } from '../src/dashboards/service.js';
import { sweep } from '../src/housekeeping.js';
import { addressKey, clientAddress, normalizeAddress } from '../src/limiter.js';
import { SIGN_IN_BRAKES, signIn } from '../src/sessions.js';
import { createShareLink, openShareLink, UNLOCK_BRAKES, unlockShareLink } from '../src/shares.js';
import { claimTurn, isTurnRunning, PROCESS_ID, releaseProcessTurns, type RunningTurn } from '../src/turns.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * State that several server processes, and restarts, share through the
 * platform's database: the brakes on guessing (now per visitor's address too),
 * share-link unlock keys and the assistant turns running at once.
 */

const ORIGIN = 'http://localhost';
const KEY = Buffer.alloc(32, 7).toString('base64');
let world: World;
let ana: Principal;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// ---- a scripted assistant whose answers wait at a gate ----------------------

let gate: Promise<void> = Promise.resolve();
let openGate: () => void = () => undefined;
const closeGate = () => {
  gate = new Promise<void>((resolve) => (openGate = resolve));
};
const model: ModelCall = async (params) => {
  await gate;
  return {
    id: 'msg_state',
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: [{ type: 'text', text: 'Done.' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};

// ---- server processes on one database ---------------------------------------

interface Process {
  app: Hono;
  /** Its PROCESS_ID: a fresh load of the modules has its own. */
  id: string;
}

/**
 * A server process of its own: the platform's modules loaded afresh, so
 * nothing they keep in memory is shared with another one. Only the database is.
 */
async function startProcess(trustProxy = 1): Promise<Process> {
  vi.resetModules();
  const { createApp } = await import('../src/app.js');
  const turns = await import('../src/turns.js');
  const app = createApp(world.services, {
    host: '127.0.0.1',
    locale: 'en-US',
    trustProxy,
    ai: { model: () => model, keepAliveMs: 20 },
    mailer: { send: async (message) => void mails.push(message.to) },
  }).app;
  return { app: app as unknown as Hono, id: turns.PROCESS_ID };
}

/** Who the processes sent an email to. */
const mails: string[] = [];

interface Call {
  body?: unknown;
  cookie?: string;
  /** The visitor's address, as the one proxy in front (TRUST_PROXY=1) reports it. */
  from?: string;
  headers?: Record<string, string>;
  /** The connection's address, as @hono/node-server hands it over. */
  socket?: string;
}

function send(p: Process, method: string, path: string, init: Call = {}): Promise<Response> {
  return Promise.resolve(
    p.app.request(
      `${ORIGIN}${path}`,
      {
        method,
        headers: {
          host: 'localhost',
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...(method !== 'GET' ? { origin: ORIGIN } : {}),
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(init.from ? { 'x-forwarded-for': init.from } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      },
      init.socket ? { incoming: { socket: { remoteAddress: init.socket } } } : undefined,
    ),
  );
}

async function call(p: Process, method: string, path: string, init: Call = {}) {
  const res = await send(p, method, path, init);
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const login = (p: Process, email: string, password: string, init: Call = {}) => call(p, 'POST', '/api/auth/login', { ...init, body: { email, password } });

async function person(email: string) {
  await createUser(world.db, { email, name: email.split('@')[0]! });
  await setPassword(world.db, { email, password: PASSWORD });
}

/** A published dashboard of Ana's with a link that asks for a password. */
async function passwordLink(name: string) {
  const boards = new Dashboards(world.services, ana);
  await boards.save({ name, doc: sampleDashboard(), source: 'web' });
  await boards.publish(name, 'team', 1);
  const d = await boards.forSharing(name);
  const link = await createShareLink(world.db, ana, d.id, { expiresDays: 7, password: 'a long password' });
  return { token: link.token, opened: await openShareLink(world.db, link.token) };
}

const newConversation = () => new Conversations(world.db, ana).create({ model: 'claude-opus-5-5', dashboardId: null, mode: 'build' });
const turnOf = (conversationId: string) => ({ conversationId, userId: ana.userId, teamId: ana.teamId });

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await saveAiSettings(world.db, world.services.pool.box, { organizationId: ana.organizationId, userId: ana.userId, apiKey: 'sk-ant-test-0123456789abcdef' });
});

afterAll(async () => {
  openGate();
  await world?.files.closeAll();
  await world?.db.close();
});

describe("the visitor's address", () => {
  it('is the connection’s, or the X-Forwarded-For entry as many places from the right as there are proxies', () => {
    expect(clientAddress('::ffff:10.0.0.1', undefined, 0)).toBe('10.0.0.1');
    // Without a proxy the header is anyone's to write, and ignored.
    expect(clientAddress('10.0.0.1', '198.51.100.7', 0)).toBe('10.0.0.1');
    expect(clientAddress('10.0.0.1', '198.51.100.7, 203.0.113.9', 1)).toBe('203.0.113.9');
    // What the visitor wrote on the left proves nothing.
    expect(clientAddress('10.0.0.1', 'spoofed, 198.51.100.7, 203.0.113.9', 2)).toBe('198.51.100.7');
    expect(clientAddress('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
    expect(clientAddress('10.0.0.1', '203.0.113.9', 3)).toBe('203.0.113.9');
    expect(clientAddress(undefined, '[2001:DB8::1]:443', 1)).toBe('2001:db8::1');
    expect(clientAddress(undefined, '203.0.113.9:5678', 1)).toBe('203.0.113.9');
    expect(clientAddress(undefined, '::FFFF:198.51.100.7', 1)).toBe('198.51.100.7');
    expect(clientAddress(undefined, 'unknown', 1)).toBeUndefined();
    expect(clientAddress(undefined, undefined, 0)).toBeUndefined();
    expect(normalizeAddress('0:0:0:0:0:ffff:c633:6407')).toBe('198.51.100.7');
    expect(normalizeAddress('fe80::1%eth0')).toBe('fe80::1');
  });

  it('counts an IPv6 address as its /64 network', () => {
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe(addressKey('2001:db8:1:2:bbbb:cccc:dddd:2'));
    expect(addressKey('2001:db8:1:2::1')).not.toBe(addressKey('2001:db8:1:3::1'));
    expect(addressKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(addressKey('not an address')).toBeUndefined();
  });

  it('reads TRUST_PROXY as a small whole number, and refuses anything else', () => {
    expect(loadConfig({ SECRET_KEY: KEY }).trustProxy).toBe(0);
    expect(loadConfig({ SECRET_KEY: KEY, TRUST_PROXY: '' }).trustProxy).toBe(0);
    expect(loadConfig({ SECRET_KEY: KEY, TRUST_PROXY: ' 2 ' }).trustProxy).toBe(2);
    for (const bad of ['true', '-1', '1.5', '11', 'loopback', '10.0.0.0/8']) {
      expect(() => loadConfig({ SECRET_KEY: KEY, TRUST_PROXY: bad })).toThrow(/TRUST_PROXY/);
    }
  });

  it('comes from the connection without a proxy, whatever X-Forwarded-For says, and a hint is logged once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const p = await startProcess(0);
      await person('socket@demo.com');
      const wrong = await Promise.all(
        Array.from({ length: 8 }, (_, i) => login(p, 'socket@demo.com', 'not the password', { socket: '::ffff:203.0.113.5', from: `198.51.100.${i}` })),
      );
      expect(wrong.every((r) => r.status === 401)).toBe(true);
      // The same address written as IPv4 is the same visitor.
      expect((await login(p, 'socket@demo.com', PASSWORD, { socket: '203.0.113.5' })).status).toBe(401);
      expect((await login(p, 'socket@demo.com', PASSWORD, { socket: '203.0.113.6', from: '203.0.113.5' })).status).toBe(200);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('TRUST_PROXY'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('brakes per visitor', () => {
  it('let no address lock an email for another address', async () => {
    await person('victim@demo.com');
    const wrong = await Promise.all(Array.from({ length: 12 }, () => signIn(world.db, 'victim@demo.com', 'not the password', '198.51.100.66')));
    expect(wrong.every((r) => r === null)).toBe(true);
    expect(await signIn(world.db, 'victim@demo.com', PASSWORD, '198.51.100.66')).toBeNull();
    expect(await signIn(world.db, 'victim@demo.com', PASSWORD, '203.0.113.10')).not.toBeNull();
  });

  it('hold a backstop per email from every address together, which a new password lifts', async () => {
    await person('spread@demo.com');
    expect(await signIn(world.db, 'spread@demo.com', 'guess 1', '198.51.100.1')).toBeNull();
    // Guesses from 48 more addresses, 49 in all.
    await world.db.query('UPDATE rate_limits SET count = 49 WHERE key_hash = $1', [SIGN_IN_BRAKES.email.keyHash('spread@demo.com')]);
    expect(await signIn(world.db, 'spread@demo.com', 'guess 50', '198.51.100.50')).toBeNull();
    // The 51st attempt is refused even with the right password, from an address that never guessed.
    expect(await signIn(world.db, 'spread@demo.com', PASSWORD, '203.0.113.20')).toBeNull();
    await setPassword(world.db, { email: 'spread@demo.com', password: 'a brand new password' });
    expect(await signIn(world.db, 'spread@demo.com', 'a brand new password', '203.0.113.20')).not.toBeNull();
  });

  it('hold a backstop per address across every email', async () => {
    expect(await signIn(world.db, 'nobody-1@demo.com', 'guess', '192.0.2.200')).toBeNull();
    // 98 more guesses on other emails from the same address.
    await world.db.query('UPDATE rate_limits SET count = 99 WHERE key_hash = $1', [SIGN_IN_BRAKES.address.keyHash('192.0.2.200')]);
    expect(await signIn(world.db, 'nobody-2@demo.com', 'guess', '192.0.2.200')).toBeNull();
    expect(await signIn(world.db, 'ana@demo.com', PASSWORD, '192.0.2.200')).toBeNull();
    expect(await signIn(world.db, 'ana@demo.com', PASSWORD, '192.0.2.201')).not.toBeNull();
  });

  it('give back the attempts of right passwords, so people behind one address are not locked out', async () => {
    expect(await signIn(world.db, 'nobody-3@demo.com', 'guess', '192.0.2.150')).toBeNull();
    await world.db.query('UPDATE rate_limits SET count = 99 WHERE key_hash = $1', [SIGN_IN_BRAKES.address.keyHash('192.0.2.150')]);
    for (const email of ['ana@demo.com', 'luis@demo.com', 'eva@demo.com']) {
      expect(await signIn(world.db, email, PASSWORD, '192.0.2.150')).not.toBeNull();
    }
  });

  it('limit recovery emails per address as well as per email', async () => {
    const from = '198.51.100.120';
    for (let i = 0; i < 20; i++) expect(await allowResetRequest(world.db, `reset-${i}@demo.com`, from)).toBe(true);
    expect(await allowResetRequest(world.db, 'reset-20@demo.com', from)).toBe(false);
    // The refused request did not use up that email: from elsewhere it goes.
    const answers: boolean[] = [];
    for (let i = 0; i < 4; i++) answers.push(await allowResetRequest(world.db, 'reset-20@demo.com', `198.51.100.${130 + i}`));
    expect(answers).toEqual([true, true, true, false]);

    // Over the web, from one address, on two processes: the answer never changes, the emails stop.
    await person('forgot@demo.com');
    const [p1, p2] = [await startProcess(), await startProcess()];
    for (let i = 0; i < 19; i++) {
      expect(await call(i % 2 ? p1 : p2, 'POST', '/api/auth/forgot', { body: { email: `someone-${i}@demo.com` }, from: '198.51.100.140' })).toMatchObject({ status: 200, json: { ok: true, mail: true } });
    }
    mails.length = 0;
    for (const p of [p1, p2]) {
      expect(await call(p, 'POST', '/api/auth/forgot', { body: { email: 'forgot@demo.com' }, from: '198.51.100.140' })).toMatchObject({ status: 200, json: { ok: true, mail: true } });
    }
    // Emails go after the answer: wait for the first, then give a second one time to arrive.
    await vi.waitFor(() => expect(mails).toContain('forgot@demo.com'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mails).toEqual(['forgot@demo.com']);
  });

  it('let no address lock a share link for another, with a backstop per link', async () => {
    const { opened } = await passwordLink('brakes');
    const guesses = await Promise.allSettled(Array.from({ length: 14 }, (_, i) => unlockShareLink(world.db, opened.link, `guess ${i}`, '198.51.100.70')));
    expect(guesses.filter((g) => g.status === 'rejected').length).toBe(14);
    await expect(unlockShareLink(world.db, opened.link, 'a long password', '198.51.100.70')).rejects.toMatchObject({ code: 'share.locked' });
    expect(await unlockShareLink(world.db, opened.link, 'a long password', '203.0.113.70')).toMatch(/^[\w-]{32}$/);
    // Guesses from many addresses: 199 so far.
    await world.db.query('UPDATE rate_limits SET count = 199 WHERE key_hash = $1', [UNLOCK_BRAKES.link.keyHash(opened.link.id)]);
    await expect(unlockShareLink(world.db, opened.link, 'guess 200', '198.51.100.71')).rejects.toMatchObject({ code: 'share.wrong_password' });
    await expect(unlockShareLink(world.db, opened.link, 'a long password', '203.0.113.71')).rejects.toMatchObject({ code: 'share.locked' });
  });

  it('keep only hashes of their keys, and of unlock keys', async () => {
    await signIn(world.db, 'hashed@demo.com', 'not the password', '203.0.113.99');
    const rows = await world.db.query<{ key_hash: string; subject_hash: string | null }>('SELECT * FROM rate_limits');
    const text = JSON.stringify(rows);
    expect(text).not.toContain('hashed@demo.com');
    expect(text).not.toContain('203.0.113.99');
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash))).toBe(true);
    expect(SIGN_IN_BRAKES.email.keyHash('hashed@demo.com')).toBe(sha256('signin-email\nhashed@demo.com'));
    expect(rows.some((r) => r.key_hash === SIGN_IN_BRAKES.email.keyHash('hashed@demo.com') && r.subject_hash === sha256('signin\nhashed@demo.com'))).toBe(true);

    const { opened } = await passwordLink('hashed');
    const key = await unlockShareLink(world.db, opened.link, 'a long password', '203.0.113.99');
    const unlocks = await world.db.query<{ key_hash: string }>('SELECT key_hash FROM share_unlocks WHERE link_id = $1', [opened.link.id]);
    expect(unlocks).toEqual([{ key_hash: sha256(key) }]);
  });
});

describe('state every process shares', () => {
  it('counts sign-in attempts on every process', async () => {
    const [p1, p2] = [await startProcess(), await startProcess()];
    expect(p1.id).not.toBe(p2.id);
    await person('two@demo.com');
    const wrong = [
      ...(await Promise.all(Array.from({ length: 4 }, () => login(p1, 'two@demo.com', 'not the password', { from: '198.51.100.80' })))),
      ...(await Promise.all(Array.from({ length: 4 }, () => login(p2, 'two@demo.com', 'not the password', { from: '198.51.100.80' })))),
    ];
    expect(wrong.every((r) => r.status === 401)).toBe(true);
    expect((await login(p1, 'two@demo.com', PASSWORD, { from: '198.51.100.80' })).status).toBe(401);
    // A visitor cannot pass as another by writing its address on the left.
    expect((await login(p2, 'two@demo.com', PASSWORD, { from: '203.0.113.80, 198.51.100.80' })).status).toBe(401);
    expect((await login(p2, 'two@demo.com', PASSWORD, { from: '198.51.100.80, 203.0.113.80' })).status).toBe(200);
  });

  it('keeps a share link unlocked on every process and after a restart, and counts its guesses on all', async () => {
    const { token } = await passwordLink('everywhere');
    const [p1, p2] = [await startProcess(), await startProcess()];
    const unlocked = await call(p1, 'POST', `/api/shared/${token}/unlock`, { body: { password: 'a long password' }, from: '203.0.113.30' });
    expect(unlocked.status).toBe(200);
    const key = unlocked.json.key as string;
    expect((await call(p2, 'GET', `/api/shared/${token}`, { headers: { 'x-share-key': key } })).status).toBe(200);
    // Both stop; a new one starts on the same database.
    const restarted = await startProcess();
    expect((await call(restarted, 'GET', `/api/shared/${token}`, { headers: { 'x-share-key': key } })).status).toBe(200);
    expect((await call(restarted, 'GET', `/api/shared/${token}`, { headers: { 'x-share-key': 'made-up-key' } })).status).toBe(401);

    for (const p of [p1, p2, p1, p2, p1, p2, p1, p2, p1, p2]) {
      expect((await call(p, 'POST', `/api/shared/${token}/unlock`, { body: { password: 'guess' }, from: '198.51.100.90' })).json.code).toBe('share.wrong_password');
    }
    const locked = await call(restarted, 'POST', `/api/shared/${token}/unlock`, { body: { password: 'a long password' }, from: '198.51.100.90' });
    expect(locked).toMatchObject({ status: 400, json: { code: 'share.locked' } });
  });

  it('limits running answers on every process', async () => {
    const [p1, p2] = [await startProcess(), await startProcess()];
    const cookie = (await login(p1, 'ana@demo.com', PASSWORD, { from: '203.0.113.40' })).cookie;
    expect((await call(p2, 'POST', '/api/me/team', { body: { team: 'demo/spain' }, cookie })).status).toBe(200);
    const [c1, c2, c3] = await Promise.all([1, 2, 3].map(async () => (await call(p1, 'POST', '/api/chat', { body: {}, cookie })).json.id as string));
    closeGate();
    try {
      const first = await send(p1, 'POST', `/api/chat/${c1}/messages`, { body: { text: 'Hello' }, cookie });
      expect(first.status).toBe(200);
      // Another process sees the answer running.
      expect(await call(p2, 'POST', `/api/chat/${c1}/messages`, { body: { text: 'Again' }, cookie })).toMatchObject({ status: 400, json: { code: 'chat.busy' } });
      expect((await call(p2, 'GET', `/api/chat/${c1}`, { cookie })).json.running).toBe(true);
      expect(await call(p2, 'DELETE', `/api/chat/${c1}`, { cookie })).toMatchObject({ status: 400, json: { code: 'chat.busy' } });
      const second = await send(p2, 'POST', `/api/chat/${c2}/messages`, { body: { text: 'Hello' }, cookie });
      expect(second.status).toBe(200);
      // Two answers for one person, wherever they run.
      expect(await call(p1, 'POST', `/api/chat/${c3}/messages`, { body: { text: 'Hello' }, cookie })).toMatchObject({ status: 400, json: { code: 'chat.too_many' } });
      openGate();
      expect(await first.text()).toContain('event: done');
      expect(await second.text()).toContain('event: done');
    } finally {
      openGate();
    }
    expect((await call(p2, 'GET', `/api/chat/${c1}`, { cookie })).json.running).toBe(false);
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = ANY($1)', [[c1, c2]])).length).toBe(0);
    expect(await call(p2, 'POST', `/api/chat/${c3}/messages`, { body: { text: 'Hello' }, cookie })).toMatchObject({ status: 200 });
  });
});

describe('running answers', () => {
  it('stop counting once their process stopped', async () => {
    const [stuck, other1, other2] = [await newConversation(), await newConversation(), await newConversation()];
    // A process that stopped in the middle of three answers left their rows, with heartbeats two minutes old.
    for (const c of [stuck, other1, other2]) {
      await world.db.query(
        `INSERT INTO running_turns (conversation_id, user_id, team_id, process_id, turn_id, heartbeat_at)
         VALUES ($1, $2, $3, 'stopped', gen_random_uuid(), now() - interval '2 minutes')`,
        [c.id, ana.userId, ana.teamId],
      );
    }
    expect(await isTurnRunning(world.db, stuck.id)).toBe(false);
    // Neither the conversation nor the person's limit is held by them.
    const turn = (await claimTurn(world.db, turnOf(stuck.id))) as RunningTurn;
    expect(turn.conversationId).toBe(stuck.id);
    expect(await isTurnRunning(world.db, stuck.id)).toBe(true);
    await turn.release();
    expect(await isTurnRunning(world.db, stuck.id)).toBe(false);
    // Housekeeping deletes what is left.
    expect((await sweep(world.db)).running_turns).toBeGreaterThanOrEqual(2);
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = ANY($1)', [[other1.id, other2.id]])).length).toBe(0);
  });

  it('refresh their heartbeat while they run and delete their row when they end', async () => {
    const conv = await newConversation();
    const turn = (await claimTurn(world.db, turnOf(conv.id), { heartbeatMs: 20 })) as RunningTurn;
    await world.db.query(`UPDATE running_turns SET heartbeat_at = now() - interval '50 seconds' WHERE conversation_id = $1`, [conv.id]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const row = await world.db.query<{ age: number; process_id: string }>(
      'SELECT extract(epoch FROM now() - heartbeat_at)::float8 AS age, process_id FROM running_turns WHERE conversation_id = $1',
      [conv.id],
    );
    expect(row[0]!.age).toBeLessThan(5);
    expect(row[0]!.process_id).toBe(PROCESS_ID);
    await turn.release();
    expect((await world.db.query('SELECT 1 FROM running_turns WHERE conversation_id = $1', [conv.id])).length).toBe(0);
  });

  it('are at most two per person and six per team, counting other processes', async () => {
    const convs = await Promise.all(Array.from({ length: 8 }, () => newConversation()));
    const elsewhere = (conversationId: string, userId: string) =>
      world.db.query(`INSERT INTO running_turns (conversation_id, user_id, team_id, process_id, turn_id) VALUES ($1, $2, $3, 'elsewhere', gen_random_uuid())`, [
        conversationId,
        userId,
        ana.teamId,
      ]);
    try {
      // Two of Ana's answers run on another process.
      await elsewhere(convs[0]!.id, ana.userId);
      await elsewhere(convs[1]!.id, ana.userId);
      expect(await claimTurn(world.db, turnOf(convs[7]!.id))).toBe('too_many');
      expect(await claimTurn(world.db, turnOf(convs[0]!.id))).toBe('busy');
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = $1', [convs[1]!.id]);
      // Five more people of the team wait for an answer: six in the team.
      for (const c of convs.slice(1, 6)) await elsewhere(c.id, randomUUID());
      expect(await claimTurn(world.db, turnOf(convs[7]!.id))).toBe('too_many');
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = $1', [convs[5]!.id]);
      const turn = (await claimTurn(world.db, turnOf(convs[7]!.id))) as RunningTurn;
      expect(turn.conversationId).toBe(convs[7]!.id);
      await turn.release();
    } finally {
      await world.db.query('DELETE FROM running_turns WHERE conversation_id = ANY($1)', [convs.map((c) => c.id)]);
    }
  });

  it('are freed at once when their process stops', async () => {
    const conv = await newConversation();
    const turn = (await claimTurn(world.db, turnOf(conv.id))) as RunningTurn;
    expect(await releaseProcessTurns(world.db)).toBe(1);
    expect(await isTurnRunning(world.db, conv.id)).toBe(false);
    await turn.release();
  });

  it('let housekeeping delete ended brake windows and expired unlock keys', async () => {
    const { opened } = await passwordLink('expiring');
    const key = await unlockShareLink(world.db, opened.link, 'a long password', '203.0.113.60');
    await world.db.query(`UPDATE share_unlocks SET expires_at = now() - interval '1 second' WHERE key_hash = $1`, [sha256(key)]);
    await world.db.query(`UPDATE rate_limits SET window_end = now() - interval '1 second'`);
    const swept = await sweep(world.db);
    expect(swept.share_unlocks).toBe(1);
    expect(swept.rate_limits).toBeGreaterThan(0);
    expect((await world.db.query('SELECT 1 FROM rate_limits')).length).toBe(0);
  });
});
