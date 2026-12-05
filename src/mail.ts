import { createTransport } from 'nodemailer';
import type { Role } from './admin.js';
import { metrics } from './metrics.js';

/** Outgoing mail. Optional: without it, invitation and reset links are shown to copy. */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** The same message laid out, for clients that show HTML; text stays for the others. */
  html?: string;
  attachments?: MailAttachment[];
  /** Extra headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
}

/** A file sent with a message: text (a CSV) or bytes (a PDF). */
export interface MailAttachment {
  filename: string;
  content: string | Buffer;
  contentType: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** Language and time zone of the installation: emails follow them. */
export interface MailLocale {
  locale: string;
  timeZone: string;
}

/** A mailer that counts what it sends, and what the mail server refused, for /metrics. */
export function countedMailer(mailer: Mailer): Mailer {
  return {
    async send(message) {
      try {
        await mailer.send(message);
        metrics.emails.inc({ outcome: 'sent' });
      } catch (err) {
        metrics.emails.inc({ outcome: 'failed' });
        throw err;
      }
    },
  };
}

export function createSmtpMailer(options: { smtpUrl: string; from: string }): Mailer {
  // A mail server that does not answer gives up after 10 seconds, not nodemailer's two minutes:
  // inviting someone waits for it.
  // (nodemailer reads these options from the address's query; settings already in SMTP_URL win.)
  const url = new URL(options.smtpUrl);
  for (const [key, value] of [
    ['connectionTimeout', '10000'],
    ['greetingTimeout', '10000'],
    ['socketTimeout', '20000'],
  ] as const) {
    if (!url.searchParams.has(key)) url.searchParams.set(key, value);
  }
  const transport = createTransport(url.toString());
  return {
    async send(message) {
      await transport.sendMail({
        from: options.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        ...(message.headers ? { headers: message.headers } : {}),
      });
    },
  };
}

/** Sends when a mailer is configured. Never throws: a failed send falls back to the link. */
export async function trySend(mailer: Mailer | undefined, message: MailMessage): Promise<boolean> {
  if (!mailer) return false;
  try {
    await mailer.send(message);
    return true;
  } catch (err) {
    console.error('[mail]', err instanceof Error ? err.message : err);
    return false;
  }
}

const spanish = (l: MailLocale) => l.locale.toLowerCase().startsWith('es');

function when(date: Date, l: MailLocale): string {
  try {
    return new Intl.DateTimeFormat(l.locale, { dateStyle: 'long', timeStyle: 'short', timeZone: l.timeZone }).format(date);
  } catch {
    return date.toUTCString();
  }
}

const ROLE_NAMES: Record<'en' | 'es', Record<Role, string>> = {
  en: { lead: 'lead', editor: 'editor', viewer: 'viewer' },
  es: { lead: 'responsable', editor: 'editor', viewer: 'lector' },
};

export function invitationMail(
  input: {
    to: string;
    url: string;
    invitedBy: string;
    kind: 'team' | 'organization';
    team?: string;
    organization: string;
    role?: Role;
    expiresAt: Date;
  },
  l: MailLocale,
): MailMessage {
  const until = when(input.expiresAt, l);
  if (spanish(l)) {
    const role = input.role ? ROLE_NAMES.es[input.role] : '';
    const team = input.kind === 'team';
    return {
      to: input.to,
      subject: team
        ? `${input.invitedBy} te ha invitado a ${input.team} (${input.organization})`
        : `${input.invitedBy} te ha invitado a administrar ${input.organization}`,
      text: [
        team
          ? `${input.invitedBy} te ha invitado al equipo ${input.team} de ${input.organization} como ${role}.`
          : `${input.invitedBy} te ha invitado a administrar la organización ${input.organization}: crear sus equipos y nombrar a sus responsables.`,
        '',
        'Abre este enlace para aceptar:',
        input.url,
        '',
        `El enlace funciona hasta el ${until}. Si no esperabas esta invitación, ignora este correo.`,
      ].join('\n'),
    };
  }
  const role = input.role ? ROLE_NAMES.en[input.role] : '';
  const team = input.kind === 'team';
  return {
    to: input.to,
    subject: team ? `${input.invitedBy} invited you to ${input.team} (${input.organization})` : `${input.invitedBy} invited you to administer ${input.organization}`,
    text: [
      team
        ? `${input.invitedBy} invited you to the ${input.team} team of ${input.organization} as ${role}.`
        : `${input.invitedBy} invited you to administer the ${input.organization} organization: create its teams and appoint their leads.`,
      '',
      'Open this link to accept:',
      input.url,
      '',
      `The link works until ${until}. If you were not expecting this, ignore this email.`,
    ].join('\n'),
  };
}

export function resetMail(input: { to: string; url: string; expiresAt: Date }, l: MailLocale): MailMessage {
  const until = when(input.expiresAt, l);
  if (spanish(l)) {
    return {
      to: input.to,
      subject: 'Elige una contraseña nueva',
      text: [
        'Alguien ha pedido una contraseña nueva para este correo.',
        '',
        'Abre este enlace para elegirla:',
        input.url,
        '',
        `El enlace funciona una sola vez, hasta el ${until}. Si no has sido tú, ignora este correo: tu contraseña no cambia.`,
      ].join('\n'),
    };
  }
  return {
    to: input.to,
    subject: 'Set a new password',
    text: [
      'Someone asked to set a new password for this email.',
      '',
      'Open this link to choose a new one:',
      input.url,
      '',
      `The link works once, until ${until}. If it was not you, ignore this email: your password does not change.`,
    ].join('\n'),
  };
}
