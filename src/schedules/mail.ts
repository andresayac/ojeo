import type { MailAttachment, MailLocale, MailMessage } from '../mail.js';
import type { Aggregate, DatePreset, DateRange } from '../shared/template.js';
import type { AlertCondition, Check, FigureRef, FigureValue, Operator } from './alerts.js';
import type { Figure } from './figures.js';
import type { When } from './when.js';

/**
 * The email of a scheduled delivery: the dashboard's title, the period its
 * figures cover, the key figures with their change, a button that opens the
 * dashboard with the same filters, and why the person gets it. Plain text for
 * every client, and the same laid out in HTML with inline styles. The
 * dashboard itself may go with it as a PDF, and its data as CSV.
 *
 * People outside the team cannot open the dashboard, so their email has no
 * button: what it shows is all they get. Every email has a link to stop
 * receiving it, also in the headers mail programs use for "Unsubscribe".
 *
 * An alert's email starts with its condition: that it holds (with the
 * warning sign), that it no longer does, or, in a test, how it stands now,
 * with the figures it read.
 */

/** What an alert's email says about its condition. quiet and unknown are for tests: it does not hold, or could not be checked. */
export interface AlertMail {
  event: 'firing' | 'resolved' | 'quiet' | 'unknown';
  condition: AlertCondition;
  check: Check;
  /** The names of the dashboard's data sources, for figures without a label. */
  sources: Record<string, string>;
}

export interface Delivery {
  to: string;
  title: string;
  team: string;
  /** The dashboard, signed in, with the delivery's filters. */
  url: string;
  /** Each date filter: its label, the preset and the dates it covered. */
  periods: { label: string; preset: DatePreset; range: DateRange }[];
  figures: Figure[];
  loadedAt: Date;
  scheduledBy: string;
  when: When;
  timeZone: string;
  /** Data sources that could not be read. */
  failedSources: number;
  attachments: MailAttachment[];
  /** The format of the attached data, as people know it: CSV, or a plugin's (Excel). */
  dataFormat?: string | undefined;
  /** A test sent to the person who asked for it. */
  test: boolean;
  /** Sent to an address outside the team: no button to open the dashboard. */
  outside?: boolean | undefined;
  /** The person's link to stop receiving it; none for a test. */
  stopUrl?: string | null | undefined;
  /** It is an alert's. */
  alert?: AlertMail | null | undefined;
}

type Lang = 'en' | 'es';
const langOf = (l: MailLocale): Lang => (l.locale.toLowerCase().startsWith('es') ? 'es' : 'en');

const PRESETS: Record<Lang, Partial<Record<DatePreset, string>>> = {
  en: { today: 'Today', yesterday: 'Yesterday', last_7_days: 'Last 7 days', last_30_days: 'Last 30 days', this_month: 'This month', last_month: 'Last month', this_year: 'This year' },
  es: { today: 'Hoy', yesterday: 'Ayer', last_7_days: 'Últimos 7 días', last_30_days: 'Últimos 30 días', this_month: 'Este mes', last_month: 'El mes pasado', this_year: 'Este año' },
};

const TEXT = {
  en: {
    asOf: 'Data as of',
    open: 'Open the dashboard',
    mixed: 'Mixed currencies',
    failed: 'Could not be read',
    previous: 'vs previous period',
    first: 'over the period',
    noFigures: 'This dashboard has no key figures to show here. Open it to see its charts and tables.',
    someFailed: (n: number) => `${n === 1 ? 'One data source' : `${n} data sources`} could not be read. Open the dashboard to see what happened.`,
    attached: {
      csv: (format: string) => `The data is attached as ${format}.`,
      pdf: 'The dashboard is attached as PDF.',
      both: (format: string) => `The dashboard is attached as PDF, and its data as ${format}.`,
    },
    tab: (label: string) => `Tab: ${label}`,
    why: (who: string, team: string, when: string) => `${when}, because ${who} scheduled it in ${team}. To change it, open the dashboard and go to Share.`,
    whyOutside: (who: string, team: string, when: string) => `${when}, because ${who} (${team}) added you to this delivery.`,
    noFiguresOutside: 'This dashboard has no key figures to show here.',
    someFailedOutside: (n: number) => `${n === 1 ? 'One data source' : `${n} data sources`} could not be read.`,
    stop: 'Stop receiving it',
    test: 'This is a test you asked for: the scheduled delivery goes to the people chosen, at its time.',
    testSubject: 'Test',
    alert: {
      ops: { above: 'is above', at_least: 'is at or above', below: 'is below', at_most: 'is at or below', equals: 'is', not_equals: 'is not' } as Record<Operator, string>,
      aggs: { sum: 'Sum', avg: 'Average', min: 'Minimum', max: 'Maximum', count: 'Count', first: 'First', last: 'Last' } as Record<Aggregate, string>,
      figure: (agg: string, column: string, source: string) => `${agg} of ${column} (${source})`,
      rows: (source: string) => `Rows (${source})`,
      noMatch: (a: string, b: string) => `${a} and ${b} do not match`,
      resolved: 'Resolved',
      difference: 'Difference',
      allowed: 'allowed',
      quiet: 'Right now this does not hold:',
      unknown: 'It could not be checked now:',
      problem: { source_failed: 'its data could not be read', no_column: (c: string) => `its data has no column "${c}"`, no_value: 'nothing to work it out from' },
      why: (who: string, team: string, when: string) => `Checked ${when}, because ${who} set this alert in ${team}. To change it, open the dashboard and go to Share.`,
      whyOutside: (who: string, team: string, when: string) => `Checked ${when}, because ${who} (${team}) added you to this alert.`,
      test: 'This is a test you asked for: the alert goes to the people chosen when its condition starts to hold.',
    },
  },
  es: {
    asOf: 'Datos a',
    open: 'Abrir el tablero',
    mixed: 'Varias monedas',
    failed: 'No se pudo leer',
    previous: 'vs periodo anterior',
    first: 'en el periodo',
    noFigures: 'Este tablero no tiene cifras clave que mostrar aquí. Ábrelo para ver sus gráficos y tablas.',
    someFailed: (n: number) => `${n === 1 ? 'Una fuente de datos no se pudo leer' : `${n} fuentes de datos no se pudieron leer`}. Abre el tablero para ver qué pasó.`,
    attached: {
      csv: (format: string) => `Los datos van adjuntos en ${format}.`,
      pdf: 'El tablero va adjunto en PDF.',
      both: (format: string) => `El tablero va adjunto en PDF, y sus datos en ${format}.`,
    },
    tab: (label: string) => `Pestaña: ${label}`,
    why: (who: string, team: string, when: string) => `${when}, porque ${who} lo programó en ${team}. Para cambiarlo, abre el tablero y ve a Compartir.`,
    whyOutside: (who: string, team: string, when: string) => `${when}, porque ${who} (${team}) te añadió a este envío.`,
    noFiguresOutside: 'Este tablero no tiene cifras clave que mostrar aquí.',
    someFailedOutside: (n: number) => `${n === 1 ? 'Una fuente de datos no se pudo leer' : `${n} fuentes de datos no se pudieron leer`}.`,
    stop: 'Dejar de recibirlo',
    test: 'Es una prueba que pediste: el envío programado llega a las personas elegidas, a su hora.',
    testSubject: 'Prueba',
    alert: {
      ops: { above: 'supera', at_least: 'llega a', below: 'está por debajo de', at_most: 'no pasa de', equals: 'es', not_equals: 'no es' } as Record<Operator, string>,
      aggs: { sum: 'Suma', avg: 'Media', min: 'Mínimo', max: 'Máximo', count: 'Recuento', first: 'Primero', last: 'Último' } as Record<Aggregate, string>,
      figure: (agg: string, column: string, source: string) => `${agg} de ${column} (${source})`,
      rows: (source: string) => `Filas (${source})`,
      noMatch: (a: string, b: string) => `${a} y ${b} no cuadran`,
      resolved: 'Resuelta',
      difference: 'Diferencia',
      allowed: 'permitida',
      quiet: 'Ahora mismo no se cumple:',
      unknown: 'No se pudo comprobar ahora:',
      problem: { source_failed: 'sus datos no se pudieron leer', no_column: (c: string) => `sus datos no tienen la columna «${c}»`, no_value: 'no hay de qué calcularla' },
      why: (who: string, team: string, when: string) => `Se comprueba ${when}, porque ${who} creó esta alerta en ${team}. Para cambiarla, abre el tablero y ve a Compartir.`,
      whyOutside: (who: string, team: string, when: string) => `Se comprueba ${when}, porque ${who} (${team}) te añadió a esta alerta.`,
      test: 'Es una prueba que pediste: la alerta llega a las personas elegidas cuando su condición empieza a cumplirse.',
    },
  },
} as const;

const pad = (n: number) => String(n).padStart(2, '0');

function weekdayName(weekday: number, locale: string): string {
  // 1 January 2024 was a Monday.
  return new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, weekday)));
}

/** "Every Monday at 08:00 (Europe/Madrid)". */
export function describeWhen(when: When, timeZone: string, l: MailLocale): string {
  const at = `${pad(when.hour)}:00`;
  const lang = langOf(l);
  const day = when.weekday ? weekdayName(when.weekday, lang === 'es' ? 'es' : 'en') : '';
  let text: string;
  if (when.frequency === 'hourly') {
    text = lang === 'es' ? 'Cada hora' : 'Every hour';
  } else if (lang === 'es') {
    text =
      when.frequency === 'daily'
        ? `Todos los días a las ${at}`
        : when.frequency === 'weekdays'
          ? `De lunes a viernes a las ${at}`
          : when.frequency === 'weekly'
            ? `Cada ${day} a las ${at}`
            : `El día ${when.month_day} de cada mes a las ${at}`;
  } else {
    text =
      when.frequency === 'daily'
        ? `Every day at ${at}`
        : when.frequency === 'weekdays'
          ? `Monday to Friday at ${at}`
          : when.frequency === 'weekly'
            ? `Every ${day} at ${at}`
            : `On day ${when.month_day} of every month at ${at}`;
  }
  return `${text} (${timeZone})`;
}

function day(iso: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
  } catch {
    return iso;
  }
}

/** "Last 7 days · 28 Nov 2026 – 4 Dec 2026". */
export function periodText(p: Delivery['periods'][number], l: MailLocale): string {
  const name = PRESETS[langOf(l)][p.preset] ?? p.preset;
  const dates = p.range.from === p.range.to ? day(p.range.from, l.locale) : `${day(p.range.from, l.locale)} – ${day(p.range.to, l.locale)}`;
  return `${name} · ${dates}`;
}

function moment(date: Date, l: MailLocale, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(l.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** What goes with the email, in words: the dashboard as PDF, its data as CSV (or a plugin's format), or both. */
function attachedText(attachments: MailAttachment[], lang: Lang, format = 'CSV'): string {
  const pdf = attachments.some((a) => a.contentType === 'application/pdf');
  const data = attachments.some((a) => a.contentType !== 'application/pdf');
  const said = TEXT[lang].attached;
  return pdf && data ? said.both(format) : pdf ? said.pdf : data ? said.csv(format) : '';
}

/**
 * What the PDF of a delivery says around the dashboard: its title and the
 * lines above it (the period, the tab, when the data is from), and the small
 * print at the foot of each sheet.
 */
export function pdfText(d: Pick<Delivery, 'title' | 'team' | 'periods' | 'loadedAt' | 'timeZone'>, l: MailLocale, tab?: string): { heading: { title: string; lines: string[] }; footer: string } {
  const T = TEXT[langOf(l)];
  const lines = d.periods.map((p) => (d.periods.length > 1 ? `${p.label}: ` : '') + periodText(p, l));
  if (tab) lines.push(T.tab(tab));
  lines.push(`${T.asOf} ${moment(d.loadedAt, l, d.timeZone)}`);
  return { heading: { title: d.title, lines }, footer: `${d.title} · ${d.team}` };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TONE = { good: '#047857', bad: '#b45309', flat: '#6b7280' } as const;

/** A figure's name: its label on the page, or what it adds up and from where. */
export function figureName(ref: FigureRef, sources: Record<string, string>, l: MailLocale): string {
  if (ref.label) return ref.label;
  const A = TEXT[langOf(l)].alert;
  const source = sources[ref.source] ?? ref.source;
  return ref.column ? A.figure(A.aggs[ref.aggregate], ref.column, source) : A.rows(source);
}

/** "Sales is below 100", "Orders and Invoices do not match". */
export function conditionSentence(a: Pick<AlertMail, 'condition' | 'check' | 'sources'>, l: MailLocale): string {
  const A = TEXT[langOf(l)].alert;
  const c = a.condition;
  if (c.kind === 'match') return A.noMatch(figureName(c.figure, a.sources, l), figureName(c.other, a.sources, l));
  return `${figureName(c.figure, a.sources, l)} ${A.ops[c.op]} ${a.check.limit}`;
}

/** The figures an alert read, one line each, and for a match how far apart they are. */
function alertLines(a: AlertMail, l: MailLocale): string[] {
  const A = TEXT[langOf(l)].alert;
  const shown = (v: FigureValue) =>
    v.problem === null ? v.text : v.problem === 'no_column' ? A.problem.no_column(v.missing ?? '') : A.problem[v.problem];
  const refs = a.condition.kind === 'match' ? [a.condition.figure, a.condition.other] : [a.condition.figure];
  const lines = a.check.values.map((v, i) => `${figureName(refs[i]!, a.sources, l)}: ${shown(v)}`);
  const d = a.check.difference;
  if (d) lines.push(`${A.difference}: ${d.text}${d.percent ? ` (${d.percent})` : ''} · ${A.allowed}: ${a.check.limit}`);
  return lines;
}

const BANNER = {
  firing: { color: '#92400e', background: '#fffbeb', border: '#fcd34d' },
  resolved: { color: '#065f46', background: '#ecfdf5', border: '#6ee7b7' },
  quiet: { color: '#374151', background: '#f9fafb', border: '#e5e7eb' },
  unknown: { color: '#374151', background: '#f9fafb', border: '#e5e7eb' },
} as const;

/** The first line of an alert's email: what happened to its condition. */
function alertHeading(a: AlertMail, l: MailLocale): string {
  const A = TEXT[langOf(l)].alert;
  const sentence = conditionSentence(a, l);
  if (a.event === 'firing') return `⚠ ${sentence}`;
  if (a.event === 'resolved') return `✓ ${A.resolved}: ${sentence}`;
  return `${a.event === 'quiet' ? A.quiet : A.unknown} ${sentence}`;
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function deliveryMail(d: Delivery, l: MailLocale): MailMessage {
  const lang = langOf(l);
  const T = TEXT[lang];
  const periods = d.periods.map((p) => (d.periods.length > 1 ? `${p.label}: ` : '') + periodText(p, l));
  const alert = d.alert ?? null;
  const subject = `${d.test ? `[${T.testSubject}] ` : ''}${
    alert
      ? `${alert.event === 'firing' || alert.event === 'resolved' ? alertHeading(alert, l) : conditionSentence(alert, l)} · ${d.title}`
      : `${d.title}${d.periods[0] ? ` · ${PRESETS[lang][d.periods[0].preset] ?? d.periods[0].preset}` : ''}`
  }`;
  const asOf = `${T.asOf} ${moment(d.loadedAt, l, d.timeZone)}`;
  const shown = (f: Figure) => (f.failed ? T.failed : f.mixed ? T.mixed : f.value);
  const changeText = (f: Figure) => (f.change ? `${f.change.text}${f.change.tone === 'good' ? ' ✓' : f.change.tone === 'bad' ? ' ⚠' : ''} ${f.change.against === 'first' ? T.first : T.previous}` : '');
  const when = describeWhen(d.when, d.timeZone, l);
  const said = alert ? { test: T.alert.test, why: T.alert.why, whyOutside: T.alert.whyOutside, when: lowerFirst(when) } : { test: T.test, why: T.why, whyOutside: T.whyOutside, when };
  const why = d.test ? said.test : d.outside ? said.whyOutside(d.scheduledBy, d.team, said.when) : said.why(d.scheduledBy, d.team, said.when);
  const heading = alert ? alertHeading(alert, l) : '';
  const lines = alert ? alertLines(alert, l) : [];
  const attached = attachedText(d.attachments, lang, d.dataFormat);
  const noFigures = d.outside ? T.noFiguresOutside : T.noFigures;
  const someFailed = d.outside ? T.someFailedOutside : T.someFailed;

  const text = [
    d.title,
    ...periods,
    asOf,
    ...(alert ? ['', heading, ...lines] : []),
    '',
    // An alert's email is about its condition: without key figures it says nothing more.
    ...(d.figures.length ? d.figures.map((f) => `${f.label}: ${shown(f)}${f.change ? ` (${changeText(f)})` : ''}`) : alert ? [] : [noFigures]),
    ...(d.failedSources ? ['', someFailed(d.failedSources)] : []),
    ...(attached ? ['', attached] : []),
    ...(d.outside ? [] : ['', `${T.open}: ${d.url}`]),
    '',
    why,
    ...(d.stopUrl ? [`${T.stop}: ${d.stopUrl}`] : []),
  ].join('\n');

  // Rows of three, or of two when that leaves none alone (two or four figures).
  const columns = d.figures.length === 1 ? 1 : d.figures.length === 2 || d.figures.length === 4 ? 2 : 3;
  const width = `${Math.floor(100 / columns)}%`;
  const cells = d.figures.map(
    (f) => `<td style="width:${width};padding:12px;vertical-align:top;border:1px solid #e5e7eb;border-radius:8px;">
<div style="font-size:12px;color:#6b7280;margin-bottom:4px;">${esc(f.label)}</div>
<div style="font-size:22px;font-weight:700;color:${f.failed || f.mixed ? '#6b7280' : '#111827'};${f.failed || f.mixed ? 'font-size:14px;' : ''}">${esc(shown(f))}</div>
${f.change ? `<div style="font-size:12px;margin-top:4px;color:${TONE[f.change.tone]};">${esc(changeText(f))}</div>` : ''}
</td>`,
  );
  const rows: string[] = [];
  for (let i = 0; i < cells.length; i += columns) {
    const row = cells.slice(i, i + columns);
    while (row.length < columns) row.push(`<td style="width:${width};"></td>`);
    rows.push(`<tr>${row.join('')}</tr>`);
  }
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(d.title)}</title></head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;">
<tr><td style="padding:24px 24px 8px;">
${d.test ? `<p style="margin:0 0 12px;padding:8px 12px;background:#ecfdf5;border-radius:6px;font-size:13px;color:#065f46;">${esc(said.test)}</p>` : ''}
<h1 style="margin:0 0 6px;font-size:22px;line-height:28px;">${esc(d.title)}</h1>
${periods.map((p) => `<p style="margin:0;font-size:14px;color:#374151;">${esc(p)}</p>`).join('\n')}
<p style="margin:4px 0 0;font-size:12px;color:#6b7280;">${esc(asOf)}</p>
</td></tr>
${
  alert
    ? `<tr><td style="padding:12px 24px 0;">
<div style="padding:12px 14px;border:1px solid ${BANNER[alert.event].border};background:${BANNER[alert.event].background};border-radius:8px;color:${BANNER[alert.event].color};">
<div style="font-size:15px;font-weight:700;line-height:21px;">${esc(heading)}</div>
${lines.map((x) => `<div style="font-size:13px;margin-top:4px;">${esc(x)}</div>`).join('\n')}
</div>
</td></tr>`
    : ''
}
<tr><td style="padding:12px 20px;">
${
  d.figures.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="6">${rows.join('\n')}</table>`
    : alert
      ? ''
      : `<p style="margin:0 4px;font-size:14px;color:#374151;">${esc(noFigures)}</p>`
}
${d.failedSources ? `<p style="margin:12px 4px 0;font-size:13px;color:#b45309;">⚠ ${esc(someFailed(d.failedSources))}</p>` : ''}
${attached ? `<p style="margin:12px 4px 0;font-size:13px;color:#374151;">${esc(attached)}</p>` : ''}
</td></tr>
${
  d.outside
    ? ''
    : `<tr><td style="padding:8px 24px 24px;">
<a href="${esc(d.url)}" style="display:inline-block;padding:10px 16px;background:#047857;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">${esc(T.open)}</a>
</td></tr>`
}
<tr><td style="padding:16px 24px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">${esc(why)}${
    d.stopUrl ? ` <a href="${esc(d.stopUrl)}" style="color:#6b7280;">${esc(T.stop)}</a>` : ''
  }</td></tr>
</table>
</body></html>`;
  return {
    to: d.to,
    subject,
    text,
    html,
    attachments: d.attachments,
    // One click in the mail program stops it (RFC 8058): it posts to the same link.
    ...(d.stopUrl ? { headers: { 'List-Unsubscribe': `<${d.stopUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
  };
}
