import { randomBytes, randomUUID } from 'node:crypto';
import { audit } from '../audit.js';
import { principalFor, type Principal } from '../auth.js';
import type { Db } from '../db.js';
import { numberNodes } from '../dashboards/nodes.js';
import { Dashboards, MAX_SEARCH, type FilterState, type FilterValues } from '../dashboards/service.js';
import type { DashboardDoc } from '../dashboards/validate.js';
import { UserError } from '../errors.js';
import { csvFileName, dataFileName, toCsv } from '../http/csv.js';
import { Limiter } from '../limiter.js';
import type { MailAttachment, Mailer, MailMessage } from '../mail.js';
import type { McpServices } from '../mcp.js';
import { paperFor, type PageRenderer } from '../render.js';
import { DATE_PRESETS, type DatePreset, type DateRange } from '../shared/template.js';
import { investigationStopLink } from '../investigations/service.js';
import { teamRegion } from '../workspace.js';
import { alertEvent, checkCondition, conditionSources, figuresIn, pageFigures, parseCondition, type AlertCondition, type Check } from './alerts.js';
import { figuresOf } from './figures.js';
import { deliveryMail, pdfText, type AlertMail } from './mail.js';
import { deliveryDomains, domainOf, isEmail } from './outside.js';
import { nextRun, parseWhen, type Frequency, type When } from './when.js';

/**
 * Scheduled delivery of a dashboard by email. A delivery sends the published
 * version on a schedule (when.ts), with relative filters, to members of the
 * team who can see that version, and to addresses outside the team in the
 * domains the organization approves (outside.ts). Every email has a link to
 * stop receiving it. It reads the data as the person who
 * scheduled it: it stops when they leave the team or can no longer edit the
 * dashboard. Each run is claimed by moving next_run_at in one statement, so
 * with several server processes only one sends it. The email may carry the
 * dashboard as a PDF (printed on the server, see pdf.ts) and its data as CSV.
 *
 * A delivery with a condition is an alert (alerts.ts): at its time the
 * condition is checked, and the email goes only when what it found calls for
 * one. It may be checked every hour.
 */

export const MAX_SCHEDULES_PER_DASHBOARD = 10;
export const MAX_RECIPIENTS = 50;
/** Of them, addresses outside the team. */
export const MAX_OUTSIDE = 20;
/** CSV attached to one email, together. Beyond it the rest is left out. */
export const MAX_ATTACHED_BYTES = 5 * 1024 * 1024;
/** A PDF larger than this is left out of the email, which says so through the delivery's last error. */
export const MAX_PDF_BYTES = 8 * 1024 * 1024;
/** Tests a person sends to themselves. */
const TEST_BRAKE = new Limiter('schedule-test', 5, 10 * 60_000);
/** Presets a delivery may use: relative ones, so each email covers its own period. */
const RELATIVE_PRESETS = DATE_PRESETS.filter((p) => p !== 'custom');

/** Why the last delivery failed: the web app says it in the person's language. */
export type ScheduleError = 'owner_left' | 'no_access' | 'unpublished' | 'no_recipients' | 'send_failed' | 'data_failed' | 'pdf_failed' | 'figure_failed';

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
  /** The format its data goes in: null for CSV, or a plugin's. */
  data_format: string | null;
  attach_pdf: boolean;
  paused: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  last_status: 'sent' | 'failed' | 'checked' | null;
  last_error: string | null;
  /** Null for a plain delivery. */
  condition: AlertCondition | null;
  alert_state: 'ok' | 'firing' | null;
  alert_since: Date | string | null;
  alert_check: Check | null;
  alert_sent_at: Date | string | null;
}

const SELECT = `SELECT s.*, d.slug, d.team_id, u.name AS created_by_name
                  FROM dashboard_schedules s
                  JOIN dashboards d ON d.id = s.dashboard_id
                  JOIN users u ON u.id = s.created_by`;

const whenOf = (r: ScheduleRow): When => ({ frequency: r.frequency, weekday: r.weekday, month_day: r.month_day, hour: r.hour });
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

/** The key of a person's link to stop receiving a delivery. */
const stopKey = () => randomBytes(24).toString('base64url');

/** Who a delivery goes to: members of the team (by user) and addresses outside it. */
interface Recipients {
  members: string[];
  outside: string[];
}

/** One email of a delivery: its address, the key of its link to stop it, and whether it goes outside the team. */
interface Addressee {
  email: string;
  stop: string | null;
  outside: boolean;
}

/**
 * Saves who a delivery goes to. People who stay keep their link to stop it;
 * those who go lose it.
 */
async function saveRecipients(tx: Db, id: string, people: Recipients) {
  await tx.query('DELETE FROM dashboard_schedule_recipients WHERE schedule_id = $1 AND NOT (user_id = ANY($2::uuid[]))', [id, people.members]);
  for (const user of people.members) {
    await tx.query('INSERT INTO dashboard_schedule_recipients (schedule_id, user_id, token) VALUES ($1, $2, $3) ON CONFLICT (schedule_id, user_id) DO NOTHING', [id, user, stopKey()]);
  }
  await tx.query('DELETE FROM dashboard_schedule_guests WHERE schedule_id = $1 AND NOT (email = ANY($2::text[]))', [id, people.outside]);
  for (const email of people.outside) {
    await tx.query('INSERT INTO dashboard_schedule_guests (schedule_id, email, token) VALUES ($1, $2, $3) ON CONFLICT (schedule_id, email) DO NOTHING', [id, email, stopKey()]);
  }
}

/** The input of a delivery from a request: every field optional when changing one. */
export interface ScheduleInput {
  frequency?: unknown;
  weekday?: unknown;
  month_day?: unknown;
  hour?: unknown;
  filters?: unknown;
  recipients?: unknown;
  attach_csv?: unknown;
  /** The format of the attached data: csv (or null), or one a plugin adds. */
  data_format?: unknown;
  attach_pdf?: unknown;
  paused?: unknown;
  /** An alert's condition (alerts.ts); null for a plain delivery. */
  condition?: unknown;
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
    } else if (f.type === 'search') {
      if (typeof value !== 'string' || value.length > MAX_SEARCH) {
        throw new UserError(`"${name}" takes a text of at most ${MAX_SEARCH} characters.`, 'invalid', 'schedule.bad_filter', { p1: name });
      }
      if (value.trim()) out[name] = value.trim();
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
function periodsOf(doc: DashboardDoc, resolved: Record<string, FilterState>) {
  const out: { label: string; preset: DatePreset; range: DateRange }[] = [];
  for (const f of doc.filters ?? []) {
    const range = f.type === 'date_range' ? resolved[f.name] : undefined;
    if (range && typeof range === 'object' && !Array.isArray(range)) out.push({ label: f.label ?? f.name, preset: range.preset, range });
  }
  return out;
}

/**
 * The published dashboard and its data, read as `runAs` with a delivery's
 * filters: the first tab's sources, and an alert's wherever they are. Fresh
 * to send (an email at 8:00 is about the data at 8:00, not a result kept from
 * earlier), from the cache to look at it while setting one.
 */
async function readPublished(services: McpServices, runAs: Principal, slug: string, filters: FilterValues, options: { fresh: boolean; also?: string[]; only?: string[] }) {
  const dashboards = new Dashboards(services, runAs);
  const page = await dashboards.get(slug, 'published');
  const result = await dashboards.data(slug, 'published', filters, undefined, options);
  // Numbers and money as the page shows them: the team's format, the dashboard's currency.
  const region = await dashboards.regionOf(page.doc);
  return { dashboards, page, result, region, money: { locale: region.locale, currency: page.doc.currency ?? region.currency } };
}
type Published = Awaited<ReturnType<typeof readPublished>>;

/** The names of a dashboard's data sources, for an alert's figures without a label. */
const sourceNames = (doc: DashboardDoc) => Object.fromEntries(Object.entries(doc.data ?? {}).map(([name, e]) => [name, e.label ?? name]));

/**
 * The emails of one delivery, read as `runAs`: one per person, so nobody sees
 * who else gets it. The PDF is printed once and goes to all of them; when it
 * cannot be made, the emails go without it.
 */
async function compose(
  services: McpServices,
  runAs: Principal,
  read: Published,
  input: { slug: string; filters: FilterValues; attachCsv: boolean; dataFormat?: string | null; attachPdf: boolean; when: When; scheduledBy: string; test: boolean; alert?: AlertMail },
  to: Addressee[],
  pdf: PageRenderer | undefined,
): Promise<{ messages: MailMessage[]; failedSources: number; pdfFailed: boolean }> {
  const { dashboards, page, result, region } = read;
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
      const file = await pdf.pdf({
        html: numberNodes(page.doc.html),
        plugins: await dashboards.pluginScripts(),
        data: result.data,
        filters: result.filters,
        tab: tab?.id,
        locale: region.locale,
        currency: region.currency,
        look: page.doc.look,
        design: (await dashboards.designOf(page.doc))?.tokens ?? null,
        components: await dashboards.ownComponentsCode('published'),
        page: await dashboards.pageOf(page.doc),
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
    // A plugin's format when it still runs here; else CSV, so the data still arrives.
    const format = input.dataFormat ? services.serverPlugins?.format(input.dataFormat) : undefined;
    for (const [source, s] of sources) {
      if ('error' in s) continue;
      const label = page.doc.data?.[source]?.label ?? source;
      let file: MailAttachment | null = null;
      if (format) {
        try {
          const content = Buffer.from(await services.serverPlugins!.write(format.id, { title: label, columns: s.columns, rows: s.rows, locale: region.locale }));
          file = { filename: dataFileName(format.extension, input.slug, label, today), content, contentType: format.contentType };
        } catch (err) {
          console.error('[schedules] data format', format.id, err instanceof Error ? err.message.split('\n')[0] : err);
        }
      }
      file ??= { filename: csvFileName(input.slug, label, today), content: toCsv(s.columns, s.rows, region.locale), contentType: 'text/csv; charset=utf-8' };
      bytes += typeof file.content === 'string' ? Buffer.byteLength(file.content) : file.content.length;
      if (bytes > MAX_ATTACHED_BYTES) break;
      attachments.push(file);
    }
  }
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(input.filters)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(name, v);
  }
  const base = services.publicUrl.replace(/\/+$/, '');
  const url = `${base}/d/${encodeURIComponent(input.slug)}${query.size ? `?${query.toString()}` : ''}`;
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
    // The data's format in words, when a plugin's wrote it: a file that fell back to CSV says CSV.
    ...(attachments.some((a) => a.contentType !== 'application/pdf' && !a.contentType.startsWith('text/csv')) && input.dataFormat
      ? { dataFormat: services.serverPlugins?.format(input.dataFormat)?.title }
      : {}),
    test: input.test,
    alert: input.alert ?? null,
  };
  const messages = to.map((r) =>
    deliveryMail(
      { ...content, to: r.email, outside: r.outside, stopUrl: r.stop ? `${base}/unsubscribe/${r.stop}` : null },
      { locale: region.locale, timeZone: region.timeZone },
    ),
  );
  return { messages, failedSources, pdfFailed };
}

export class Schedules {
  readonly #s: McpServices;
  readonly #who: Principal;
  readonly #mailer: Mailer | undefined;
  readonly #pdf: PageRenderer | undefined;

  constructor(services: McpServices, who: Principal, mailer?: Mailer, pdf?: PageRenderer) {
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

  /** Who each delivery goes to: members by name, and addresses outside the team. */
  async #peopleOf(ids: string[]): Promise<Map<string, { members: { email: string; name: string }[]; outside: string[] }>> {
    const out = new Map(ids.map((id) => [id, { members: [] as { email: string; name: string }[], outside: [] as string[] }]));
    if (!ids.length) return out;
    const rows = await this.#s.db.query<{ schedule_id: string; email: string; name: string }>(
      `SELECT r.schedule_id, u.email, u.name FROM dashboard_schedule_recipients r JOIN users u ON u.id = r.user_id
        WHERE r.schedule_id = ANY($1::uuid[]) ORDER BY lower(u.name), u.email`,
      [ids],
    );
    for (const r of rows) out.get(r.schedule_id)!.members.push({ email: r.email, name: r.name });
    const guests = await this.#s.db.query<{ schedule_id: string; email: string }>(
      'SELECT schedule_id, email FROM dashboard_schedule_guests WHERE schedule_id = ANY($1::uuid[]) ORDER BY email',
      [ids],
    );
    for (const g of guests) out.get(g.schedule_id)!.outside.push(g.email);
    return out;
  }

  #view(r: ScheduleRow, people: { members: { email: string; name: string }[]; outside: string[] }, manageAll: boolean, domains: string[]) {
    const mine = r.created_by === this.#who.userId;
    return {
      id: r.id,
      frequency: r.frequency,
      weekday: r.weekday,
      month_day: r.month_day,
      hour: r.hour,
      filters: r.filters,
      attach_csv: r.attach_csv,
      data_format: r.data_format ?? 'csv',
      attach_pdf: r.attach_pdf,
      paused: r.paused,
      recipients: people.members,
      // An address whose domain the organization no longer approves is kept, and skipped while it is not.
      outside: people.outside.map((email) => ({ email, allowed: domains.includes(domainOf(email)) })),
      created_by: r.created_by_name,
      mine,
      can_change: mine || manageAll,
      next_run_at: iso(r.next_run_at),
      last_run_at: iso(r.last_run_at),
      last_status: r.last_status,
      last_error: r.last_error as ScheduleError | null,
      condition: r.condition,
      // What the last check found, when it began to, and when the alert last went out.
      alert: r.condition ? { state: r.alert_state, since: iso(r.alert_since), check: r.alert_check, sent_at: iso(r.alert_sent_at) } : null,
    };
  }

  /**
   * An alert's condition read from a request, and checked once against the
   * data as it is: a column its figures name must be there. A source that
   * cannot be read now is let through; each check reads it again.
   */
  async #condition(name: string, doc: DashboardDoc, input: unknown, filters: FilterValues, when: When): Promise<AlertCondition | null> {
    const condition = parseCondition(doc, input);
    if (!condition) {
      if (when.frequency === 'hourly') {
        throw new UserError('Only alerts are checked every hour; a delivery goes out once a day at most.', 'invalid', 'schedule.hourly_alerts');
      }
      return null;
    }
    const read = await readPublished(this.#s, this.#who, name, filters, { fresh: false, only: conditionSources(condition) });
    for (const ref of figuresIn(condition)) {
      const data = read.result.data[ref.source];
      if (!data || 'error' in data) continue;
      for (const column of [ref.column, ref.order]) {
        if (column && !data.columns.some((c) => c.name === column)) {
          throw new UserError(
            `The data source "${ref.source}" has no column "${column}". Its columns: ${data.columns.map((c) => c.name).join(', ')}.`,
            'invalid',
            'schedule.no_column',
            { p1: ref.source, p2: column, p3: data.columns.map((c) => c.name).join(', ') },
          );
        }
      }
    }
    return condition;
  }

  /**
   * Who may get it. Members who see the published version; a member who does
   * not is refused (the dashboard's access decides inside the team). Anyone
   * else is outside the team: their address must be in a domain the
   * organization approves.
   */
  async #recipients(name: string, input: unknown): Promise<Recipients> {
    if (!Array.isArray(input) || input.length === 0 || input.length > MAX_RECIPIENTS || !input.every((e) => typeof e === 'string')) {
      throw new UserError(`recipients must list 1 to ${MAX_RECIPIENTS} email addresses.`, 'invalid', 'schedule.bad_recipients', { p1: MAX_RECIPIENTS });
    }
    const emails = [...new Set((input as string[]).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    const wrong = emails.filter((e) => !isEmail(e));
    if (wrong.length) throw new UserError(`These are not email addresses: ${wrong.join(', ')}.`, 'invalid', 'schedule.bad_email', { p1: wrong.join(', ') });
    const audience = new Map((await this.#dashboards().audience(name)).map((m) => [m.email.toLowerCase(), m.user_id]));
    const rest = emails.filter((e) => !audience.has(e));
    const blocked = rest.length
      ? (
          await this.#s.db.query<{ email: string }>(
            'SELECT lower(u.email) AS email FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 AND lower(u.email) = ANY($2::text[])',
            [this.#who.teamId, rest],
          )
        ).map((m) => m.email)
      : [];
    if (blocked.length) {
      throw new UserError(
        `These people cannot see the published dashboard, so they cannot get it: ${blocked.join(', ')}. Publish it for them or give them access first.`,
        'invalid',
        'schedule.not_audience',
        { p1: blocked.join(', ') },
      );
    }
    if (rest.length) {
      const domains = await deliveryDomains(this.#s.db, this.#who.teamId);
      if (!domains.length) {
        throw new UserError(
          `These addresses are outside the team: ${rest.join(', ')}. Your organization sends deliveries to members only; an organization admin can approve email domains for people outside.`,
          'invalid',
          'schedule.outside_off',
          { p1: rest.join(', ') },
        );
      }
      const refused = rest.filter((e) => !domains.includes(domainOf(e)));
      if (refused.length) {
        throw new UserError(
          `These addresses are outside the team, in domains your organization does not approve: ${refused.join(', ')}. Approved: ${domains.join(', ')}.`,
          'invalid',
          'schedule.outside_domain',
          { p1: refused.join(', '), p2: domains.join(', ') },
        );
      }
      if (rest.length > MAX_OUTSIDE) {
        throw new UserError(`A delivery goes to at most ${MAX_OUTSIDE} addresses outside the team.`, 'invalid', 'schedule.too_many_outside', { p1: MAX_OUTSIDE });
      }
    }
    return { members: emails.filter((e) => audience.has(e)).map((e) => audience.get(e)!), outside: rest };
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
    const people = await this.#peopleOf(rows.map((r) => r.id));
    const domains = await deliveryDomains(this.#s.db, this.#who.teamId);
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
      // What an alert can watch: the page's key figures, and its data sources for any other.
      figures: doc ? pageFigures(doc) : [],
      sources: doc ? Object.entries(sourceNames(doc)).map(([n, label]) => ({ name: n, label })) : [],
      // Email domains outside the team a delivery may go to; none: members only.
      outside_domains: domains,
      schedules: rows.map((r) => this.#view(r, people.get(r.id)!, d.can_manage_all, domains)),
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
    const condition = await this.#condition(name, doc, input.condition, filters, when);
    const recipients = await this.#recipients(name, input.recipients);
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
        `INSERT INTO dashboard_schedules (id, dashboard_id, created_by, frequency, weekday, month_day, hour, filters, attach_csv, attach_pdf, next_run_at, condition, data_format)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id,
          d.id,
          this.#who.userId,
          when.frequency,
          when.weekday,
          when.month_day,
          when.hour,
          JSON.stringify(filters),
          input.attach_csv === true,
          attachPdf,
          nextRun(when, region.timeZone, new Date()),
          condition ? JSON.stringify(condition) : null,
          this.#dataFormat(input.data_format, null),
        ],
      );
      await saveRecipients(tx, id, recipients);
    });
    return this.#one(id);
  }

  /** The format of a delivery's data: null for CSV, or a format a plugin adds here. */
  #dataFormat(value: unknown, current: string | null): string | null {
    if (value === undefined) return current;
    if (value === null || value === 'csv') return null;
    const formats = this.#s.serverPlugins?.formats ?? [];
    if (typeof value !== 'string' || !formats.some((f) => f.id === value)) {
      throw new UserError(`data_format must be csv${formats.map((f) => `, ${f.id}`).join('')}.`, 'invalid', 'schedule.bad_format', { p1: ['csv', ...formats.map((f) => f.id)].join(', ') });
    }
    return value;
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
    const domains = await deliveryDomains(this.#s.db, this.#who.teamId);
    return { ...this.#view(r, (await this.#peopleOf([r.id])).get(r.id)!, d.can_manage_all, domains), dashboard: r.slug };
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
    const doc = input.filters !== undefined || input.condition !== undefined || timing ? (await this.#dashboards().get(r.slug, 'published')).doc : null;
    const filters = input.filters !== undefined ? parseFilters(doc!, input.filters) : r.filters;
    // Read again where what it checks, or how often, changes: an hourly check is for alerts only.
    const condition =
      input.condition !== undefined || input.filters !== undefined || timing ? await this.#condition(r.slug, doc!, input.condition === undefined ? r.condition : input.condition, filters, when) : r.condition;
    // Checking something else starts over: the first check says how it stands.
    const fresh = JSON.stringify(condition) !== JSON.stringify(r.condition) || JSON.stringify(filters) !== JSON.stringify(r.filters);
    const recipients = input.recipients !== undefined ? await this.#recipients(r.slug, input.recipients) : null;
    if (input.paused !== undefined && typeof input.paused !== 'boolean') throw new UserError('paused must be true or false.', 'invalid', 'schedule.bad_paused');
    const paused = input.paused ?? r.paused;
    // A new time, or a delivery started again, counts from now: what was missed meanwhile is not sent.
    const next = timing || (r.paused && !paused) ? nextRun(when, (await teamRegion(this.#s, r.team_id)).timeZone, new Date()) : new Date(r.next_run_at);
    await this.#s.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE dashboard_schedules SET frequency = $2, weekday = $3, month_day = $4, hour = $5, filters = $6, attach_csv = $7, paused = $8, next_run_at = $9, attach_pdf = $10,
                last_error = CASE WHEN $8 THEN last_error ELSE NULL END, condition = $11, data_format = $13,
                alert_state = CASE WHEN $12 THEN NULL ELSE alert_state END, alert_since = CASE WHEN $12 THEN NULL ELSE alert_since END,
                alert_check = CASE WHEN $12 THEN NULL ELSE alert_check END
          WHERE id = $1`,
        [
          id,
          when.frequency,
          when.weekday,
          when.month_day,
          when.hour,
          JSON.stringify(filters),
          input.attach_csv === undefined ? r.attach_csv : input.attach_csv === true,
          paused,
          next,
          attachPdf,
          condition ? JSON.stringify(condition) : null,
          fresh,
          this.#dataFormat(input.data_format, r.data_format),
        ],
      );
      if (recipients) await saveRecipients(tx, id, recipients);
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
    const read = await readPublished(this.#s, this.#who, r.slug, r.filters, { fresh: true, also: r.condition ? conditionSources(r.condition) : [] });
    // An alert's test says how its condition stands now, whatever it is.
    let alert: AlertMail | undefined;
    if (r.condition) {
      const check = checkCondition(r.condition, read.result.data, read.money);
      alert = { event: check.holds === null ? 'unknown' : check.holds ? 'firing' : 'quiet', condition: r.condition, check, sources: sourceNames(read.page.doc) };
    }
    const { messages, pdfFailed } = await compose(
      this.#s,
      this.#who,
      read,
      { slug: r.slug, filters: r.filters, attachCsv: r.attach_csv, dataFormat: r.data_format, attachPdf: r.attach_pdf, when: whenOf(r), scheduledBy: r.created_by_name, test: true, ...(alert ? { alert } : {}) },
      // As a member gets it, without a link to stop it: the person asking is not on its list.
      [{ email: this.#who.email, stop: null, outside: false }],
      this.#pdf,
    );
    try {
      await this.#mailer.send(messages[0]!);
    } catch (err) {
      console.error('[schedules] test', err instanceof Error ? err.message : err);
      throw new UserError('The mail server did not accept the message. Check the email settings of the installation.', 'invalid', 'schedule.send_failed');
    }
    // Sent all the same without the PDF; the person is told it is missing.
    return { sent: true, to: this.#who.email, ...(pdfFailed ? { pdf_failed: true } : {}), ...(alert ? { holds: alert.check.holds } : {}) };
  }

  /**
   * While an alert is being set: the columns of the sources it may read, and
   * its condition checked against the data as it is now (from the cache), as
   * the person setting it sees it. Nothing is saved.
   */
  async check(name: string, input: { filters?: unknown; condition?: unknown; sources?: unknown }) {
    const d = await this.#dashboards().forSchedules(name);
    if (!d.can_schedule && !d.can_manage_all) {
      throw new UserError(`Only people who edit "${name}" schedule its delivery.`, 'forbidden', 'schedule.forbidden', { p1: name });
    }
    if (!d.published) throw new UserError(`Publish "${name}" first: a delivery sends the published version.`, 'invalid', 'schedule.unpublished', { p1: name });
    const doc = (await this.#dashboards().get(name, 'published')).doc;
    const filters = parseFilters(doc, input.filters);
    const condition = parseCondition(doc, input.condition);
    const asked = Array.isArray(input.sources) ? input.sources.filter((x): x is string => typeof x === 'string' && Object.hasOwn(doc.data ?? {}, x)) : [];
    const sources = [...new Set([...asked, ...(condition ? conditionSources(condition) : [])])].slice(0, 4);
    if (!sources.length) return { columns: {}, check: null };
    const read = await readPublished(this.#s, this.#who, name, filters, { fresh: false, only: sources });
    return {
      // Null for a source that could not be read.
      columns: Object.fromEntries(
        sources.map((s) => {
          const data = read.result.data[s];
          return [s, data && !('error' in data) ? data.columns.map((c) => c.name) : null];
        }),
      ),
      check: condition ? checkCondition(condition, read.result.data, read.money) : null,
    };
  }
}

/** Marks how the last run went; some failures also pause the delivery until someone looks at it. */
async function record(services: McpServices, id: string, status: 'sent' | 'failed' | 'checked', error: ScheduleError | null, pause = false) {
  await services.db.query(
    `UPDATE dashboard_schedules SET last_run_at = now(), last_status = $2, last_error = $3, paused = paused OR $4 WHERE id = $1`,
    [id, status, error, pause],
  );
}

/** Keeps what an alert's check found: its state, since when, the figures it read, and when it last went out. */
async function settle(services: McpServices, id: string, check: Check, sent: boolean) {
  const state = check.holds ? 'firing' : 'ok';
  await services.db.query(
    `UPDATE dashboard_schedules SET alert_state = $2, alert_since = CASE WHEN alert_state IS DISTINCT FROM $2 THEN now() ELSE alert_since END,
            alert_check = $3, alert_sent_at = CASE WHEN $4 THEN now() ELSE alert_sent_at END
      WHERE id = $1`,
    [id, state, JSON.stringify(check), sent],
  );
}

/**
 * Sends the deliveries whose time came. Each is claimed first (its next time
 * moved forward in one statement), so another process that saw it due too
 * skips it. A delivery missed while the server was off goes out once. An
 * alert is checked, and sent only when what it found calls for an email.
 */
export async function runDueSchedules(services: McpServices, mailer: Mailer, now = new Date(), pdf?: PageRenderer): Promise<{ sent: number; failed: number }> {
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
      // Members who no longer see it are left out, and addresses outside the team in a domain
      // the organization no longer approves; the others still get it.
      const chosen = new Map(
        (await services.db.query<{ user_id: string; token: string }>('SELECT user_id, token FROM dashboard_schedule_recipients WHERE schedule_id = $1', [r.id])).map((x) => [
          x.user_id,
          x.token,
        ]),
      );
      const domains = await deliveryDomains(services.db, r.team_id);
      const audience = await dashboards.audience(r.slug);
      const members: Addressee[] = audience.filter((m) => chosen.has(m.user_id)).map((m) => ({ email: m.email, stop: chosen.get(m.user_id)!, outside: false }));
      const guests = await services.db.query<{ email: string; token: string }>('SELECT email, token FROM dashboard_schedule_guests WHERE schedule_id = $1 ORDER BY email', [r.id]);
      // An address added from outside whose owner joined the team since: the dashboard's access
      // decides for them now, and nobody gets the same email twice.
      const joined = new Set(
        guests.length
          ? (
              await services.db.query<{ email: string }>(
                'SELECT lower(u.email) AS email FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 AND lower(u.email) = ANY($2::text[])',
                [r.team_id, guests.map((g) => g.email)],
              )
            ).map((m) => m.email)
          : [],
      );
      const sees = new Set(audience.map((m) => m.email.toLowerCase()));
      const already = new Set(members.map((m) => m.email.toLowerCase()));
      const to: Addressee[] = [
        ...members,
        ...guests
          .filter((g) => domains.includes(domainOf(g.email)) && (!joined.has(g.email) || sees.has(g.email)) && !already.has(g.email))
          .map((g) => ({ email: g.email, stop: g.token, outside: true })),
      ];
      if (!to.length) {
        await fail('no_recipients');
        continue;
      }
      const read = await readPublished(services, who, r.slug, r.filters, { fresh: true, also: r.condition ? conditionSources(r.condition) : [] });
      let alert: AlertMail | undefined;
      if (r.condition) {
        const check = checkCondition(r.condition, read.result.data, read.money);
        if (check.holds === null) {
          // Nothing is known: the state stays as it was, and the next check tries again.
          await services.db.query('UPDATE dashboard_schedules SET alert_check = $2 WHERE id = $1', [r.id, JSON.stringify(check)]);
          await fail('figure_failed');
          continue;
        }
        const event = alertEvent(r.condition, r.alert_state, check.holds);
        if (!event) {
          await settle(services, r.id, check, false);
          await record(services, r.id, 'checked', null);
          continue;
        }
        alert = { event, condition: r.condition, check, sources: sourceNames(read.page.doc) };
      }
      const { messages, failedSources, pdfFailed } = await compose(
        services,
        who,
        read,
        { slug: r.slug, filters: r.filters, attachCsv: r.attach_csv, dataFormat: r.data_format, attachPdf: r.attach_pdf, when: whenOf(r), scheduledBy: r.created_by_name, test: false, ...(alert ? { alert } : {}) },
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
        // An alert keeps its state: the next check sends it again.
        if (alert) await services.db.query('UPDATE dashboard_schedules SET alert_check = $2 WHERE id = $1', [r.id, JSON.stringify(alert.check)]);
        await fail('send_failed');
        continue;
      }
      if (alert) await settle(services, r.id, alert.check, true);
      sent++;
      await record(services, r.id, 'sent', delivered < messages.length ? 'send_failed' : failedSources ? 'data_failed' : pdfFailed ? 'pdf_failed' : null);
    } catch (err) {
      console.error('[schedules]', err instanceof Error ? err.message : err);
      await fail('data_failed');
    }
  }
  return { sent, failed };
}

/** What the link to stop a delivery shows: which delivery, for whom, in the team's language. Null for a link that no longer works. */
export async function stopLink(services: McpServices, token: string) {
  if (!/^[\w-]{20,64}$/.test(token)) return null;
  const rows = await services.db.query<{
    schedule_id: string;
    email: string;
    outside: boolean;
    title: string;
    slug: string;
    team_id: string;
    team: string;
    organization_id: string;
    scheduled_by: string;
    frequency: Frequency;
    weekday: number | null;
    month_day: number | null;
    hour: number;
  }>(
    `SELECT s.id AS schedule_id, p.email, p.outside, d.title, d.slug, t.id AS team_id, t.name AS team, t.organization_id, u.name AS scheduled_by,
            s.frequency, s.weekday, s.month_day, s.hour
       FROM (SELECT r.schedule_id, m.email, false AS outside FROM dashboard_schedule_recipients r JOIN users m ON m.id = r.user_id WHERE r.token = $1
             UNION ALL
             SELECT g.schedule_id, g.email, true AS outside FROM dashboard_schedule_guests g WHERE g.token = $1) p
       JOIN dashboard_schedules s ON s.id = p.schedule_id
       JOIN dashboards d ON d.id = s.dashboard_id
       JOIN teams t ON t.id = d.team_id
       JOIN users u ON u.id = s.created_by`,
    [token],
  );
  const r = rows[0];
  if (!r) {
    // A scheduled investigation's answers come with the same kind of link.
    const found = await investigationStopLink(services, token);
    return found ? { ...found, kind: 'investigation' as const, outside: false, slug: '', region: await teamRegion(services, found.team_id) } : null;
  }
  const region = await teamRegion(services, r.team_id);
  return { ...r, kind: 'delivery' as const, when: whenOf(r as unknown as ScheduleRow), region };
}

/** Stops a delivery for whoever holds the link: they leave its list. Recorded in the team's audit log. */
export async function stopDelivery(services: McpServices, token: string): Promise<boolean> {
  const found = await stopLink(services, token);
  if (!found) return false;
  const gone =
    found.kind === 'investigation'
      ? await services.db.query('DELETE FROM analysis_schedule_recipients WHERE token = $1 RETURNING user_id', [token])
      : found.outside
        ? await services.db.query('DELETE FROM dashboard_schedule_guests WHERE token = $1 RETURNING email', [token])
        : await services.db.query('DELETE FROM dashboard_schedule_recipients WHERE token = $1 RETURNING user_id', [token]);
  if (!gone.length) return false;
  await audit(services.db, {
    organizationId: found.organization_id,
    teamId: found.team_id,
    action: found.kind === 'investigation' ? 'investigation.unsubscribe' : 'schedule.unsubscribe',
    target: found.kind === 'investigation' ? found.title : found.slug,
    details: { email: found.email, outside: found.outside },
  });
  return true;
}

/** Looks for due deliveries now and every minute. The timer never keeps the process alive. */
export function startSchedules(services: McpServices, mailer: Mailer, pdf?: PageRenderer, everyMs = 60_000): NodeJS.Timeout {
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
