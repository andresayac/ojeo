import { randomBytes, randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { principalFor, type Principal } from './auth.js';
import { hashToken, type SecretBox } from './crypto.js';
import type { FilterValues } from './dashboards/service.js';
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
 *
 * A link may also be embedded in other sites (docs/embedding.md): it names the
 * sites whose pages may show it in a frame, and nothing else may. A signed link
 * opens only with a token the site's server signs with the link's secret, for
 * each view: it may fix filters (each customer sees their own figures), and
 * the link's address alone shows nothing.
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
/** Sites one link may be embedded in. */
export const MAX_EMBED_SITES = 10;
/** Longest a signed view's token may last, from when it is checked. */
export const EMBED_TOKEN_MAX_SECONDS = 24 * 3600;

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
  /** Origins whose pages may show it in a frame. */
  embed_sites: string[];
  /** Sealed: the secret a site signs each view's token with. */
  embed_secret: string | null;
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
    embed_sites: r.embed_sites ?? [],
    signed: r.embed_secret !== null,
  };
}

/**
 * A site that may show a link in a frame, as its origin: https (http only on
 * this computer), a host and maybe a port, no path. "https://*.example.com"
 * stands for every subdomain. Null when it is not one.
 */
export function parseSite(text: string): string | null {
  const raw = text.trim().replace(/\/+$/, '');
  const wildcard = /^https:\/\/\*\./i.test(raw);
  let u: URL;
  try {
    u = new URL(wildcard ? raw.replace('*.', 'wildcard-placeholder.') : raw);
  } catch {
    return null;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || raw.includes('?') || raw.includes('#')) return null;
  const origin = wildcard ? u.origin.replace('wildcard-placeholder.', '*.') : u.origin;
  // Only what a security policy reads as one site; a wildcard needs a domain of two parts or more under it.
  const plain = /^https?:\/\/([a-z0-9-]+\.)*[a-z0-9-]+(:\d{1,5})?$/.test(origin) || /^http:\/\/\[::1\](:\d{1,5})?$/.test(origin);
  const anySub = /^https:\/\/\*\.([a-z0-9-]+\.)+[a-z0-9-]+(:\d{1,5})?$/.test(origin);
  return (wildcard ? anySub : plain) ? origin : null;
}

/** The sites a request names, each as its origin, or a refusal that says which are not sites. */
function embedSites(sites: string[]): string[] {
  if (!sites.length || sites.length > MAX_EMBED_SITES) {
    throw new UserError(`List 1 to ${MAX_EMBED_SITES} sites that may show it.`, 'invalid', 'share.embed_sites', { p1: MAX_EMBED_SITES });
  }
  const wrong = sites.filter((s) => !parseSite(s));
  if (wrong.length) {
    throw new UserError(
      `These are not sites: ${wrong.join(', ')}. Write each as its address without a path, such as https://intranet.example.com.`,
      'invalid',
      'share.bad_site',
      { p1: wrong.join(', ') },
    );
  }
  return [...new Set(sites.map((s) => parseSite(s)!))];
}

export async function shareLinksEnabled(db: Db, organizationId: string): Promise<boolean> {
  const rows = await db.query<{ share_links: boolean }>('SELECT share_links FROM organizations WHERE id = $1', [organizationId]);
  return rows[0]?.share_links ?? false;
}

export async function createShareLink(
  db: Db,
  who: Principal,
  dashboardId: string,
  input: { expiresDays: number; password?: string | undefined; label?: string | undefined; embed?: { sites: string[]; signed: boolean } | undefined },
  box?: SecretBox,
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
  const sites = input.embed ? embedSites(input.embed.sites) : [];
  const signed = input.embed?.signed === true;
  // Each view of a signed link is let in by its token: a password would only stand in the way.
  if (signed && password !== undefined) {
    throw new UserError('A signed link has no password: the token of each view lets it in.', 'invalid', 'share.signed_password');
  }
  if (signed && !box) throw new Error('A signed link needs the server key to keep its secret.');
  const secret = signed ? randomBytes(32).toString('base64url') : null;
  const token = SHARE_TOKEN_PREFIX + randomBytes(24).toString('base64url');
  const prefix = token.slice(0, 11);
  const id = randomUUID();
  const expires = input.expiresDays ? new Date(Date.now() + input.expiresDays * 86_400_000) : null;
  await db.query(
    `INSERT INTO share_links (id, prefix, token_hash, dashboard_id, team_id, created_by, label, password_hash, expires_at, embed_sites, embed_secret)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      prefix,
      hashToken(token),
      dashboardId,
      who.teamId,
      who.userId,
      (input.label ?? '').trim().slice(0, 80),
      password ? await hashPassword(password) : null,
      expires,
      sites,
      secret ? box!.seal(secret) : null,
    ],
  );
  // The secret, like the token, is in this answer only.
  return { token, prefix, expires_at: expires ? expires.toISOString() : null, embed_sites: sites, ...(secret ? { secret } : {}) };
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

/** The sites that may show a link in a frame: none when it does not work, or is not for embedding. */
export async function embedSitesOf(db: Db, token: string): Promise<string[]> {
  try {
    return (await openShareLink(db, token)).link.embed_sites ?? [];
  } catch {
    return [];
  }
}

/** The same by a link's start, for the frame its page draws the dashboard in. */
export async function embedSitesByPrefix(db: Db, prefix: string): Promise<string[]> {
  if (!/^sl_[A-Za-z0-9_-]{8}$/.test(prefix)) return [];
  const rows = await db.query<{ embed_sites: string[] }>(
    `SELECT l.embed_sites FROM share_links l
       JOIN teams t ON t.id = l.team_id
       JOIN organizations o ON o.id = t.organization_id
      WHERE l.prefix = $1 AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()) AND o.share_links`,
    [prefix],
  );
  return [...new Set(rows.flatMap((r) => r.embed_sites))];
}

/**
 * The filters a signed view's token fixes, once its signature (HS256, with the
 * link's secret) and expiry check out: its "params" claim, filter names and
 * their values. Null for a token that is missing, wrong, expired or lasts
 * longer than a day: the view does not open.
 */
export async function embedFilters(box: SecretBox, link: ShareLinkRow, token: string | undefined): Promise<FilterValues | null> {
  if (!link.embed_secret || !token || token.length > 8_000) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(box.open(link.embed_secret)), { algorithms: ['HS256'], requiredClaims: ['exp'] });
    if (payload.exp! * 1000 - Date.now() > (EMBED_TOKEN_MAX_SECONDS + 60) * 1000) return null;
    const params = payload['params'] ?? {};
    if (typeof params !== 'object' || params === null || Array.isArray(params)) return null;
    const out: FilterValues = {};
    const text = (v: unknown) => (typeof v === 'string' && v.length <= 200 ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
    for (const [name, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        const list = value.map(text);
        if (list.length > 50 || list.some((v) => v === null)) return null;
        out[name] = list as string[];
      } else {
        const one = text(value);
        if (one === null) return null;
        out[name] = one;
      }
    }
    return out;
  } catch {
    return null;
  }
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
