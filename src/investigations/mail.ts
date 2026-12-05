import type { AnalysisAnswer } from '../ai/analysis.js';
import type { MailMessage } from '../mail.js';
import { describeWhen } from '../schedules/mail.js';
import type { When } from '../schedules/when.js';

/**
 * The email of a scheduled investigation: the question, the answer the
 * analysis assistant gave this time (its conclusion, its findings with how
 * sure each one is, what it could not check, the next step) and, for one that
 * says when to send it, that this holds and why, with the warning sign. The
 * person who set it gets a button to the whole answer, with its tables,
 * charts and the queries behind each figure; it is their conversation, so
 * the others get the text only. Every email has a link to stop receiving it.
 */

export interface InvestigationMailInput {
  to: string;
  question: string;
  /** Its words for when to send it; null: every time. */
  alertWhen: string | null;
  answer: AnalysisAnswer;
  /** The whole answer in the platform, for the person who set it; null for the others. */
  url: string | null;
  team: string;
  scheduledBy: string;
  when: When;
  timeZone: string;
  ranAt: Date;
  /** The person's link to stop receiving it. */
  stopUrl: string | null;
  language: string;
}

type Lang = 'en' | 'es';

const TEXT = {
  en: {
    subject: 'Investigation',
    asOf: 'Answered',
    findings: 'What it found',
    confidence: { confirmed: 'confirmed', likely: 'likely', inconclusive: 'inconclusive' },
    unverified: 'What it could not check',
    next: 'Next step',
    open: 'Open the whole answer',
    openHint: 'With its tables, its charts and the query behind each figure.',
    why: (who: string, team: string, when: string) => `${when}, because ${who} scheduled this question in ${team}.`,
    onlyWhen: (cond: string) => `It is sent only when: ${cond}`,
    stop: 'Stop receiving it',
  },
  es: {
    subject: 'Investigación',
    asOf: 'Respondida',
    findings: 'Qué encontró',
    confidence: { confirmed: 'confirmado', likely: 'probable', inconclusive: 'no concluyente' },
    unverified: 'Qué no pudo comprobar',
    next: 'Siguiente paso',
    open: 'Abrir la respuesta completa',
    openHint: 'Con sus tablas, sus gráficos y la consulta de cada cifra.',
    why: (who: string, team: string, when: string) => `${when}, porque ${who} programó esta pregunta en ${team}.`,
    onlyWhen: (cond: string) => `Solo se envía cuando: ${cond}`,
    stop: 'Dejar de recibirla',
  },
} as const;

const langOf = (language: string): Lang => (language.toLowerCase().startsWith('es') ? 'es' : 'en');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The question, short enough for a subject line. */
export function shortQuestion(question: string, max = 80): string {
  const one = question.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

function moment(date: Date, locale: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** True when the answer says what the person wants to be told about holds. */
export const attentionOf = (answer: AnalysisAnswer) => answer.alert?.holds === true;

export function investigationMail(m: InvestigationMailInput): MailMessage {
  const lang = langOf(m.language);
  const T = TEXT[lang];
  const a = m.answer;
  const attention = m.alertWhen !== null && attentionOf(a);
  const subject = `${attention ? '⚠ ' : ''}${T.subject}: ${shortQuestion(m.question)}`;
  const asOf = `${T.asOf} ${moment(m.ranAt, lang, m.timeZone)}`;
  const when = describeWhen(m.when, m.timeZone, { locale: lang, timeZone: m.timeZone });
  const why = T.why(m.scheduledBy, m.team, when);
  const findings = a.findings.map((f) => `${f.text} (${T.confidence[f.confidence]})`);

  const text = [
    m.question,
    asOf,
    ...(attention && a.alert ? ['', `⚠ ${a.alert.why}`] : []),
    '',
    a.conclusion,
    ...(findings.length ? ['', `${T.findings}:`, ...findings.map((f) => `- ${f}`)] : []),
    ...(a.unverified.length ? ['', `${T.unverified}:`, ...a.unverified.map((u) => `- ${u}`)] : []),
    ...(a.next_step.trim() ? ['', `${T.next}: ${a.next_step}`] : []),
    ...(m.url ? ['', `${T.open}: ${m.url}`] : []),
    '',
    why,
    ...(m.alertWhen ? [T.onlyWhen(m.alertWhen)] : []),
    ...(m.stopUrl ? [`${T.stop}: ${m.stopUrl}`] : []),
  ].join('\n');

  const section = (title: string, items: string[]) =>
    items.length
      ? `<p style="margin:16px 0 6px;font-size:13px;font-weight:600;color:#374151;">${esc(title)}</p>
<ul style="margin:0;padding-left:20px;font-size:14px;line-height:21px;color:#111827;">${items.map((i) => `<li style="margin:0 0 4px;">${esc(i)}</li>`).join('')}</ul>`
      : '';
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(shortQuestion(m.question))}</title></head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;">
<tr><td style="padding:24px 24px 8px;">
<p style="margin:0 0 6px;font-size:12px;color:#6b7280;">${esc(T.subject)}</p>
<h1 style="margin:0 0 6px;font-size:20px;line-height:27px;">${esc(m.question)}</h1>
<p style="margin:0;font-size:12px;color:#6b7280;">${esc(asOf)}</p>
</td></tr>
${
  attention && a.alert
    ? `<tr><td style="padding:12px 24px 0;"><div style="padding:12px 14px;border:1px solid #fcd34d;background:#fffbeb;border-radius:8px;color:#92400e;font-size:15px;font-weight:700;line-height:21px;">⚠ ${esc(a.alert.why)}</div></td></tr>`
    : ''
}
<tr><td style="padding:12px 24px;">
<p style="margin:0;font-size:15px;line-height:23px;">${esc(a.conclusion)}</p>
${section(T.findings, findings)}
${section(T.unverified, a.unverified)}
${a.next_step.trim() ? `<p style="margin:16px 0 0;font-size:14px;line-height:21px;"><strong>${esc(T.next)}:</strong> ${esc(a.next_step)}</p>` : ''}
</td></tr>
${
  m.url
    ? `<tr><td style="padding:8px 24px 24px;">
<a href="${esc(m.url)}" style="display:inline-block;padding:10px 16px;background:#047857;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">${esc(T.open)}</a>
<p style="margin:8px 0 0;font-size:12px;color:#6b7280;">${esc(T.openHint)}</p>
</td></tr>`
    : ''
}
<tr><td style="padding:16px 24px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">${esc(why)}${m.alertWhen ? ` ${esc(T.onlyWhen(m.alertWhen))}` : ''}${
    m.stopUrl ? ` <a href="${esc(m.stopUrl)}" style="color:#6b7280;">${esc(T.stop)}</a>` : ''
  }</td></tr>
</table>
</body></html>`;
  return {
    to: m.to,
    subject,
    text,
    html,
    ...(m.stopUrl ? { headers: { 'List-Unsubscribe': `<${m.stopUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
  };
}
