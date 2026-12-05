import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { BetaMessage, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createApp } from '../src/app.js';
import { createToken, createUser, removeMember, setMember } from '../src/admin.js';
import { authenticate, type Principal } from '../src/auth.js';
import type { ModelCall } from '../src/ai/agent.js';
import type { AnalysisAnswer } from '../src/ai/analysis.js';
import { Conversations } from '../src/ai/conversations.js';
import { saveAiSettings, setTeamAiLimit } from '../src/ai/settings.js';
import { Investigations, runDueInvestigations } from '../src/investigations/service.js';
import type { Mailer, MailMessage } from '../src/mail.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Scheduled investigations: a question the analysis assistant asks again on
 * a schedule, as the person who set it, emailing its answer; with a
 * condition, only when the assistant finds that it holds. A scripted model
 * stands in for the API.
 *
 * Team demo/spain: Ana (lead), Luis (viewer) and Marta (editor).
 */

const KEY = 'sk-ant-test-0123456789abcdef';
let world: World;
const who: Record<string, Principal> = {};
const outbox: MailMessage[] = [];
const mailer: Mailer = { send: async (m) => void outbox.push(m) };
const of = (name: string, m: Mailer | null = mailer) => new Investigations(world.services, who[name]!, m ?? undefined);

/** What the model says next, in order; and every request it got. */
const replies: { content: unknown[]; stop_reason: BetaMessage['stop_reason'] }[] = [];
const seen: BetaMessageStreamParams[] = [];
const model = (): ModelCall => async (params, on) => {
  seen.push(JSON.parse(JSON.stringify(params)) as BetaMessageStreamParams);
  const reply = replies.shift();
  if (!reply) throw new Error('No scripted reply left');
  for (const b of reply.content as { type: string; text?: string; id?: string; name?: string }[]) {
    if (b.type === 'text') {
      on.onBlock('text', {});
      on.onText(b.text ?? '');
    } else if (b.type === 'tool_use') on.onBlock('tool', { id: b.id!, name: b.name! });
  }
  return {
    id: `msg_${seen.length}`,
    type: 'message',
    role: 'assistant',
    model: params.model,
    content: reply.content,
    stop_reason: reply.stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
};
const ai = { model };

const answer = (over: Partial<AnalysisAnswer> = {}): AnalysisAnswer => ({
  conclusion: 'Returns rose to 6.1 %, from 4.3 % the week before.',
  findings: [{ text: 'The North store returned the most.', confidence: 'likely', evidence: [] }],
  ruled_out: [],
  unverified: ['Why customers returned them.'],
  next_step: 'Look at the North store’s returns by product.',
  visuals: [],
  ...over,
});
/** The model answers at once: the answer ends the turn. */
const answers = (a: AnalysisAnswer) => {
  replies.push({ content: [{ type: 'tool_use', id: `toolu_${replies.length}_${Date.now()}`, name: 'submit_analysis', input: a }], stop_reason: 'tool_use' });
};

/** Runs what is due at the investigation's next time. */
const runNext = async (id: string, m: Mailer = mailer) => {
  const [row] = await world.db.query<{ next_run_at: Date }>('SELECT next_run_at FROM analysis_schedules WHERE id = $1', [id]);
  return runDueInvestigations(world.services, m, ai, new Date(new Date(row!.next_run_at).getTime() + 60_000));
};
const rowOf = async (id: string) =>
  (
    await world.db.query<{ paused: boolean; last_status: string | null; last_error: string | null; last_conversation_id: string | null }>(
      'SELECT paused, last_status, last_error, last_conversation_id FROM analysis_schedules WHERE id = $1',
      [id],
    )
  )[0]!;

const weekly = { question: 'How did returns go last week, and why?', frequency: 'weekly', weekday: 1, hour: 8, recipients: ['ana@demo.com', 'luis@demo.com'], language: 'en' };

beforeAll(async () => {
  world = await buildWorld();
  await createUser(world.db, { email: 'marta@demo.com', name: 'Marta' });
  await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  for (const [key, email] of [
    ['ana', 'ana@demo.com'],
    ['luis', 'luis@demo.com'],
    ['marta', 'marta@demo.com'],
  ] as const) {
    who[key] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email })).token))!;
  }
});
afterAll(async () => {
  await world?.db.close();
});

describe('setting one', () => {
  it('needs email and the assistant', async () => {
    await expect(of('ana', null).create(weekly)).rejects.toThrow(/Email is not set up/);
    await expect(of('ana').create(weekly)).rejects.toThrow(/assistant is not set up/);
    expect(await of('ana').list()).toMatchObject({ mail: true, ai: false, items: [] });
    await saveAiSettings(world.db, world.services.pool.box, { organizationId: who['ana']!.organizationId, userId: who['ana']!.userId, apiKey: KEY });
    expect(await of('ana').list()).toMatchObject({ mail: true, ai: true, time_zone: 'Europe/Madrid', max_usd: 1.5 });
  });

  it('refuses what does not fit: no question, every hour, people outside the team', async () => {
    await expect(of('ana').create({ ...weekly, question: '  ' })).rejects.toThrow(/Write the question/);
    await expect(of('ana').create({ ...weekly, frequency: 'hourly' })).rejects.toThrow(/once a day at most/);
    await expect(of('ana').create({ ...weekly, recipients: ['eva@demo.com'] })).rejects.toThrow(/members of the team only: eva@demo.com is not/);
    await expect(of('ana').create({ ...weekly, recipients: [] })).rejects.toThrow(/Choose 1 to 20 people/);
    await expect(of('ana').create({ ...weekly, alert_when: 'x'.repeat(501) })).rejects.toThrow(/at most 500 characters/);
  });

  it('is saved with its next time, and only its owner sees it', async () => {
    const created = await of('ana').create(weekly);
    expect(created).toMatchObject({ question: weekly.question, alert_when: null, frequency: 'weekly', weekday: 1, hour: 8, paused: false, last_status: null, last_conversation: null });
    expect(created.recipients.map((r) => r.email)).toEqual(['ana@demo.com', 'luis@demo.com']);
    expect(new Date(created.next_run_at!).getUTCDay()).toBe(1);
    expect((await of('marta').list()).items).toEqual([]);
    await expect(of('marta').update(created.id, { paused: true })).rejects.toThrow(/no such investigation/);
    await expect(of('marta').remove(created.id)).rejects.toThrow(/no such investigation/);
  });
});

describe('a run', () => {
  it('asks the question as its owner, keeps the answer as their conversation, and emails it', async () => {
    const [item] = (await of('ana').list()).items;
    answers(answer());
    outbox.length = 0;
    seen.length = 0;
    // Two processes look at once: one runs it.
    const [a, b] = await Promise.all([runNext(item!.id), runDueInvestigations(world.services, mailer, ai, new Date(new Date(item!.next_run_at!).getTime() + 60_000))]);
    expect(a.sent + b.sent).toBe(1);
    expect(outbox.map((m) => m.to).sort()).toEqual(['ana@demo.com', 'luis@demo.com']);
    const toAna = outbox.find((m) => m.to === 'ana@demo.com')!;
    const toLuis = outbox.find((m) => m.to === 'luis@demo.com')!;
    expect(toAna.subject).toBe('Investigation: How did returns go last week, and why?');
    expect(toAna.text).toContain('Returns rose to 6.1 %, from 4.3 % the week before.');
    expect(toAna.text).toContain('- The North store returned the most. (likely)');
    expect(toAna.text).toContain('What it could not check:\n- Why customers returned them.');
    expect(toAna.text).toContain('Next step: Look at the North store’s returns by product.');
    expect(toAna.text).toContain('Every Monday at 08:00 (Europe/Madrid), because Ana scheduled this question in Spain.');
    expect(toAna.headers?.['List-Unsubscribe']).toMatch(/^<http:\/\/127\.0\.0\.1:4000\/unsubscribe\/[\w-]+>$/);
    // Only its owner opens the whole answer: it is their conversation.
    const row = await rowOf(item!.id);
    expect(row).toMatchObject({ last_status: 'sent', last_error: null, paused: false });
    expect(toAna.text).toContain(`Open the whole answer: http://127.0.0.1:4000/analysis?chat=${row.last_conversation_id}`);
    expect(toLuis.text).not.toContain('/analysis?chat=');
    const conv = await new Conversations(world.db, who['ana']!).get(row.last_conversation_id!);
    expect(conv).toMatchObject({ mode: 'analysis', title: weekly.question });
    // The assistant was told nobody is there to answer back, in the person's language.
    const context = JSON.stringify(seen[0]!.messages);
    expect(context).toContain('This question runs on a schedule (Every Monday at 08:00 (Europe/Madrid))');
    expect(context).toContain('Do not ask a question back');
    expect(context).toContain('Interface language: English');
  });

  it('records an answer that never came, and sends nothing', async () => {
    const [item] = (await of('ana').list()).items;
    replies.push({ content: [{ type: 'text', text: 'Which week do you mean?' }], stop_reason: 'end_turn' });
    outbox.length = 0;
    expect(await runNext(item!.id)).toEqual({ sent: 0, quiet: 0, failed: 1 });
    expect(await rowOf(item!.id)).toMatchObject({ last_status: 'failed', last_error: 'no_answer', paused: false });
    expect(outbox).toEqual([]);
  });

  it('with a condition: the answer must say whether it holds, and goes only when it does', async () => {
    const [item] = (await of('ana').list()).items;
    const changed = await of('ana').update(item!.id, { alert_when: 'returns go above 5 %' });
    expect(changed.alert_when).toBe('returns go above 5 %');
    // Without saying whether it holds, the answer is sent back; then it does not hold.
    replies.push({ content: [{ type: 'tool_use', id: 'toolu_x1', name: 'submit_analysis', input: answer() }], stop_reason: 'tool_use' });
    answers(answer({ alert: { holds: false, why: 'Returns were 4.2 %.' } }));
    outbox.length = 0;
    seen.length = 0;
    expect(await runNext(item!.id)).toEqual({ sent: 0, quiet: 1, failed: 0 });
    expect(outbox).toEqual([]);
    expect(await rowOf(item!.id)).toMatchObject({ last_status: 'quiet', last_error: null });
    expect(JSON.stringify(seen[0]!.messages)).toContain('wants an email only when this holds, in their words: \\"returns go above 5 %\\"');
    expect(JSON.stringify(seen[1]!.messages)).toContain('add alert, with holds');
    // It holds: the email says so first, with the warning sign.
    answers(answer({ alert: { holds: true, why: 'Returns were 6.1 %, above 5 %.' } }));
    expect(await runNext(item!.id)).toEqual({ sent: 1, quiet: 0, failed: 0 });
    const mail = outbox.find((m) => m.to === 'ana@demo.com')!;
    expect(mail.subject).toBe('⚠ Investigation: How did returns go last week, and why?');
    expect(mail.text).toContain('⚠ Returns were 6.1 %, above 5 %.');
    expect(mail.text).toContain('It is sent only when: returns go above 5 %');
    expect(mail.html).toContain('#fffbeb');
  });

  it('waits when the team has spent its assistant budget', async () => {
    const [item] = (await of('ana').list()).items;
    await setTeamAiLimit(world.db, who['ana']!.teamId, 0.01);
    outbox.length = 0;
    expect(await runNext(item!.id)).toEqual({ sent: 0, quiet: 0, failed: 1 });
    expect(await rowOf(item!.id)).toMatchObject({ last_status: 'failed', last_error: 'budget', paused: false });
    expect(outbox).toEqual([]);
    await setTeamAiLimit(world.db, who['ana']!.teamId, 100);
  });

  it('runs at the next check when asked, and not while paused', async () => {
    const [item] = (await of('ana').list()).items;
    const asked = await of('ana').runNow(item!.id);
    expect(new Date(asked.next_run_at!).getTime()).toBeLessThanOrEqual(Date.now());
    await of('ana').update(item!.id, { paused: true });
    await expect(of('ana').runNow(item!.id)).rejects.toThrow(/Resume it first/);
    expect(await runDueInvestigations(world.services, mailer, ai)).toEqual({ sent: 0, quiet: 0, failed: 0 });
    const resumed = await of('ana').update(item!.id, { paused: false });
    expect(new Date(resumed.next_run_at!).getTime()).toBeGreaterThan(Date.now());
  });

  it('shares each answer with the team when asked: everyone it goes to opens it', async () => {
    const [item] = (await of('ana').list()).items;
    const changed = await of('ana').update(item!.id, { share: true, alert_when: null });
    expect(changed.share).toBe(true);
    answers(answer());
    outbox.length = 0;
    expect(await runNext(item!.id)).toEqual({ sent: 1, quiet: 0, failed: 0 });
    const row = await rowOf(item!.id);
    expect(outbox.map((m) => m.text.includes(`/analysis?chat=${row.last_conversation_id}`))).toEqual([true, true]);
    const [conv] = await world.db.query<{ shared_at: Date | null }>('SELECT shared_at FROM conversations WHERE id = $1', [row.last_conversation_id]);
    expect(conv!.shared_at).not.toBeNull();
    await of('ana').update(item!.id, { share: false });
  });

  it('stops when its owner leaves the team', async () => {
    // Ana's runs at the same time: out of the way.
    await of('ana').update((await of('ana').list()).items[0]!.id, { paused: true });
    const created = await of('marta').create({ ...weekly, recipients: ['marta@demo.com', 'ana@demo.com'] });
    await removeMember(world.db, { team: 'demo/spain', email: 'marta@demo.com' });
    expect(await runNext(created.id)).toEqual({ sent: 0, quiet: 0, failed: 1 });
    expect(await rowOf(created.id)).toMatchObject({ last_status: 'failed', last_error: 'owner_left', paused: true });
    await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  });
});

describe('over HTTP', () => {
  let app: Hono;
  const ORIGIN = 'http://localhost';
  const req = async (method: string, path: string, body?: unknown, cookie = '') => {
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
    return { status: res.status, json, text, cookie: set ? set.split(';')[0]! : cookie };
  };

  beforeAll(() => {
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', mailer, ai: { model } }).app as unknown as Hono;
  });

  it('is set, changed, run and deleted by its owner, each recorded in the activity log', async () => {
    expect((await req('GET', '/api/investigations')).status).toBe(401);
    let luis = (await req('POST', '/api/auth/login', { email: 'luis@demo.com', password: PASSWORD })).cookie;
    luis = (await req('POST', '/api/me/team', { team: 'demo/spain' }, luis)).cookie;
    const page = await req('GET', '/api/investigations', undefined, luis);
    expect(page.json).toMatchObject({ mail: true, ai: true, items: [] });
    expect(page.json.audience.map((m: { email: string }) => m.email)).toContain('luis@demo.com');
    const created = await req('POST', '/api/investigations', { ...weekly, recipients: ['luis@demo.com'], alert_when: 'sales fall' }, luis);
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect((await req('PUT', `/api/investigations/${id}`, { hour: 9 }, luis)).json.hour).toBe(9);
    expect((await req('POST', `/api/investigations/${id}/run`, undefined, luis)).status).toBe(200);
    expect((await req('DELETE', `/api/investigations/${id}`, undefined, luis)).json).toEqual({ ok: true });
    const logged = await world.db.query<{ action: string; details: Record<string, unknown> }>(
      "SELECT action, details FROM audit_log WHERE action LIKE 'investigation.%' AND action <> 'investigation.unsubscribe' ORDER BY id",
    );
    expect(logged.map((l) => l.action)).toEqual(['investigation.create', 'investigation.update', 'investigation.delete']);
    expect(logged[0]!.details).toMatchObject({ question: weekly.question, alert_when: 'sales fall', frequency: 'weekly', recipients: 1 });
  });

  it('stops for whoever holds the link in an email', async () => {
    const [item] = (await of('ana').list()).items;
    const [{ token }] = (await world.db.query<{ token: string }>(
      "SELECT r.token FROM analysis_schedule_recipients r JOIN users u ON u.id = r.user_id WHERE r.schedule_id = $1 AND u.email = 'luis@demo.com'",
      [item!.id],
    )) as [{ token: string }];
    const asked = await req('GET', `/unsubscribe/${token}`);
    expect(asked.status).toBe(200);
    expect(asked.text).toContain('Stop receiving “How did returns go last week, and why?”?');
    expect(asked.text).toContain('luis@demo.com gets');
    const done = await req('POST', `/unsubscribe/${token}`);
    expect(done.text).toContain('luis@demo.com will not get');
    expect((await of('ana').list()).items[0]!.recipients.map((r) => r.email)).toEqual(['ana@demo.com']);
    const logged = await world.db.query<{ action: string; target: string }>("SELECT action, target FROM audit_log WHERE action = 'investigation.unsubscribe'");
    expect(logged).toEqual([{ action: 'investigation.unsubscribe', target: 'How did returns go last week, and why?' }]);
    expect((await req('GET', `/unsubscribe/${token}`)).status).toBe(404);
  });
});
