import { createTransport } from 'nodemailer';

/** Outgoing mail. Optional: without it, invitation and reset links are shown to copy. */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export function createSmtpMailer(options: { smtpUrl: string; from: string }): Mailer {
  const transport = createTransport(options.smtpUrl);
  return {
    async send(message) {
      await transport.sendMail({ from: options.from, to: message.to, subject: message.subject, text: message.text });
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

export function invitationMail(input: {
  to: string;
  url: string;
  invitedBy: string;
  place: string;
  role: string;
  expiresAt: Date;
}): MailMessage {
  return {
    to: input.to,
    subject: `${input.invitedBy} invited you to ${input.place}`,
    text: [
      `${input.invitedBy} invited you to ${input.place} as ${input.role}.`,
      '',
      'Open this link to accept:',
      input.url,
      '',
      `The link works until ${input.expiresAt.toUTCString()}. If you were not expecting this, ignore this email.`,
    ].join('\n'),
  };
}

export function resetMail(input: { to: string; url: string; expiresAt: Date }): MailMessage {
  return {
    to: input.to,
    subject: 'Set a new password',
    text: [
      'Someone asked to set a new password for this email.',
      '',
      'Open this link to choose a new one:',
      input.url,
      '',
      `The link works once, until ${input.expiresAt.toUTCString()}. If it was not you, ignore this email: your password does not change.`,
    ].join('\n'),
  };
}
