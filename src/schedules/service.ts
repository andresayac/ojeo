import { randomUUID } from 'node:crypto';
import { principalFor, type Principal } from '../auth.js';
import { numberNodes } from '../dashboards/nodes.js';
import { Dashboards, type FilterValues } from '../dashboards/service.js';
import type { DashboardDoc } from '../dashboards/validate.js';
import { UserError } from '../errors.js';
import { csvFileName, toCsv } from '../http/csv.js';
import { Limiter } from '../limiter.js';
import type { MailAttachment, Mailer, MailMessage } from '../mail.js';
import type { McpServices } from '../mcp.js';
import { paperFor, type PdfRenderer } from '../pdf.js';
import { DATE_PRESETS, type DatePreset, type DateRange } from '../shared/template.js';
import { teamRegion } from '../workspace.js';
import { figuresOf } from './figures.js';
import { deliveryMail, pdfText } from './mail.js';
import { nextRun, parseWhen, type Frequency, type When } from './when.js';

/**
 * Scheduled delivery of a dashboard by email. A delivery sends the published
 * version on a schedule (when.ts), with relative filters, to members of the
 * team who can see that version. It reads the data as the person who
 * scheduled it: it stops when they leave the team or can no longer edit the
 * dashboard. Each run is claimed by moving next_run_at in one statement, so
 * with several server processes only one sends it. The email may carry the
 * dashboard as a PDF (printed on the server, see pdf.ts) and its data as CSV.
 */

export const MAX_SCHEDULES_PER_DASHBOARD = 10;
export const MAX_RECIPIENTS = 50;
/** CSV attached to one email, together. Beyond it the rest is left out. */
export const MAX_ATTACHED_BYTES = 5 * 1024 * 1024;
/** A PDF larger than this is left out of the email, which says so through the delivery's last error. */
export const MAX_PDF_BYTES = 8 * 1024 * 1024;
/** Tests a person sends to themselves. */
const TEST_BRAKE = new Limiter('schedule-test', 5, 10 * 60_000);
/** Presets a delivery may use: relative ones, so each email covers its own period. */
const RELATIVE_PRESETS = DATE_PRESETS.filter((p) => p !== 'custom');

/** Why the last delivery failed: the web app says it in the person's language. */
export type ScheduleError = 'owner_left' | 'no_access' | 'unpublished' | 'no_recipients' | 'send_failed' | 'data_failed' | 'pdf_failed';

interface ScheduleRow {
  id: string;
  dashboard_id: string;
  slug: string;
  team_id: string;
  created_by: string;
  created_by_name: string;
  frequency: Frequency;
  weekday: number | null;
  month_day: number | null;
  hour: number;
  filters: FilterValues;
  attach_csv: boolean;
  attach_pdf: boolean;
  paused: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  last_status: 'sent' | 'failed' | null;
  last_error: string | null;
}

const SELECT = `SELECT s.*, d.slug, d.team_id, u.name AS created_by_name
                  FROM dashboard_schedules s
                  JOIN dashboards d ON d.id = s.dashboard_id
                  JOIN users u ON u.id = s.created_by`;

const whenOf = (r: ScheduleRow): When => ({ frequency: r.frequency, weekday: r.weekday, month_day: r.month_day, hour: r.hour });
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

/** The input of a delivery from a request: every field optional when changing one. */
export interface ScheduleInput {
  frequency?: unknown;
  weekday?: unknown;
  month_day?: unknown;
  hour?: unknown;
  filters?: unknown;
  recipients?: unknown;
  attach_csv?: unknown;
  attach_pdf?: unknown;
  paused?: unknown;
}

/** The filters a delivery sets: a relative period for each date filter, values for list filters. */
function parseFilters(doc: DashboardDoc, input: unknown): FilterValues {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new UserError('filters must be an object of filter names and values.', 'invalid', 'schedule.bad_filters');
  const out: FilterValues = {};
  for (const [name, value] of Object.entries(input)) {
    const f = (doc.filters ?? []).find((x) => x.name === name);
    if (!f) throw new UserError(`This dashboard has no filter "${name}".`, 'invalid', 'schedule.bad_filter', { p1: name });
    if (f.type === 'date_range') {
      if (typeof value !== 'string' || !(RELATIVE_PRESETS as readonly string[]).includes(value)) {
        throw new UserError(`The period of "${name}" must be one of: ${RELATIVE_PRESETS.join(', ')}.`, 'invalid', 'schedule.bad_period', { p1: name });
      }
      out[name] = value;
    } else {
      const list = typeof value === 'string' ? [value] : value;
      if (!Array.isArray(list) || list.length > 50 || !list.every((v) => typeof v === 'string' && v.length <= 200)) {
        throw new UserError(`"${name}" takes a list of at most 50 values.`, 'invalid', 'schedule.bad_filter', { p1: name });
      }
      if (list.length) out[name] = list as string[];
    }
  }
  return out;
}

/** The period each date filter covered: the delivery's preset, or the filter's default, as resolved. */
function periodsOf(doc: DashboardDoc, resolved: Record<string, DateRange | string[]>) {
  const out: { label: string; preset: DatePreset; range: DateRange }[] = [];
  for (const f of doc.filters ?? []) {
    const range = f.type === 'date_range' ? resolved[f.name] : undefined;
    if (range && !Array.isArray(range)) out.push({ label: f.label ?? f.name, preset: range.preset, range });
  }
  return out;
}

/**
 * The emails of one delivery, read as `runAs`: one per person, so nobody sees
 * who else gets it. The PDF is printed once and goes to all of them; when it
 * cannot be made, the emails go without it.
 */
async function compose(
  services: McpServices,
  runAs: Principal,
  input: { slug: string; filters: FilterValues; attachCsv: boolean; attachPdf: boolean; when: When; scheduledBy: string; test: boolean },
  to: { email: string }[],
  pdf: PdfRenderer | undefined,
): Promise<{ messages: MailMessage[]; failedSources: number; pdfFailed: boolean }> {
  const dashboards = new Dashboards(services, runAs);
  const page = await dashboards.get(input.slug, 'published');
  // Fresh data: an email at 8:00 is about the data at 8:00, not a result kept from earlier.
  const result = await dashboards.data(input.slug, 'published', input.filters, undefined, { fresh: true });
  // Numbers and money as the page shows them: the team's format, the dashboard's currency.
  const region = await dashboards.regionOf(page.doc);
  const sources = Object.entries(result.data);
  const failedSources = sources.filter(([, s]) => 'error' in s).length;
  const periods = periodsOf(page.doc, result.filters);
  const loadedAt = new Date(result.loaded_at);
  const today = new Date().toISOString().slice(0, 10);
  const attachments: MailAttachment[] = [];
  let pdfFailed = false;
  if (input.attachPdf) {
    try {
      if (!pdf || !(await pdf.available())) throw new Error('no browser to print with');
      // With tabs, the first one: the data read above is its data.
      const tab = page.doc.tabs?.[0];
      const words = pdfText({ title: page.doc.title, team: runAs.teamName, periods, loadedAt, timeZone: region.timeZone }, region, tab?.label);
      const file = await pdf.render({
        html: numberNodes(page.doc.html),
        plugins: await dashboards.pluginScripts(),
        data: result.data,
        filters: result.filters,
        tab: tab?.id,
        locale: region.locale,
        currency: region.currency,
        look: page.doc.look,
        ...words,
        paper: paperFor(region.locale),
      });
      if (file.length > MAX_PDF_BYTES) throw new Error(`the PDF has ${file.length} bytes`);
      attachments.push({ filename: `${input.slug}-${today}.pdf`, content: file, contentType: 'application/pdf' });
    } catch (err) {
      console.error('[schedules] pdf', err instanceof Error ? err.message.split('\n')[0] : err);
      pdfFailed = true;
    }
  }
  if (input.attachCsv) {
    let bytes = 0;
    for (const [source, s] of sources) {
      if ('error' in s) continue;
      const content = toCsv(s.columns, s.rows, region.locale);
      bytes += Buffer.byteLength(content);
      if (bytes > MAX_ATTACHED_BYTES) break;
      attachments.push({ filename: csvFileName(input.slug, page.doc.data?.[source]?.label ?? source, today), content, contentType: 'text/csv; charset=utf-8' });
    }
  }
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(input.filters)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(name, v);
  }
  const url = `${services.publicUrl.replace(/\/+$/, '')}/d/${encodeURIComponent(input.slug)}${query.size ? `?${query.toString()}` : ''}`;
  const content = {
    title: page.doc.title,
    team: runAs.teamName,
    url,
    periods,
    figures: figuresOf(page.doc, result.data, region),
    loadedAt,
    scheduledBy: input.scheduledBy,
    when: input.when,
    timeZone: region.timeZone,
    failedSources,
    attachments,
    test: input.test,
  };
  return { messages: to.map((r) => deliveryMail({ ...content, to: r.email }, { locale: region.locale, timeZone: region.timeZone })), failedSources, pdfFailed };
}

export class Schedules {
  readonly #s: McpServices;
  readonly #who: Principal;
  readonly #mailer: Mailer | undefined;
  readonly #pdf: PdfRenderer | undefined;

  constructor(services: McpServices, who: Principal, mailer?: Mailer, pdf?: PdfRenderer) {
    this.#s = services;
    this.#who = who;
    this.#mailer = mailer;
    this.#pdf = pdf;
  }

  /** Whether this installation prints PDF files: a browser starts on the server. */
  async #canPrint(): Promise<boolean> {
    return Boolean(this.#pdf) && (await this.#pdf!.available());
  }

  /** Whether a delivery carries the PDF: asking for it where none can be made is refused, keeping it is not. */
  async #attachPdf(input: unknown, before: boolean): Promise<boolean> {
    const wanted = input === undefined ? before : input === true;
    if (wanted && !before && !(await this.#canPrint())) {
      throw new UserError('This installation cannot make PDF files: it needs a Chromium browser on the server (PDF_BROWSER).', 'invalid', 'schedule.no_pdf');
    }
    return wanted;
  }

  #dashboards() {
    return new Dashboards(this.#s, this.#who);
  }

  async #rows(dashboardId: string): Promise<ScheduleRow[]> {
    return this.#s.db.query<ScheduleRow>(`${SELECT} WHERE s.dashboard_id = $1 ORDER BY s.created_at`, [dashboardId]);
  }

  async #recipientsOf(ids: string[]): Promise<Map<string, { email: string; name: string }[]>> {
    const out = new Map<string, { email: string; name: string }[]>(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    const rows = await this.#s.db.query<{ schedule_id: string; email: string; name: string }>(
      `SELECT r.schedule_id, u.email, u.name FROM dashboard_schedule_recipients r JOIN users u ON u.id = r.user_id
        WHERE r.schedule_id = ANY($1::uuid[]) ORDER BY lower(u.name), u.email`,
      [ids],
    );
    for (const r of rows) out.get(r.schedule_id)!.push({ email: r.email, name: r.name });
    return out;
  }

  #view(r: ScheduleRow, recipients: { email: string; name: string }[], manageAll: boolean) {
    const mine = r.created_by === this.#who.userId;
    return {
      id: r.id,
      frequency: r.frequency,
      weekday: r.weekday,
      month_day: r.month_day,
      hour: r.hour,
      filters: r.filters,
      attach_csv: r.attach_csv,
      attach_pdf: r.attach_pdf,
      paused: r.paused,
      recipients,
      created_by: r.created_by_name,
      mine,
      can_change: mine || manageAll,
      next_run_at: iso(r.next_run_at),
      last_run_at: iso(r.last_run_at),
      last_status: r.last_status,
      last_error: r.last_error as ScheduleError | null,
    };
  }

  /** The people who may get it: members who see the published version. Emails must be among them. */
  async #recipientIds(name: string, input: unknown): Promise<string[]> {
    if (!Array.isArray(input) || input.length === 0 || input.length > MAX_RECIPIENTS || !input.every((e) => typeof e === 'string')) {
      throw new UserError(`recipients must list 1 to ${MAX_RECIPIENTS} emails of members of the team.`, 'invalid', 'schedule.bad_recipients');
    }
    const audience = new Map((await this.#dashboards().audience(name)).map((m) => [m.email.toLowerCase(), m.user_id]));
    const emails = [...new Set((input as string[]).map((e) => e.trim().toLowerCase()))];
    const outside = emails.filter((e) => !audience.has(e));
    if (outside.length) {
      throw new UserError(
        `These people cannot see the published dashboard, so they cannot get it: ${outside.join(', ')}. Publish it for them or give them access first.`,
        'invalid',
        'schedule.not_audience',
        { p1: outside.join(', ') },
      );
    }
    return emails.map((e) => audience.get(e)!);
  }

  /** A dashboard's deliveries, and what is needed to schedule one: who may get it, its filters, the team's time zone. */
  async forDashboard(name: string) {
    const d = await this.#dashboards().forSchedules(name);
    if (!d.can_schedule && !d.can_manage_all) {
      throw new UserError(`Only people who edit "${name}" schedule its delivery.`, 'forbidden', 'schedule.forbidden', { p1: name });
    }
    const region = await teamRegion(this.#s, this.#who.teamId);
    const doc = d.published ? (await this.#dashboards().get(name, 'published')).doc : null;
    const rows = await this.#rows(d.id);
    const recipients = await this.#recipientsOf(rows.map((r) => r.id));
    return {
      mail: Boolean(this.#mailer),
      pdf: Boolean(this.#mailer) && (await this.#canPrint()),
      published: d.published,
      time_zone: region.timeZone,
      can_create: d.can_schedule && d.published && Boolean(this.#mailer),
      audience: d.published ? (await this.#dashboards().audience(name)).map(({ email, name: n }) => ({ email, name: n })) : [],
      filters: (doc?.filters ?? []).map((f) =>
        f.type === 'date_range'
          ? { name: f.name, label: f.label ?? f.name, type: f.type, default: f.default && f.default !== ('custom' as DatePreset) ? f.default : 'last_30_days' }
          : { name: f.name, label: f.label ?? f.name, type: f.type },
      ),
      presets: RELATIVE_PRESETS,
      schedules: rows.map((r) => this.#view(r, recipients.get(r.id)!, d.can_manage_all)),
    };
  }

  async create(name: string, input: ScheduleInput) {
    const dashboards = this.#dashboards();
    const d = await dashboards.forSchedules(name);
    if (!d.can_schedule) throw new UserError(`Only people who edit "${name}" schedule its delivery.`, 'forbidden', 'schedule.forbidden', { p1: name });
    if (!d.published) throw new UserError(`Publish "${name}" first: a delivery sends the published version.`, 'invalid', 'schedule.unpublished', { p1: name });
    if (!this.#mailer) throw new UserError('Email is not set up in this installation (SMTP_URL), so nothing can be sent.', 'invalid', 'schedule.no_mail');
    const when = parseWhen(input);
    const doc = (await dashboards.get(name, 'published')).doc;
    const filters = parseFilters(doc, input.filters);
    const recipients = await this.#recipientIds(name, input.recipients);
    const attachPdf = await this.#attachPdf(input.attach_pdf, false);
    const region = await teamRegion(this.#s, this.#who.teamId);
    const id = randomUUID();
    await this.#s.db.transaction(async (tx) => {
      // Counted inside the transaction with the dashboard's row locked, so two at once do not pass the limit.
      await tx.query('SELECT 1 FROM dashboards WHERE id = $1 FOR UPDATE', [d.id]);
      const [{ n }] = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM dashboard_schedules WHERE dashboard_id = $1', [d.id])) as [{ n: number }];
      if (n >= MAX_SCHEDULES_PER_DASHBOARD) {
        throw new UserError(`"${name}" already has ${MAX_SCHEDULES_PER_DASHBOARD} deliveries; remove one first.`, 'invalid', 'schedule.too_many', { p1: name, p2: MAX_SCHEDULES_PER_DASHBOARD });
      }
      await tx.query(
        `INSERT INTO dashboard_schedules (id, dashboard_id, created_by, frequency, weekday, month_day, hour, filters, attach_csv, attach_pdf, next_run_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, d.id, this.#who.userId, when.frequency, when.weekday, when.month_day, when.hour, JSON.stringify(filters), input.attach_csv === true, attachPdf, nextRun(when, region.timeZone, new Date())],
      );
      for (const user of recipients) await tx.query('INSERT INTO dashboard_schedule_recipients (schedule_id, user_id) VALUES ($1, $2)', [id, user]);
    });
    return this.#one(id);
  }

  /** A delivery of a dashboard of the team that the person asking can see, and whether they may change it. */
  async #find(id: string) {
    const rows = /^[0-9a-f-]{36}$/i.test(id) ? await this.#s.db.query<ScheduleRow>(`${SELECT} WHERE s.id = $1 AND d.team_id = $2`, [id, this.#who.teamId]) : [];
    const r = rows[0];
    if (!r) throw new UserError('There is no such delivery.', 'not_found', 'schedule.not_found');
    // Throws when the dashboard is out of their sight.
    const d = await this.#dashboards()
      .forSchedules(r.slug)
      .catch(() => {
        throw new UserError('There is no such delivery.', 'not_found', 'schedule.not_found');
      });
    if (!d.can_schedule && !d.can_manage_all) throw new UserError('There is no such delivery.', 'not_found', 'schedule.not_found');
    return { r, d };
  }

  async #one(id: string) {
    const { r, d } = await this.#find(id);
    return { ...this.#view(r, (await this.#recipientsOf([r.id])).get(r.id)!, d.can_manage_all), dashboard: r.slug };
  }

  async #changeable(id: string) {
    const found = await this.#find(id);
    if (found.r.created_by !== this.#who.userId && !found.d.can_manage_all) {
      throw new UserError('Only whoever scheduled this delivery, the owner of the dashboard or a lead of the team can change it.', 'forbidden', 'schedule.not_yours');
    }
    return found;
  }

  /** Changes a delivery: its schedule, filters, recipients, attachments, or pauses it. */
  async update(id: string, input: ScheduleInput) {
    const { r } = await this.#changeable(id);
    const attachPdf = await this.#attachPdf(input.attach_pdf, r.attach_pdf);
    const timing = ['frequency', 'weekday', 'month_day', 'hour'].some((k) => input[k as keyof ScheduleInput] !== undefined);
    const when = timing ? parseWhen({ ...whenOf(r), ...input }) : whenOf(r);
    const filters = input.filters !== undefined ? parseFilters((await this.#dashboards().get(r.slug, 'published')).doc, input.filters) : r.filters;
    const recipients = input.recipients !== undefined ? await this.#recipientIds(r.slug, input.recipients) : null;
    if (input.paused !== undefined && typeof input.paused !== 'boolean') throw new UserError('paused must be true or false.', 'invalid', 'schedule.bad_paused');
    const paused = input.paused ?? r.paused;
    // A new time, or a delivery started again, counts from now: what was missed meanwhile is not sent.
    const next = timing || (r.paused && !paused) ? nextRun(when, (await teamRegion(this.#s, r.team_id)).timeZone, new Date()) : new Date(r.next_run_at);
    await this.#s.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE dashboard_schedules SET frequency = $2, weekday = $3, month_day = $4, hour = $5, filters = $6, attach_csv = $7, paused = $8, next_run_at = $9, attach_pdf = $10,
                last_error = CASE WHEN $8 THEN last_error ELSE NULL END
          WHERE id = $1`,
        [id, when.frequency, when.weekday, when.month_day, when.hour, JSON.stringify(filters), input.attach_csv === undefined ? r.attach_csv : input.attach_csv === true, paused, next, attachPdf],
      );
      if (recipients) {
        await tx.query('DELETE FROM dashboard_schedule_recipients WHERE schedule_id = $1', [id]);
        for (const user of recipients) await tx.query('INSERT INTO dashboard_schedule_recipients (schedule_id, user_id) VALUES ($1, $2)', [id, user]);
      }
    });
    return this.#one(id);
  }

  async remove(id: string) {
    const { r } = await this.#changeable(id);
    await this.#s.db.query('DELETE FROM dashboard_schedules WHERE id = $1', [id]);
    return { id, dashboard: r.slug };
  }

  /** Sends a delivery now to the person asking only, read with their own permissions: to see how it looks. */
  async test(id: string) {
    const { r } = await this.#find(id);
    if (!this.#mailer) throw new UserError('Email is not set up in this installation (SMTP_URL), so nothing can be sent.', 'invalid', 'schedule.no_mail');
    if (!(await TEST_BRAKE.take(this.#s.db, this.#who.userId))) {
      throw new UserError('You sent several tests in a row. Wait a few minutes before the next one.', 'invalid', 'schedule.test_limit');
    }
    const { messages, pdfFailed } = await compose(
      this.#s,
      this.#who,
      { slug: r.slug, filters: r.filters, attachCsv: r.attach_csv, attachPdf: r.attach_pdf, when: whenOf(r), scheduledBy: r.created_by_name, test: true },
      [{ email: this.#who.email }],
      this.#pdf,
    );
    try {
      await this.#mailer.send(messages[0]!);
    } catch (err) {
      console.error('[schedules] test', err instanceof Error ? err.message : err);
      throw new UserError('The mail server did not accept the message. Check the email settings of the installation.', 'invalid', 'schedule.send_failed');
    }
    // Sent all the same without the PDF; the person is told it is missing.
    return { sent: true, to: this.#who.email, ...(pdfFailed ? { pdf_failed: true } : {}) };
  }
}

/** Marks how the last run went; some failures also pause the delivery until someone looks at it. */
async function record(services: McpServices, id: string, status: 'sent' | 'failed', error: ScheduleError | null, pause = false) {
  await services.db.query(
    `UPDATE dashboard_schedules SET last_run_at = now(), last_status = $2, last_error = $3, paused = paused OR $4 WHERE id = $1`,
    [id, status, error, pause],
  );
}

/**
 * Sends the deliveries whose time came. Each is claimed first (its next time
 * moved forward in one statement), so another process that saw it due too
 * skips it. A delivery missed while the server was off goes out once.
 */
export async function runDueSchedules(services: McpServices, mailer: Mailer, now = new Date(), pdf?: PdfRenderer): Promise<{ sent: number; failed: number }> {
  const due = await services.db.query<ScheduleRow>(`${SELECT} WHERE NOT s.paused AND s.next_run_at <= $1 ORDER BY s.next_run_at LIMIT 20`, [now]);
  let sent = 0;
  let failed = 0;
  for (const r of due) {
    const region = await teamRegion(services, r.team_id);
    const claimed = await services.db.query(
      'UPDATE dashboard_schedules SET next_run_at = $2 WHERE id = $1 AND next_run_at = $3 AND NOT paused RETURNING id',
      [r.id, nextRun(whenOf(r), region.timeZone, now), r.next_run_at],
    );
    if (!claimed.length) continue;
    const fail = async (error: ScheduleError, pause = false) => {
      failed++;
      await record(services, r.id, 'failed', error, pause);
    };
    try {
      const who = await principalFor(services.db, r.created_by, r.team_id);
      if (!who) {
        await fail('owner_left', true);
        continue;
      }
      const dashboards = new Dashboards(services, who);
      const d = await dashboards.forSchedules(r.slug).catch(() => null);
      if (!d || !d.can_schedule) {
        await fail('no_access', true);
        continue;
      }
      if (!d.published) {
        await fail('unpublished', true);
        continue;
      }
      // People who no longer see it are left out; the others still get it.
      const chosen = new Set(
        (await services.db.query<{ user_id: string }>('SELECT user_id FROM dashboard_schedule_recipients WHERE schedule_id = $1', [r.id])).map((x) => x.user_id),
      );
      const to = (await dashboards.audience(r.slug)).filter((m) => chosen.has(m.user_id));
      if (!to.length) {
        await fail('no_recipients');
        continue;
      }
      const { messages, failedSources, pdfFailed } = await compose(
        services,
        who,
        { slug: r.slug, filters: r.filters, attachCsv: r.attach_csv, attachPdf: r.attach_pdf, when: whenOf(r), scheduledBy: r.created_by_name, test: false },
        to,
        pdf,
      );
      let delivered = 0;
      for (const m of messages) {
        try {
          await mailer.send(m);
          delivered++;
        } catch (err) {
          console.error('[schedules] send', err instanceof Error ? err.message : err);
        }
      }
      if (!delivered) {
        await fail('send_failed');
        continue;
      }
      sent++;
      await record(services, r.id, 'sent', delivered < messages.length ? 'send_failed' : failedSources ? 'data_failed' : pdfFailed ? 'pdf_failed' : null);
    } catch (err) {
      console.error('[schedules]', err instanceof Error ? err.message : err);
      await fail('data_failed');
    }
  }
  return { sent, failed };
}

/** Looks for due deliveries now and every minute. The timer never keeps the process alive. */
export function startSchedules(services: McpServices, mailer: Mailer, pdf?: PdfRenderer, everyMs = 60_000): NodeJS.Timeout {
  let running = false;
  const once = async () => {
    if (running) return;
    running = true;
    try {
      await runDueSchedules(services, mailer, new Date(), pdf);
    } catch (err) {
      console.error('[schedules]', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  void once();
  const timer = setInterval(() => void once(), everyMs);
  timer.unref();
  return timer;
}
