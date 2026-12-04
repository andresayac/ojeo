import { randomBytes, randomUUID } from 'node:crypto';
import { principalFor, type Principal } from './auth.js';
import { hashToken } from './crypto.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { hashPassword, verifyPassword } from './sessions.js';
import { addressKey, Limiter, MAX_PASSWORD_LENGTH } from './limiter.js';

/**
 * Share links: a published dashboard opens, read-only and with its filters,
 * for someone outside the team or outside the platform. A link runs the
 * dashboard's queries with the permissions of the person who created it, so it
 * stops working when that person leaves the team, when the dashboard is
 * archived, deleted or no longer published, when the link expires or is
 * revoked, and when its organization turns share links off.
 */

export const SHARE_TOKEN_PREFIX = 'sl_';
/** Days a new link lasts; 0: until it is revoked. */
export const SHARE_EXPIRY_DAYS = [7, 30, 90, 0] as const;
export const SHARE_PASSWORD_MIN = 8;
/** Password attempts allowed per link and address in a window before it refuses more for a while. */
const MAX_FAILURES = 10;
/** The same, per link from every address together. */
const MAX_FAILURES_PER_LINK = 200;
const FAILURE_WINDOW_MS = 15 * 60_000;
/** How long an unlocked link stays unlocked in one browser. */
const UNLOCK_MS = 12 * 60 * 60_000;

export interface ShareLinkRow {
  id: string;
  prefix: string;
  dashboard_id: string;
  team_id: string;
  created_by: string;
  label: string;
  password_hash: string | null;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  created_at: Date | string;
  last_used_at: Date | string | null;
  uses: number;
}

const iso = (v: Date | string | null) => (v ? new Date(v).toISOString() : null);

/** A link as its dashboard's editors see it. The token itself is shown once, when it is created. */
export function linkView(r: ShareLinkRow & { created_by_name?: string | null }) {
  const expired = r.expires_at !== null && new Date(r.expires_at).getTime() <= Date.now();
  return {
    prefix: r.prefix,
    label: r.label,
    created_by: r.created_by_name ?? null,
    created_at: iso(r.created_at)!,
    expires_at: iso(r.expires_at),
    password: r.password_hash !== null,
    last_used_at: iso(r.last_used_at),
    uses: r.uses,
    status: r.revoked_at !== null ? ('revoked' as const) : expired ? ('expired' as const) : ('active' as const),
  };
}

export async function shareLinksEnabled(db: Db, organizationId: string): Promise<boolean> {
  const rows = await db.query<{ share_links: boolean }>('SELECT share_links FROM organizations WHERE id = $1', [organizationId]);
  return rows[0]?.share_links ?? false;
}

export async function createShareLink(
  db: Db,
  who: Principal,
  dashboardId: string,
  input: { expiresDays: number; password?: string | undefined; label?: string | undefined },
) {
  if (!(await shareLinksEnabled(db, who.organizationId))) {
    throw new UserError('Share links are turned off in this organization.', 'forbidden', 'share.disabled');
  }
  if (!(SHARE_EXPIRY_DAYS as readonly number[]).includes(input.expiresDays)) {
    throw new UserError(`A link lasts ${SHARE_EXPIRY_DAYS.filter(Boolean).join(', ')} days, or until it is revoked (0).`, 'invalid', 'share.expiry');
  }
  const password = input.password?.trim() ? input.password : undefined;
  if (password !== undefined && password.length < SHARE_PASSWORD_MIN) {
    throw new UserError(`A link password needs at least ${SHARE_PASSWORD_MIN} characters.`, 'invalid', 'share.password_short', { min: SHARE_PASSWORD_MIN });
  }
  const token = SHARE_TOKEN_PREFIX + randomBytes(24).toString('base64url');
  const prefix = token.slice(0, 11);
  const id = randomUUID();
  const expires = input.expiresDays ? new Date(Date.now() + input.expiresDays * 86_400_000) : null;
  await db.query(
    `INSERT INTO share_links (id, prefix, token_hash, dashboard_id, team_id, created_by, label, password_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, prefix, hashToken(token), dashboardId, who.teamId, who.userId, (input.label ?? '').trim().slice(0, 80), password ? await hashPassword(password) : null, expires],
  );
  return { token, prefix, expires_at: expires ? expires.toISOString() : null };
}

export async function listShareLinks(db: Db, dashboardId: string) {
  const rows = await db.query<ShareLinkRow & { created_by_name: string | null }>(
    `SELECT l.*, u.name AS created_by_name FROM share_links l LEFT JOIN users u ON u.id = l.created_by
      WHERE l.dashboard_id = $1 ORDER BY l.created_at DESC`,
    [dashboardId],
  );
  return rows.map(linkView);
}

export async function revokeShareLink(db: Db, dashboardId: string, prefix: string) {
  const rows = await db.query('UPDATE share_links SET revoked_at = now() WHERE dashboard_id = $1 AND prefix = $2 AND revoked_at IS NULL RETURNING id', [dashboardId, prefix]);
  if (!rows.length) throw new UserError('There is no active link with that start for this dashboard.', 'not_found', 'share.not_found');
}

/** A link someone opened: the dashboard it shows, and who its queries run as. */
export interface OpenedLink {
  link: ShareLinkRow;
  slug: string;
  who: Principal;
}

const gone = () => new UserError('This link does not work: it expired, was revoked, or what it shared is no longer published.', 'not_found', 'share.gone');

/** Resolves a token to a link that still works, or explains nothing beyond "it does not work". */
export async function openShareLink(db: Db, token: string): Promise<OpenedLink> {
  if (!token.startsWith(SHARE_TOKEN_PREFIX) || token.length > 100) throw gone();
  const rows = await db.query<ShareLinkRow & { slug: string; published_version: number | null; archived_at: Date | null; organization_id: string; share_links: boolean }>(
    `SELECT l.*, d.slug, d.published_version, d.archived_at, t.organization_id, o.share_links
       FROM share_links l
       JOIN dashboards d ON d.id = l.dashboard_id
       JOIN teams t ON t.id = l.team_id
       JOIN organizations o ON o.id = t.organization_id
      WHERE l.token_hash = $1`,
    [hashToken(token)],
  );
  const r = rows[0];
  if (!r || r.revoked_at !== null || !r.share_links || r.published_version === null || r.archived_at !== null) throw gone();
  if (r.expires_at !== null && new Date(r.expires_at).getTime() <= Date.now()) throw gone();
  const who = await principalFor(db, r.created_by, r.team_id);
  if (!who) throw gone();
  return { link: r, slug: r.slug, who };
}

/** Counts a visit: the link list shows how often and when it was last opened. */
export async function countShareUse(db: Db, linkId: string) {
  await db.query('UPDATE share_links SET uses = uses + 1, last_used_at = now() WHERE id = $1', [linkId]);
}

// ---- passwords --------------------------------------------------------------

/**
 * Password attempts on a link: ten per link and visitor's address, so someone
 * holding the link cannot lock it for everyone else, and a backstop per link
 * from every address together. Each attempt counts when it starts, before the
 * password is checked, so guesses sent all at once get no more tries than
 * guesses sent one by one. A right password gives its attempt back to the
 * backstop. Without an address (tests) every attempt counts as one visitor's.
 */
export const UNLOCK_BRAKES = {
  visitor: new Limiter('share', MAX_FAILURES, FAILURE_WINDOW_MS),
  link: new Limiter('share-link', MAX_FAILURES_PER_LINK, FAILURE_WINDOW_MS),
} as const;

/**
 * Checks a link's password and returns a key that keeps it open in this
 * browser for a while, on every server process. Only the key's hash is stored.
 */
export async function unlockShareLink(db: Db, link: ShareLinkRow, password: string, address?: string): Promise<string> {
  if (!link.password_hash) return '';
  const visitor = `${link.id}\n${(address && addressKey(address)) ?? ''}`;
  if (
    password.length > MAX_PASSWORD_LENGTH ||
    !(await UNLOCK_BRAKES.visitor.take(db, visitor)) ||
    !(await UNLOCK_BRAKES.link.take(db, link.id))
  ) {
    throw new UserError('Too many wrong passwords. Try again in a few minutes.', 'invalid', 'share.locked');
  }
  if (!(await verifyPassword(password, link.password_hash))) {
    throw new UserError('That is not the password of this link.', 'invalid', 'share.wrong_password');
  }
  await UNLOCK_BRAKES.visitor.clear(db, visitor);
  await UNLOCK_BRAKES.link.giveBack(db, link.id);
  const key = randomBytes(24).toString('base64url');
  await db.query(
    `INSERT INTO share_unlocks (key_hash, link_id, expires_at) VALUES ($1, $2, now() + $3::double precision * interval '1 millisecond')`,
    [hashToken(key), link.id, UNLOCK_MS],
  );
  return key;
}

/** True when the link needs no password, or the key came from unlocking it and has not expired. */
export async function isUnlocked(db: Db, link: ShareLinkRow, key: string | undefined): Promise<boolean> {
  if (!link.password_hash) return true;
  if (!key || key.length > 100) return false;
  const rows = await db.query('SELECT 1 FROM share_unlocks WHERE key_hash = $1 AND link_id = $2 AND expires_at > now()', [hashToken(key), link.id]);
  return rows.length > 0;
}
