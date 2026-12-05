import type { MailAttachment, MailLocale, MailMessage } from '../mail.js';
import type { DatePreset, DateRange } from '../shared/template.js';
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
 */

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
  /** A test sent to the person who asked for it. */
  test: boolean;
  /** Sent to an address outside the team: no button to open the dashboard. */
  outside?: boolean | undefined;
  /** The person's link to stop receiving it; none for a test. */
  stopUrl?: string | null | undefined;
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
    attached: { csv: 'The data is attached as CSV.', pdf: 'The dashboard is attached as PDF.', both: 'The dashboard is attached as PDF, and its data as CSV.' },
    tab: (label: string) => `Tab: ${label}`,
    why: (who: string, team: string, when: string) => `${when}, because ${who} scheduled it in ${team}. To change it, open the dashboard and go to Share.`,
    whyOutside: (who: string, team: string, when: string) => `${when}, because ${who} (${team}) added you to this delivery.`,
    noFiguresOutside: 'This dashboard has no key figures to show here.',
    someFailedOutside: (n: number) => `${n === 1 ? 'One data source' : `${n} data sources`} could not be read.`,
    stop: 'Stop receiving it',
    test: 'This is a test you asked for: the scheduled delivery goes to the people chosen, at its time.',
    testSubject: 'Test',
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
    attached: { csv: 'Los datos van adjuntos en CSV.', pdf: 'El tablero va adjunto en PDF.', both: 'El tablero va adjunto en PDF, y sus datos en CSV.' },
    tab: (label: string) => `Pestaña: ${label}`,
    why: (who: string, team: string, when: string) => `${when}, porque ${who} lo programó en ${team}. Para cambiarlo, abre el tablero y ve a Compartir.`,
    whyOutside: (who: string, team: string, when: string) => `${when}, porque ${who} (${team}) te añadió a este envío.`,
    noFiguresOutside: 'Este tablero no tiene cifras clave que mostrar aquí.',
    someFailedOutside: (n: number) => `${n === 1 ? 'Una fuente de datos no se pudo leer' : `${n} fuentes de datos no se pudieron leer`}.`,
    stop: 'Dejar de recibirlo',
    test: 'Es una prueba que pediste: el envío programado llega a las personas elegidas, a su hora.',
    testSubject: 'Prueba',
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
  if (lang === 'es') {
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

/** What goes with the email, in words: the dashboard as PDF, its data as CSV, or both. */
function attachedText(attachments: MailAttachment[], lang: Lang): string {
  const pdf = attachments.some((a) => a.contentType === 'application/pdf');
  const csv = attachments.some((a) => a.contentType.startsWith('text/csv'));
  const said = TEXT[lang].attached;
  return pdf && csv ? said.both : pdf ? said.pdf : csv ? said.csv : '';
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

export function deliveryMail(d: Delivery, l: MailLocale): MailMessage {
  const lang = langOf(l);
  const T = TEXT[lang];
  const periods = d.periods.map((p) => (d.periods.length > 1 ? `${p.label}: ` : '') + periodText(p, l));
  const subject = `${d.test ? `[${T.testSubject}] ` : ''}${d.title}${d.periods[0] ? ` · ${PRESETS[lang][d.periods[0].preset] ?? d.periods[0].preset}` : ''}`;
  const asOf = `${T.asOf} ${moment(d.loadedAt, l, d.timeZone)}`;
  const shown = (f: Figure) => (f.failed ? T.failed : f.mixed ? T.mixed : f.value);
  const changeText = (f: Figure) => (f.change ? `${f.change.text}${f.change.tone === 'good' ? ' ✓' : f.change.tone === 'bad' ? ' ⚠' : ''} ${f.change.against === 'first' ? T.first : T.previous}` : '');
  const when = describeWhen(d.when, d.timeZone, l);
  const why = d.test ? T.test : d.outside ? T.whyOutside(d.scheduledBy, d.team, when) : T.why(d.scheduledBy, d.team, when);
  const attached = attachedText(d.attachments, lang);
  const noFigures = d.outside ? T.noFiguresOutside : T.noFigures;
  const someFailed = d.outside ? T.someFailedOutside : T.someFailed;

  const text = [
    d.title,
    ...periods,
    asOf,
    '',
    ...(d.figures.length ? d.figures.map((f) => `${f.label}: ${shown(f)}${f.change ? ` (${changeText(f)})` : ''}`) : [noFigures]),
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
${d.test ? `<p style="margin:0 0 12px;padding:8px 12px;background:#ecfdf5;border-radius:6px;font-size:13px;color:#065f46;">${esc(T.test)}</p>` : ''}
<h1 style="margin:0 0 6px;font-size:22px;line-height:28px;">${esc(d.title)}</h1>
${periods.map((p) => `<p style="margin:0;font-size:14px;color:#374151;">${esc(p)}</p>`).join('\n')}
<p style="margin:4px 0 0;font-size:12px;color:#6b7280;">${esc(asOf)}</p>
</td></tr>
<tr><td style="padding:12px 20px;">
${d.figures.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="6">${rows.join('\n')}</table>` : `<p style="margin:0 4px;font-size:14px;color:#374151;">${esc(noFigures)}</p>`}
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
