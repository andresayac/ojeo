import { randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Db } from './db.js';
import { hashToken } from './crypto.js';
import type { Principal } from './auth.js';
import type { Role } from './admin.js';

/** Web sign-in: password hashes, session cookies and the active team. */

const SCRYPT = { N: 16_384, r: 8, p: 1, keyLength: 64 };
export const SESSION_DAYS = 14;
export const SESSION_COOKIE = 'pt_session';

function scryptAsync(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keyLength, options, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.keyLength, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, salt, key] = stored.split('$');
  if (algo !== 'scrypt' || !n || !r || !p || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Simple in-memory brake on password guessing, per email. */
const failures = new Map<string, { count: number; until: number }>();
const MAX_FAILURES = 8;
const LOCK_MS = 15 * 60_000;

export function isLocked(email: string): boolean {
  const f = failures.get(email);
  return Boolean(f && f.count >= MAX_FAILURES && f.until > Date.now());
}

function recordFailure(email: string) {
  const f = failures.get(email);
  const now = Date.now();
  if (!f || f.until < now) failures.set(email, { count: 1, until: now + LOCK_MS });
  else f.count += 1;
}

export interface TeamMembership {
  id: string;
  ref: string;
  name: string;
  organization: string;
  role: Role;
}

export async function teamsOf(db: Db, userId: string): Promise<TeamMembership[]> {
  const rows = await db.query<{ id: string; slug: string; name: string; org_slug: string; org_name: string; role: Role }>(
    `SELECT t.id, t.slug, t.name, o.slug AS org_slug, o.name AS org_name, m.role
       FROM team_members m JOIN teams t ON t.id = m.team_id JOIN organizations o ON o.id = t.organization_id
      WHERE m.user_id = $1 ORDER BY o.name, t.name`,
    [userId],
  );
  return rows.map((r) => ({ id: r.id, ref: `${r.org_slug}/${r.slug}`, name: r.name, organization: r.org_name, role: r.role }));
}

/** Checks the password and opens a session in the person's first team. */
export async function signIn(db: Db, emailInput: string, password: string): Promise<{ token: string; expires: Date } | null> {
  const email = emailInput.trim().toLowerCase();
  if (isLocked(email)) return null;
  const rows = await db.query<{ id: string; password_hash: string | null }>(
    'SELECT id, password_hash FROM users WHERE email = $1',
    [email],
  );
  const user = rows[0];
  // Hash anyway when the person does not exist, so timing does not reveal it.
  const ok = user?.password_hash ? await verifyPassword(password, user.password_hash) : (await hashPassword(password), false);
  if (!user || !ok) {
    recordFailure(email);
    return null;
  }
  failures.delete(email);
  return openSession(db, user.id);
}

/** Opens a session for someone already identified, in their last team (or their first one). */
export async function openSession(db: Db, userId: string): Promise<{ token: string; expires: Date }> {
  const last = await db.query<{ last_team_id: string | null }>('SELECT last_team_id FROM users WHERE id = $1', [userId]);
  const teams = await teamsOf(db, userId);
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await db.query(
    'INSERT INTO sessions (id, user_id, token_hash, active_team_id, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), userId, hashToken(token), (teams.find((t) => t.id === last[0]?.last_team_id) ?? teams[0])?.id ?? null, expires],
  );
  return { token, expires };
}

export async function signOut(db: Db, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

export interface Session {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  teams: TeamMembership[];
  /** The active team, as a principal; null when the person belongs to no team. */
  principal: Principal | null;
}

export async function readSession(db: Db, token: string): Promise<Session | null> {
  const rows = await db.query<{ id: string; user_id: string; email: string; name: string; active_team_id: string | null }>(
    `SELECT s.id, s.user_id, u.email, u.name, s.active_team_id
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const s = rows[0];
  if (!s) return null;
  const teams = await teamsOf(db, s.user_id);
  // The active team may have been left since; fall back to the first one.
  const active = teams.find((t) => t.id === s.active_team_id) ?? teams[0];
  let principal: Principal | null = null;
  if (active) {
    const [organizationSlug, teamSlug] = active.ref.split('/') as [string, string];
    const org = await db.query<{ organization_id: string }>('SELECT organization_id FROM teams WHERE id = $1', [active.id]);
    principal = {
      userId: s.user_id,
      email: s.email,
      userName: s.name,
      teamId: active.id,
      teamSlug,
      teamName: active.name,
      organizationId: org[0]!.organization_id,
      organizationSlug,
      role: active.role,
    };
  }
  return { sessionId: s.id, userId: s.user_id, email: s.email, name: s.name, teams, principal };
}

export async function switchTeam(db: Db, session: Session, ref: string): Promise<boolean> {
  const team = session.teams.find((t) => t.ref === ref);
  if (!team) return false;
  await db.query('UPDATE sessions SET active_team_id = $2 WHERE id = $1', [session.sessionId, team.id]);
  await db.query('UPDATE users SET last_team_id = $2 WHERE id = $1', [session.userId, team.id]);
  return true;
}
