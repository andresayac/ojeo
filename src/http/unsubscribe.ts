import type { Context, Hono } from 'hono';
import type { McpServices } from '../mcp.js';
import { describeWhen } from '../schedules/mail.js';
import { stopDelivery, stopLink } from '../schedules/service.js';

/**
 * The link in every delivery email to stop receiving it, for members and for
 * people outside the team alike: nobody signs in. Opening it only asks; the
 * button (a POST) stops it, so a mail scanner that follows links stops
 * nothing. Mail programs that offer "Unsubscribe" post to the same address
 * (RFC 8058). The page is the server's own, in the team's language.
 */

const TEXT = {
  en: {
    title: (t: string) => `Stop receiving “${t}”?`,
    gets: (email: string, t: string, when: string, who: string, team: string) => `${email} gets “${t}” by email, ${when.charAt(0).toLowerCase()}${when.slice(1)}. ${who} (${team}) scheduled it.`,
    button: 'Stop receiving it',
    done: 'Done',
    doneText: (email: string, t: string) => `${email} will not get “${t}” by email any more.`,
    gone: 'This link no longer works',
    goneText: 'Whoever it was for no longer gets this delivery, or it was removed.',
  },
  es: {
    title: (t: string) => `¿Dejar de recibir «${t}»?`,
    gets: (email: string, t: string, when: string, who: string, team: string) => `${email} recibe «${t}» por correo: ${when.charAt(0).toLowerCase()}${when.slice(1)}. Lo programó ${who} (${team}).`,
    button: 'Dejar de recibirlo',
    done: 'Hecho',
    doneText: (email: string, t: string) => `${email} ya no recibirá «${t}» por correo.`,
    gone: 'Este enlace ya no funciona',
    goneText: 'Quien lo recibía ya no está en este envío, o el envío se borró.',
  },
} as const;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function page(c: Context, lang: 'en' | 'es', title: string, body: string, status: 200 | 404 = 200) {
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title></head>
<body style="margin:0;padding:48px 16px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
<main style="max-width:480px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;">
<h1 style="margin:0 0 12px;font-size:20px;line-height:28px;">${esc(title)}</h1>
${body}
</main>
</body></html>`;
  return c.html(html, status, {
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    // The key is in the address: it goes nowhere else.
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
  });
}

const paragraph = (text: string) => `<p style="margin:0 0 16px;font-size:15px;line-height:22px;color:#374151;">${esc(text)}</p>`;

export function unsubscribeRoutes(app: Hono, services: McpServices) {
  const gone = (c: Context) => {
    const lang = (services.locale ?? 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
    return page(c, lang, TEXT[lang].gone, paragraph(TEXT[lang].goneText), 404);
  };

  app.get('/unsubscribe/:token', async (c) => {
    const found = await stopLink(services, c.req.param('token'));
    if (!found) return gone(c);
    const lang = found.region.locale.toLowerCase().startsWith('es') ? 'es' : 'en';
    const T = TEXT[lang];
    const when = describeWhen(found.when, found.region.timeZone, found.region);
    return page(
      c,
      lang,
      T.title(found.title),
      `${paragraph(T.gets(found.email, found.title, when, found.scheduled_by, found.team))}
<form method="post"><button type="submit" style="padding:10px 16px;border:0;border-radius:6px;background:#047857;color:#ffffff;font-size:14px;font-weight:600;cursor:pointer;">${esc(T.button)}</button></form>`,
    );
  });

  app.post('/unsubscribe/:token', async (c) => {
    const token = c.req.param('token');
    const found = await stopLink(services, token);
    if (!found || !(await stopDelivery(services, token))) return gone(c);
    const lang = found.region.locale.toLowerCase().startsWith('es') ? 'es' : 'en';
    return page(c, lang, TEXT[lang].done, paragraph(TEXT[lang].doneText(found.email, found.title)));
  });
}
