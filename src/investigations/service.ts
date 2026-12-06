import { randomBytes, randomUUID } from 'node:crypto';
import { principalFor, type Principal } from '../auth.js';
import { runTurn, type ModelCall, type ToolBox } from '../ai/agent.js';
import { ANALYSIS_BUDGET, type AnalysisAnswer } from '../ai/analysis.js';
import { Conversations } from '../ai/conversations.js';
import { modelFor } from '../ai/models.js';
import { contextMessage } from '../ai/prompt.js';
import { aiCredentials } from '../ai/settings.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { listGuides } from '../guides.js';
import type { Mailer, MailMessage } from '../mail.js';
import type { McpServices } from '../mcp.js';
import { describeWhen } from '../schedules/mail.js';
import { nextRun, parseWhen, type Frequency, type When } from '../schedules/when.js';
import { todayIn } from '../shared/template.js';
import { claimTurn } from '../turns.js';
import { teamRegion } from '../workspace.js';
import { attentionOf, investigationMail, shortQuestion } from './mail.js';

/**
 * Scheduled investigations: a question for the analysis assistant, asked
 * again on a schedule (every day, Monday to Friday, weekly or monthly, at an
 * hour of the team's time zone) as the person who set it, read-only and with
 * the budget of any question. Each run is a conversation of theirs, with its
 * evidence, and its answer goes by email to the members of the team they
 * chose. With a condition in their words ("only when returns go above 5 %"),
 * the assistant says whether it holds, and the email goes only when it does:
 * an alert that reads the data the way a person would.
 *
 * Every run spends the team's assistant budget, so a person has a few of
 * them, a team a few more, and none runs more than once a day. A run that
 * finds the team's budget spent says so and waits for its next time; one
 * that finds the person already running several answers is tried again a
 * few minutes later. Each run is claimed by moving next_run_at in one
 * statement, so with several server processes only one runs it.
 */

export const MAX_PER_PERSON = 5;
export const MAX_PER_TEAM = 20;
export const MAX_QUESTION = 2_000;
export const MAX_CONDITION = 500;
export const MAX_RECIPIENTS = 20;
/** How long one run may take: the analysis budget's time, and a margin. */
const RUN_LIMIT_MS = (ANALYSIS_BUDGET.seconds + 90) * 1000;
/** A run that found the person running the most answers at once is tried again this much later. */
const RETRY_MS = 5 * 60_000;

/** Why a run failed: the web app says it in the person's language. */
export type InvestigationError = 'owner_left' | 'no_ai' | 'no_recipients' | 'budget' | 'no_answer' | 'failed' | 'send_failed';

interface Row {
  id: string;
  team_id: string;
  created_by: string;
  created_by_name: string;
  question: string;
  alert_when: string | null;
  language: string;
  frequency: Frequency;
  weekday: number | null;
  month_day: number | null;
  hour: number;
  paused: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  last_status: 'sent' | 'quiet' | 'failed' | null;
  last_error: string | null;
  last_conversation_id: string | null;
  /** Each answer is shared with the team, so everyone it goes to opens it. */
  share: boolean;
}

const SELECT = 'SELECT s.*, u.name AS created_by_name FROM analysis_schedules s JOIN users u ON u.id = s.created_by';
const whenOf = (r: Pick<Row, 'frequency' | 'weekday' | 'month_day' | 'hour'>): When => ({ frequency: r.frequency, weekday: r.weekday, month_day: r.month_day, hour: r.hour });
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());
const stopKey = () => randomBytes(24).toString('base64url');
const languageOf = (v: unknown, fallback: string): 'en' | 'es' => (typeof v === 'string' && /^(en|es)$/.test(v) ? (v as 'en' | 'es') : fallback.toLowerCase().startsWith('es') ? 'es' : 'en');

/** The input of an investigation from a request: every field optional when changing one. */
export interface InvestigationInput {
  question?: unknown;
  alert_when?: unknown;
  frequency?: unknown;
  weekday?: unknown;
  month_day?: unknown;
  hour?: unknown;
  recipients?: unknown;
  paused?: unknown;
  /** The interface language: the answers and the emails are in it. */
  language?: unknown;
  /** Share each answer with the team. */
  share?: unknown;
}

function parseQuestion(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.length > MAX_QUESTION) {
    throw new UserError(`Write the question, in at most ${MAX_QUESTION} characters.`, 'invalid', 'investigation.bad_question', { p1: MAX_QUESTION });
  }
  return v.trim();
}

/** When the person wants an email, in their words; null: every time. */
function parseCondition(v: unknown): string | null {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return null;
  if (typeof v !== 'string' || v.length > MAX_CONDITION) {
    throw new UserError(`Say when to send it in at most ${MAX_CONDITION} characters.`, 'invalid', 'investigation.bad_condition', { p1: MAX_CONDITION });
  }
  return v.trim();
}

/** How often it runs: as a scheduled delivery, but never more than once a day. */
function parseSchedule(input: InvestigationInput): When {
  if (input.frequency === 'hourly') throw new UserError('An investigation runs once a day at most.', 'invalid', 'investigation.hourly');
  return parseWhen(input);
}

async function saveRecipients(tx: Db, id: string, users: string[]) {
  await tx.query('DELETE FROM analysis_schedule_recipients WHERE schedule_id = $1 AND NOT (user_id = ANY($2::uuid[]))', [id, users]);
  for (const user of users) {
    await tx.query('INSERT INTO analysis_schedule_recipients (schedule_id, user_id, token) VALUES ($1, $2, $3) ON CONFLICT (schedule_id, user_id) DO NOTHING', [id, user, stopKey()]);
  }
}

export class Investigations {
  readonly #s: McpServices;
  readonly #who: Principal;
  readonly #mailer: Mailer | undefined;

  constructor(services: McpServices, who: Principal, mailer?: Mailer) {
    this.#s = services;
    this.#who = who;
    this.#mailer = mailer;
  }

  /** The members of the team: the people an investigation's answers can go to. */
  async #members() {
    return this.#s.db.query<{ user_id: string; email: string; name: string }>(
      'SELECT u.id AS user_id, u.email, u.name FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 ORDER BY lower(u.name), u.email',
      [this.#who.teamId],
    );
  }

  async #recipients(input: unknown): Promise<string[]> {
    if (!Array.isArray(input) || input.length === 0 || input.length > MAX_RECIPIENTS || !input.every((e) => typeof e === 'string')) {
      throw new UserError(`Choose 1 to ${MAX_RECIPIENTS} people of the team.`, 'invalid', 'investigation.bad_recipients', { p1: MAX_RECIPIENTS });
    }
    const members = new Map((await this.#members()).map((m) => [m.email.toLowerCase(), m.user_id]));
    const emails = [...new Set((input as string[]).map((e) => e.trim().toLowerCase()))];
    const outside = emails.filter((e) => !members.has(e));
    // The assistant reads all of the team's data: its answers stay in the team.
    if (outside.length) {
      throw new UserError(`An investigation goes to members of the team only: ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} not.`, 'invalid', 'investigation.not_member', {
        p1: outside.join(', '),
      });
    }
    return emails.map((e) => members.get(e)!);
  }

  async #peopleOf(ids: string[]) {
    const out = new Map(ids.map((id) => [id, [] as { email: string; name: string }[]]));
    if (!ids.length) return out;
    const rows = await this.#s.db.query<{ schedule_id: string; email: string; name: string }>(
      `SELECT r.schedule_id, u.email, u.name FROM analysis_schedule_recipients r JOIN users u ON u.id = r.user_id
        WHERE r.schedule_id = ANY($1::uuid[]) ORDER BY lower(u.name), u.email`,
      [ids],
    );
    for (const r of rows) out.get(r.schedule_id)!.push({ email: r.email, name: r.name });
    return out;
  }

  #view(r: Row, people: { email: string; name: string }[]) {
    return {
      id: r.id,
      question: r.question,
      alert_when: r.alert_when,
      share: r.share,
      frequency: r.frequency,
      weekday: r.weekday,
      month_day: r.month_day,
      hour: r.hour,
      paused: r.paused,
      recipients: people,
      next_run_at: iso(r.next_run_at),
      last_run_at: iso(r.last_run_at),
      last_status: r.last_status,
      last_error: r.last_error as InvestigationError | null,
      // The answer of the last run: a conversation of the person's.
      last_conversation: r.last_conversation_id,
    };
  }

  /** The person's investigations in this team, and what setting one needs. */
  async list() {
    const rows = await this.#s.db.query<Row>(`${SELECT} WHERE s.team_id = $1 AND s.created_by = $2 ORDER BY s.created_at`, [this.#who.teamId, this.#who.userId]);
    const people = await this.#peopleOf(rows.map((r) => r.id));
    const region = await teamRegion(this.#s, this.#who.teamId);
    return {
      mail: Boolean(this.#mailer),
      ai: Boolean(await aiCredentials(this.#s.db, this.#s.pool.box, this.#who.organizationId)),
      time_zone: region.timeZone,
      audience: (await this.#members()).map(({ email, name }) => ({ email, name })),
      // What a run may spend of the team's assistant budget, at most.
      max_usd: ANALYSIS_BUDGET.usd,
      max_per_person: MAX_PER_PERSON,
      items: rows.map((r) => this.#view(r, people.get(r.id)!)),
    };
  }

  async #one(id: string) {
    const rows = /^[0-9a-f-]{36}$/i.test(id) ? await this.#s.db.query<Row>(`${SELECT} WHERE s.id = $1 AND s.team_id = $2 AND s.created_by = $3`, [id, this.#who.teamId, this.#who.userId]) : [];
    const r = rows[0];
    if (!r) throw new UserError('There is no such investigation.', 'not_found', 'investigation.not_found');
    return r;
  }

  async #get(id: string) {
    const r = await this.#one(id);
    return this.#view(r, (await this.#peopleOf([r.id])).get(r.id)!);
  }

  async create(input: InvestigationInput) {
    if (!this.#mailer) throw new UserError('Email is not set up in this installation (SMTP_URL), so nothing can be sent.', 'invalid', 'schedule.no_mail');
    if (!(await aiCredentials(this.#s.db, this.#s.pool.box, this.#who.organizationId))) {
      throw new UserError('The assistant is not set up for this organization.', 'invalid', 'ai.not_configured');
    }
    const question = parseQuestion(input.question);
    const alertWhen = parseCondition(input.alert_when);
    const when = parseSchedule(input);
    const recipients = await this.#recipients(input.recipients);
    const region = await teamRegion(this.#s, this.#who.teamId);
    const id = randomUUID();
    await this.#s.db.transaction(async (tx) => {
      // Counted with the team's row locked, so two at once do not pass the limits.
      await tx.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [this.#who.teamId]);
      const [counts] = await tx.query<{ mine: number; team: number }>(
        'SELECT count(*) FILTER (WHERE created_by = $2)::int AS mine, count(*)::int AS team FROM analysis_schedules WHERE team_id = $1',
        [this.#who.teamId, this.#who.userId],
      );
      if (counts!.mine >= MAX_PER_PERSON) {
        throw new UserError(`You already have ${MAX_PER_PERSON} scheduled investigations; remove one first.`, 'invalid', 'investigation.too_many', { p1: MAX_PER_PERSON });
      }
      if (counts!.team >= MAX_PER_TEAM) {
        throw new UserError(`This team already has ${MAX_PER_TEAM} scheduled investigations.`, 'invalid', 'investigation.too_many_team', { p1: MAX_PER_TEAM });
      }
      await tx.query(
        `INSERT INTO analysis_schedules (id, team_id, created_by, question, alert_when, language, frequency, weekday, month_day, hour, next_run_at, share)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          id,
          this.#who.teamId,
          this.#who.userId,
          question,
          alertWhen,
          languageOf(input.language, region.locale),
          when.frequency,
          when.weekday,
          when.month_day,
          when.hour,
          nextRun(when, region.timeZone, new Date()),
          input.share === true,
        ],
      );
      await saveRecipients(tx, id, recipients);
    });
    return this.#get(id);
  }

  /** Changes an investigation: its question, when to send it, its schedule, who gets it, or pauses it. */
  async update(id: string, input: InvestigationInput) {
    const r = await this.#one(id);
    const question = input.question !== undefined ? parseQuestion(input.question) : r.question;
    const alertWhen = input.alert_when !== undefined ? parseCondition(input.alert_when) : r.alert_when;
    const timing = ['frequency', 'weekday', 'month_day', 'hour'].some((k) => input[k as keyof InvestigationInput] !== undefined);
    const when = timing ? parseSchedule({ ...whenOf(r), ...input }) : whenOf(r);
    const recipients = input.recipients !== undefined ? await this.#recipients(input.recipients) : null;
    if (input.paused !== undefined && typeof input.paused !== 'boolean') throw new UserError('paused must be true or false.', 'invalid', 'schedule.bad_paused');
    const paused = (input.paused as boolean | undefined) ?? r.paused;
    const share = input.share === undefined ? r.share : input.share === true;
    // A new time, or one started again, counts from now: what was missed meanwhile does not run.
    const next = timing || (r.paused && !paused) ? nextRun(when, (await teamRegion(this.#s, r.team_id)).timeZone, new Date()) : new Date(r.next_run_at);
    await this.#s.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE analysis_schedules SET question = $2, alert_when = $3, frequency = $4, weekday = $5, month_day = $6, hour = $7, paused = $8, next_run_at = $9,
                language = $10, share = $11, last_error = CASE WHEN $8 THEN last_error ELSE NULL END
          WHERE id = $1`,
        [id, question, alertWhen, when.frequency, when.weekday, when.month_day, when.hour, paused, next, input.language !== undefined ? languageOf(input.language, r.language) : r.language, share],
      );
      if (recipients) await saveRecipients(tx, id, recipients);
    });
    return this.#get(id);
  }

  async remove(id: string) {
    const r = await this.#one(id);
    await this.#s.db.query('DELETE FROM analysis_schedules WHERE id = $1', [r.id]);
    return { id: r.id, question: r.question };
  }

  /** Runs it at the next check, within a minute, as at its time: the answer comes as a conversation and by email. */
  async runNow(id: string) {
    const r = await this.#one(id);
    if (r.paused) throw new UserError('Resume it first.', 'invalid', 'investigation.paused');
    await this.#s.db.query('UPDATE analysis_schedules SET next_run_at = now() WHERE id = $1', [r.id]);
    return this.#get(id);
  }
}

/** How the assistant is reached for scheduled runs; tests pass a scripted model. */
export interface InvestigationAi {
  model?: ((apiKey: string) => ModelCall) | undefined;
  toolBox?: ((services: McpServices, who: Principal) => Promise<ToolBox>) | undefined;
}

type Outcome = { status: 'sent' | 'quiet' | 'failed'; error: InvestigationError | null; pause?: boolean } | { retry: true };

const failure = (error: InvestigationError, pause = false): Outcome => ({ status: 'failed', error, pause });

/** One run: the question asked as the person who set it, then the email, when it is called for. */
async function runOne(services: McpServices, mailer: Mailer, ai: InvestigationAi, r: Row): Promise<Outcome> {
  const db = services.db;
  const who = await principalFor(db, r.created_by, r.team_id);
  if (!who) return failure('owner_left', true);
  const creds = await aiCredentials(db, services.pool.box, who.organizationId);
  if (!creds) return failure('no_ai');
  // People who left the team since are left out.
  const people = await db.query<{ user_id: string; token: string; email: string }>(
    `SELECT r.user_id, r.token, u.email FROM analysis_schedule_recipients r
       JOIN users u ON u.id = r.user_id
       JOIN team_members m ON m.user_id = r.user_id AND m.team_id = $2
      WHERE r.schedule_id = $1 ORDER BY u.email`,
    [r.id, r.team_id],
  );
  if (!people.length) return failure('no_recipients');

  const region = await teamRegion(services, r.team_id);
  const conversations = new Conversations(db, who);
  const conv = await conversations.create({ model: creds.model, dashboardId: null, mode: 'analysis' });
  const turn = await claimTurn(db, { conversationId: conv.id, userId: who.userId, teamId: who.teamId });
  if (turn === 'busy' || turn === 'too_many') {
    await conversations.remove(conv.id);
    await db.query('UPDATE analysis_schedules SET next_run_at = $2 WHERE id = $1', [r.id, new Date(Date.now() + RETRY_MS)]);
    return { retry: true };
  }

  // What the platform says for the run: the team's place and guides, and that nobody is there to answer back.
  const guides = await listGuides(db, who.teamId);
  const context = [
    contextMessage({
      language: r.language,
      ...(guides.length ? { guides } : {}),
      region: { today: todayIn(region.timeZone), timeZone: region.timeZone, currency: region.currency, locale: region.locale },
    }),
    `- This question runs on a schedule (${describeWhen(whenOf(r), region.timeZone, { locale: 'en', timeZone: region.timeZone })}): the person set it and is not here to reply. Do not ask a question back: take the most sensible reading, say so in unverified, and answer with submit_analysis.`,
    ...(r.alert_when
      ? [
          `- The person wants an email only when this holds, in their words: ${JSON.stringify(r.alert_when)}. In submit_analysis, set alert.holds to true only when the data shows it now, and give in alert.why what it shows, with its figures.`,
        ]
      : []),
  ].join('\n');

  const got: { answer: AnalysisAnswer | null; limit: boolean; error: boolean } = { answer: null, limit: false, error: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RUN_LIMIT_MS);
  try {
    await runTurn(
      {
        services,
        who,
        conversations,
        model: modelFor(creds, ai.model),
        provider: creds.provider,
        ...(creds.price ? { price: creds.price } : {}),
        ...(ai.toolBox ? { toolBox: ai.toolBox } : {}),
      },
      { conversation: conv, text: r.question, context, requireAlert: r.alert_when !== null, unattended: true },
      (e) => {
        if (e.type === 'analysis') got.answer = e.answer;
        else if (e.type === 'notice' && e.code === 'limit') got.limit = true;
        else if (e.type === 'error') got.error = true;
      },
      controller.signal,
    );
  } finally {
    clearTimeout(timer);
    await turn.release();
  }
  await db.query('UPDATE analysis_schedules SET last_conversation_id = $2 WHERE id = $1', [r.id, conv.id]);
  // Shared with the team: everyone it goes to opens the whole answer, read only.
  if (r.share) await conversations.share(conv.id, true);
  const answer = got.answer;
  if (!answer) return failure(got.limit ? 'budget' : got.error ? 'failed' : 'no_answer');
  // With a condition, the email goes only when the assistant found that it holds.
  if (r.alert_when !== null && !attentionOf(answer)) return { status: 'quiet', error: null };

  const base = services.publicUrl.replace(/\/+$/, '');
  const ranAt = new Date();
  const messages: MailMessage[] = people.map((p) =>
    investigationMail({
      to: p.email,
      question: r.question,
      alertWhen: r.alert_when,
      answer,
      // Their conversation: only the person who set it opens it, unless each answer is shared with the team.
      url: r.share || p.user_id === r.created_by ? `${base}/analysis?chat=${encodeURIComponent(conv.id)}` : null,
      team: who.teamName,
      scheduledBy: r.created_by_name,
      when: whenOf(r),
      timeZone: region.timeZone,
      ranAt,
      stopUrl: `${base}/unsubscribe/${p.token}`,
      language: r.language,
    }),
  );
  let delivered = 0;
  for (const m of messages) {
    try {
      await mailer.send(m);
      delivered++;
    } catch (err) {
      console.error('[investigations] send', err instanceof Error ? err.message : err);
    }
  }
  if (!delivered) return failure('send_failed');
  return { status: 'sent', error: delivered < messages.length ? 'send_failed' : null };
}

/**
 * Runs the investigations whose time came, a few at a time. Each is claimed
 * first (its next time moved forward in one statement), so another process
 * that saw it due too skips it. One missed while the server was off runs once.
 */
export async function runDueInvestigations(services: McpServices, mailer: Mailer, ai: InvestigationAi = {}, now = new Date()): Promise<{ sent: number; quiet: number; failed: number }> {
  const db = services.db;
  const due = await db.query<Row>(`${SELECT} WHERE NOT s.paused AND s.next_run_at <= $1 ORDER BY s.next_run_at LIMIT 5`, [now]);
  const counts = { sent: 0, quiet: 0, failed: 0 };
  for (const r of due) {
    const region = await teamRegion(services, r.team_id);
    const claimed = await db.query('UPDATE analysis_schedules SET next_run_at = $2 WHERE id = $1 AND next_run_at = $3 AND NOT paused RETURNING id', [
      r.id,
      nextRun(whenOf(r), region.timeZone, now),
      r.next_run_at,
    ]);
    if (!claimed.length) continue;
    let outcome: Outcome;
    try {
      outcome = await runOne(services, mailer, ai, r);
    } catch (err) {
      console.error('[investigations]', err instanceof Error ? err.message : err);
      outcome = failure('failed');
    }
    if ('retry' in outcome) continue;
    counts[outcome.status]++;
    await db.query('UPDATE analysis_schedules SET last_run_at = now(), last_status = $2, last_error = $3, paused = paused OR $4 WHERE id = $1', [
      r.id,
      outcome.status,
      outcome.error,
      outcome.pause === true,
    ]);
  }
  return counts;
}

/** Looks for due investigations now and every minute. The timer never keeps the process alive. */
export function startInvestigations(services: McpServices, mailer: Mailer, ai: InvestigationAi = {}, everyMs = 60_000): NodeJS.Timeout {
  let running = false;
  const once = async () => {
    if (running) return;
    running = true;
    try {
      await runDueInvestigations(services, mailer, ai, new Date());
    } catch (err) {
      console.error('[investigations]', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  void once();
  const timer = setInterval(() => void once(), everyMs);
  timer.unref();
  return timer;
}

/**
 * The link to stop receiving an investigation's answers: which one, for whom,
 * in the team's language. Null when the token is not one of these.
 */
export async function investigationStopLink(services: McpServices, token: string) {
  const rows = await services.db.query<{
    schedule_id: string;
    email: string;
    question: string;
    team_id: string;
    team: string;
    organization_id: string;
    scheduled_by: string;
    frequency: Frequency;
    weekday: number | null;
    month_day: number | null;
    hour: number;
  }>(
    `SELECT s.id AS schedule_id, u.email, s.question, t.id AS team_id, t.name AS team, t.organization_id, c.name AS scheduled_by,
            s.frequency, s.weekday, s.month_day, s.hour
       FROM analysis_schedule_recipients r
       JOIN users u ON u.id = r.user_id
       JOIN analysis_schedules s ON s.id = r.schedule_id
       JOIN teams t ON t.id = s.team_id
       JOIN users c ON c.id = s.created_by
      WHERE r.token = $1`,
    [token],
  );
  const r = rows[0];
  if (!r) return null;
  return { ...r, title: shortQuestion(r.question), when: whenOf(r) };
}
