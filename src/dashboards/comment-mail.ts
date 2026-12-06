import type { MailMessage } from '../mail.js';

/** An email telling someone about a comment on a dashboard: they were mentioned, or someone replied in a thread they wrote in. */
export interface CommentMailInput {
  to: string;
  why: 'mention' | 'reply';
  author: string;
  dashboard: string;
  block: string;
  body: string;
  /** Opens the dashboard with the thread. */
  url: string;
  /** The installation's language. */
  language: string;
}

const TEXT = {
  en: {
    mention: (who: string, title: string) => `${who} mentioned you in "${title}"`,
    reply: (who: string, title: string) => `${who} replied in a thread of "${title}"`,
    on: (block: string) => `On the block "${block}":`,
    open: 'Open the comment',
    why: {
      mention: 'You get this email because you were mentioned in a comment.',
      reply: 'You get this email because you wrote in this thread.',
    },
  },
  es: {
    mention: (who: string, title: string) => `${who} te mencionó en «${title}»`,
    reply: (who: string, title: string) => `${who} respondió en un hilo de «${title}»`,
    on: (block: string) => `En el bloque «${block}»:`,
    open: 'Abrir el comentario',
    why: {
      mention: 'Recibes este correo porque te mencionaron en un comentario.',
      reply: 'Recibes este correo porque escribiste en este hilo.',
    },
  },
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function commentMail(m: CommentMailInput): MailMessage {
  const T = m.language.toLowerCase().startsWith('es') ? TEXT.es : TEXT.en;
  const subject = (m.why === 'mention' ? T.mention : T.reply)(m.author, m.dashboard);
  const quote = m.body.length > 600 ? `${m.body.slice(0, 600)}…` : m.body;
  const text = [subject, '', T.on(m.block), quote, '', `${T.open}: ${m.url}`, '', T.why[m.why]].join('\n');
  const html = `<!doctype html>
<html lang="${m.language.slice(0, 2)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;">
<tr><td style="padding:24px 24px 8px;">
<h1 style="margin:0 0 6px;font-size:18px;line-height:25px;">${esc(subject)}</h1>
<p style="margin:0;font-size:13px;color:#6b7280;">${esc(T.on(m.block))}</p>
</td></tr>
<tr><td style="padding:8px 24px;">
<blockquote style="margin:0;padding:10px 14px;border-left:3px solid #047857;background:#f9fafb;font-size:15px;line-height:22px;white-space:pre-wrap;">${esc(quote)}</blockquote>
</td></tr>
<tr><td style="padding:8px 24px 24px;">
<a href="${esc(m.url)}" style="display:inline-block;padding:10px 16px;background:#047857;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">${esc(T.open)}</a>
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">${esc(T.why[m.why])}</td></tr>
</table>
</body></html>`;
  return { to: m.to, subject, text, html };
}
