import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import qrcode from 'qrcode-generator';
import { hashToken, type SecretBox } from './crypto.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';

/**
 * Two-step sign-in: after the password, a code from an authenticator app
 * (TOTP, RFC 6238: HMAC-SHA1, 30-second steps, six digits), or one of ten
 * recovery codes, each good once. A person sets it up by scanning a QR code
 * and typing the code it shows; an organization may require it of its
 * members, who then set it up the next time they sign in with a password.
 * Signing in with the organization's provider (single sign-on) asks for no
 * code here: the provider asks for its own.
 *
 * The secret is sealed with the server's key; recovery codes are kept as
 * hashes. A code works once: the last time step used is kept, so a code seen
 * over someone's shoulder cannot be typed again in the same minute.
 */

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Steps before and after now that are accepted, for a phone's clock a little off. */
const DRIFT = 1;
export const RECOVERY_CODES = 10;
/** How long a sign-in halfway (the password was right) waits for its code. */
export const TICKET_MINUTES = 5;
/** Codes tried on one sign-in halfway before it is refused. */
export const MAX_ATTEMPTS = 5;
export const ISSUER = 'Dashboards';

// ---- base32 (RFC 4648), as authenticator apps read secrets -------------------

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function fromBase32(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ---- codes ------------------------------------------------------------------

/** The code of a time step. */
export function codeAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const n = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(n).padStart(DIGITS, '0');
}

export const stepOf = (ms: number) => Math.floor(ms / 1000 / STEP_SECONDS);

/** The step a typed code belongs to, near now and after the last one used; null when it is none of them. */
export function matchCode(secret: Buffer, typed: string, now = Date.now(), lastStep: number | null = null): number | null {
  const code = typed.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) return null;
  const current = stepOf(now);
  for (let step = current - DRIFT; step <= current + DRIFT; step++) {
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** What an authenticator app scans: the account and the secret. */
export function otpauthUri(secret: string, account: string, issuer = ISSUER): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

/** A QR code as an SVG image: dark squares on white, with the quiet zone around them. */
export function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 4;
  let path = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
  const size = n + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** Ten recovery codes like "k7qm-2x9f": 40 random bits each, easy to read and to type. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const s = base32(randomBytes(5)).toLowerCase();
    return `${s.slice(0, 4)}-${s.slice(4, 8)}`;
  });
}

const recoveryKey = (code: string) => hashToken(code.trim().toLowerCase().replace(/\s+/g, ''));

async function saveRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await db.query('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
  for (const code of codes) await db.query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, recoveryKey(code)]);
  return codes;
}

// ---- a person's two-step sign-in ---------------------------------------------

interface Row {
  totp_secret: string | null;
  totp_enabled_at: Date | string | null;
  totp_last_step: string | number | null;
}

async function rowOf(db: Db, userId: string): Promise<Row> {
  const [r] = await db.query<Row>('SELECT totp_secret, totp_enabled_at, totp_last_step FROM users WHERE id = $1', [userId]);
  if (!r) throw new UserError('There is no such person.', 'not_found', 'person.not_found');
  return r;
}

/** Whether an organization the person belongs to (by a team, or as its admin) requires two-step sign-in. */
export async function twoFactorRequired(db: Db, userId: string): Promise<boolean> {
  const [r] = await db.query<{ required: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM organizations o
        WHERE o.require_two_factor
          AND (o.id IN (SELECT t.organization_id FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = $1)
               OR o.id IN (SELECT a.organization_id FROM organization_admins a WHERE a.user_id = $1))
     ) AS required`,
    [userId],
  );
  return r?.required ?? false;
}

export async function twoFactorStatus(db: Db, userId: string) {
  const r = await rowOf(db, userId);
  const [left] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId]);
  return {
    enabled: r.totp_enabled_at !== null,
    enabled_at: r.totp_enabled_at ? new Date(r.totp_enabled_at).toISOString() : null,
    required: await twoFactorRequired(db, userId),
    recovery_left: r.totp_enabled_at ? left!.n : 0,
  };
}

/** A new secret to scan, with its QR code: what setting it up shows. */
function newSecret(account: string) {
  const secret = base32(randomBytes(20));
  const uri = otpauthUri(secret, account);
  return { secret, uri, qr_svg: qrSvg(uri) };
}

/** Starts setting it up, for someone signed in: a secret kept until a code from it confirms it. */
export async function startSetup(db: Db, box: SecretBox, userId: string, account: string) {
  const r = await rowOf(db, userId);
  if (r.totp_enabled_at) throw new UserError('Two-step sign-in is already on.', 'invalid', 'two_factor.on');
  const setup = newSecret(account);
  await db.query('UPDATE users SET totp_secret = $2 WHERE id = $1', [userId, box.seal(setup.secret)]);
  return setup;
}

/** Turns it on with a code from the secret being set up; the recovery codes are shown this once. */
export async function confirmSetup(db: Db, box: SecretBox, userId: string, code: string): Promise<{ recovery_codes: string[] }> {
  const r = await rowOf(db, userId);
  if (r.totp_enabled_at) throw new UserError('Two-step sign-in is already on.', 'invalid', 'two_factor.on');
  if (!r.totp_secret) throw new UserError('Start setting it up first.', 'invalid', 'two_factor.not_started');
  return enable(db, userId, fromBase32(box.open(r.totp_secret)), r.totp_secret, code);
}

async function enable(db: Db, userId: string, secret: Buffer, sealed: string, code: string) {
  const step = matchCode(secret, code);
  if (step === null) throw new UserError('That code does not match. Type the one the app shows now.', 'invalid', 'two_factor.wrong_code');
  await db.query('UPDATE users SET totp_secret = $2, totp_enabled_at = now(), totp_last_step = $3 WHERE id = $1', [userId, sealed, step]);
  return { recovery_codes: await saveRecoveryCodes(db, userId) };
}

/**
 * Checks a code of someone with two-step sign-in on: one from the app (each
 * step once) or an unused recovery code (then used up). False when it is
 * neither.
 */
export async function checkCode(db: Db, box: SecretBox, userId: string, typed: string): Promise<boolean> {
  const r = await rowOf(db, userId);
  if (!r.totp_enabled_at || !r.totp_secret || typed.length > 40) return false;
  const last = r.totp_last_step === null ? null : Number(r.totp_last_step);
  const step = matchCode(fromBase32(box.open(r.totp_secret)), typed, Date.now(), last);
  if (step !== null) {
    // Only forward: two sign-ins with codes at once cannot both use the same step.
    const moved = await db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [userId, step]);
    return moved.length > 0;
  }
  const used = await db.query('UPDATE user_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING user_id', [userId, recoveryKey(typed)]);
  return used.length > 0;
}

/** New recovery codes, the old ones no longer good, after a code shows it is the person. */
export async function newRecovery(db: Db, box: SecretBox, userId: string, code: string): Promise<{ recovery_codes: string[] }> {
  if (!(await checkCode(db, box, userId, code))) throw new UserError('That code does not match.', 'invalid', 'two_factor.wrong_code');
  return { recovery_codes: await saveRecoveryCodes(db, userId) };
}

/** Turns it off, after a code shows it is the person; not where an organization of theirs requires it. */
export async function turnOff(db: Db, box: SecretBox, userId: string, code: string) {
  if (await twoFactorRequired(db, userId)) {
    throw new UserError('Your organization requires two-step sign-in, so it stays on.', 'forbidden', 'two_factor.required');
  }
  if (!(await checkCode(db, box, userId, code))) throw new UserError('That code does not match.', 'invalid', 'two_factor.wrong_code');
  await clearTwoFactor(db, userId);
}

/** Takes it off a person (who lost their phone and their recovery codes): an admin's doing, or the person's own. */
export async function clearTwoFactor(db: Db, userId: string) {
  await db.query('UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1', [userId]);
  await db.query('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
}

// ---- a sign-in halfway ----------------------------------------------------------

/**
 * What a right password leads to for this person: nothing more, a code, or
 * setting it up first (their organization requires it and they have none).
 */
export async function secondStep(db: Db, userId: string): Promise<'none' | 'code' | 'enroll'> {
  const r = await rowOf(db, userId);
  if (r.totp_enabled_at) return 'code';
  return (await twoFactorRequired(db, userId)) ? 'enroll' : 'none';
}

/** A ticket for the rest of a sign-in whose password was right: given to the browser, kept here by its hash. */
export async function issueTicket(db: Db, userId: string, purpose: 'code' | 'enroll'): Promise<string> {
  const ticket = randomBytes(24).toString('base64url');
  await db.query("DELETE FROM sign_in_tickets WHERE created_at < now() - interval '1 hour'");
  await db.query('INSERT INTO sign_in_tickets (ticket_hash, user_id, purpose) VALUES ($1, $2, $3)', [hashToken(ticket), userId, purpose]);
  return ticket;
}

interface Ticket {
  ticket_hash: string;
  user_id: string;
  email: string;
  purpose: 'code' | 'enroll';
  pending_secret: string | null;
  attempts: number;
}

const expired = () => new UserError('This sign-in took too long or had too many wrong codes. Sign in again.', 'invalid', 'two_factor.ticket');

/** A ticket still good, counting this attempt; refused past its minutes or its attempts. */
async function takeTicket(db: Db, ticket: string, purpose: 'code' | 'enroll'): Promise<Ticket> {
  if (!/^[\w-]{20,64}$/.test(ticket)) throw expired();
  const [t] = await db.query<Ticket>(
    `UPDATE sign_in_tickets s SET attempts = s.attempts + 1
       FROM users u
      WHERE s.ticket_hash = $1 AND s.purpose = $2 AND u.id = s.user_id
        AND s.created_at > now() - $3::double precision * interval '1 minute' AND s.attempts < $4
     RETURNING s.ticket_hash, s.user_id, u.email, s.purpose, s.pending_secret, s.attempts`,
    [hashToken(ticket), purpose, TICKET_MINUTES, MAX_ATTEMPTS],
  );
  if (!t) throw expired();
  return t;
}

const used = (db: Db, t: Ticket) => db.query('DELETE FROM sign_in_tickets WHERE ticket_hash = $1', [t.ticket_hash]);

/** The second step of a sign-in: the code (or a recovery code). The person it signs in, or a refusal. */
export async function finishWithCode(db: Db, box: SecretBox, ticket: string, code: string): Promise<{ userId: string; email: string }> {
  const t = await takeTicket(db, ticket, 'code');
  if (!(await checkCode(db, box, t.user_id, code))) {
    throw new UserError('That code does not match. Type the one your app shows now, or a recovery code.', 'invalid', 'two_factor.wrong_code');
  }
  await used(db, t);
  return { userId: t.user_id, email: t.email };
}

/** For someone who must set it up to sign in: a secret to scan, kept with the ticket until a code confirms it. */
export async function enrollTicket(db: Db, box: SecretBox, ticket: string) {
  const t = await takeTicket(db, ticket, 'enroll');
  const setup = newSecret(t.email);
  await db.query('UPDATE sign_in_tickets SET pending_secret = $2 WHERE ticket_hash = $1', [t.ticket_hash, box.seal(setup.secret)]);
  return setup;
}

/** Turns it on with the first code, which also finishes the sign-in; the recovery codes are shown this once. */
export async function finishEnrollment(db: Db, box: SecretBox, ticket: string, code: string): Promise<{ userId: string; recovery_codes: string[] }> {
  const t = await takeTicket(db, ticket, 'enroll');
  if (!t.pending_secret) throw new UserError('Scan the code first.', 'invalid', 'two_factor.not_started');
  const done = await enable(db, t.user_id, fromBase32(box.open(t.pending_secret)), t.pending_secret, code);
  await used(db, t);
  return { userId: t.user_id, ...done };
}
