import { randomBytes, randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { hashToken } from './crypto.js';
import { UserError } from './errors.js';
import { checkPassword, createUser, isEmail, keepOneLead, ROLES, storePasswordHash, type Role } from './admin.js';
import { hashPassword } from './sessions.js';
import { addressKey, Limiter, MAX_EMAIL_LENGTH } from './limiter.js';

/**
 * Who administers what, invitations and password recovery.
 *
 * Installation admin: every organization. Organization admin: the teams of
 * their organization. Team lead: their team. People join by invitation.
 */

export const INVITATION_DAYS = 7;
export const RESET_MINUTES = 60;

function newSecret() {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

function normalizeEmail(email: string): string {
  const e = email.trim().toLowerCase();
  if (!isEmail(e)) throw new UserError(`Invalid email: ${email.slice(0, 80)}`, 'invalid', 'email.invalid', { p1: email.slice(0, 80) });
  return e;
}

// ---------------------------------------------------------------- scope

export interface AdminScope {
  installation: boolean;
  organizations: { id: string; slug: string; name: string }[];
  teams: { id: string; ref: string; name: string; organization: string }[];
}

/** What a person can administer. Empty lists mean nothing. */
export async function adminScope(db: Db, userId: string): Promise<AdminScope> {
  const me = await db.query<{ is_admin: boolean }>('SELECT is_admin FROM users WHERE id = $1', [userId]);
  const installation = Boolean(me[0]?.is_admin);
  const organizations = await db.query<{ id: string; slug: string; name: string }>(
    installation
      ? 'SELECT id, slug, name FROM organizations ORDER BY name'
      : `SELECT o.id, o.slug, o.name FROM organizations o
           JOIN organization_admins a ON a.organization_id = o.id AND a.user_id = $1 ORDER BY o.name`,
    installation ? [] : [userId],
  );
  const teams = await db.query<{ id: string; slug: string; name: string; org_slug: string; org_name: string }>(
    `SELECT t.id, t.slug, t.name, o.slug AS org_slug, o.name AS org_name
       FROM teams t JOIN organizations o ON o.id = t.organization_id
      WHERE $2::boolean
         OR EXISTS (SELECT 1 FROM organization_admins a WHERE a.organization_id = o.id AND a.user_id = $1)
         OR EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = t.id AND m.user_id = $1 AND m.role = 'lead')
      ORDER BY o.name, t.name`,
    [userId, installation],
  );
  return {
    installation,
    organizations,
    teams: teams.map((t) => ({ id: t.id, ref: `${t.org_slug}/${t.slug}`, name: t.name, organization: t.org_name })),
  };
}

export async function isInstallationAdmin(db: Db, userId: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM users WHERE id = $1 AND is_admin', [userId])).length > 0;
}

export async function canManageOrganization(db: Db, userId: string, organizationId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM users u WHERE u.id = $1 AND (u.is_admin
        OR EXISTS (SELECT 1 FROM organization_admins a WHERE a.organization_id = $2 AND a.user_id = u.id))`,
    [userId, organizationId],
  );
  return rows.length > 0;
}

export async function canManageTeam(db: Db, userId: string, teamId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM users u, teams t WHERE u.id = $1 AND t.id = $2 AND (u.is_admin
        OR EXISTS (SELECT 1 FROM organization_admins a WHERE a.organization_id = t.organization_id AND a.user_id = u.id)
        OR EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = t.id AND m.user_id = u.id AND m.role = 'lead'))`,
    [userId, teamId],
  );
  return rows.length > 0;
}

export async function setInstallationAdmin(db: Db, input: { email: string; admin: boolean }) {
  const email = normalizeEmail(input.email);
  await db.transaction(async (tx) => {
    if (!input.admin) {
      // An installation keeps at least one admin; rows are locked so two revokes take turns.
      const admins = await tx.query<{ email: string }>('SELECT email FROM users WHERE is_admin FOR UPDATE');
      if (admins.length === 1 && admins[0]!.email === email) {
        throw new UserError('The installation needs at least one admin. Make someone else admin first.', 'invalid', 'admin.last');
      }
    }
    const rows = await tx.query('UPDATE users SET is_admin = $2 WHERE email = $1 RETURNING id', [email, input.admin]);
    if (!rows.length) throw new UserError(`Nobody has the email ${input.email}.`, 'invalid', 'person.not_found', { p1: input.email });
  });
}

/** Emails of installation admins and of each organization's admins, for the command line. */
export async function listPeopleAdmins(db: Db) {
  const installation = (await db.query<{ email: string }>('SELECT email FROM users WHERE is_admin ORDER BY email')).map((r) => r.email);
  const rows = await db.query<{ slug: string; email: string }>(
    `SELECT o.slug, u.email FROM organization_admins a
       JOIN organizations o ON o.id = a.organization_id JOIN users u ON u.id = a.user_id ORDER BY o.slug, u.email`,
  );
  const organizations: Record<string, string[]> = {};
  for (const r of rows) (organizations[r.slug] ??= []).push(r.email);
  return { installation, organizations };
}

// --------------------------------------------------------- organization admins

async function organizationBySlug(db: Db, slug: string) {
  const rows = await db.query<{ id: string; slug: string; name: string }>('SELECT id, slug, name FROM organizations WHERE slug = $1', [slug]);
  if (!rows[0]) throw new UserError(`Organization "${slug}" does not exist.`, 'not_found', 'org.not_found', { p1: slug });
  return rows[0];
}

export async function findOrganization(db: Db, slug: string) {
  return organizationBySlug(db, slug);
}

export async function addOrganizationAdmin(db: Db, input: { organization: string; email: string }) {
  const org = await organizationBySlug(db, input.organization);
  const user = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [normalizeEmail(input.email)]);
  if (!user[0]) throw new UserError(`Nobody has the email ${input.email}.`, 'invalid', 'person.not_found', { p1: input.email });
  await db.query('INSERT INTO organization_admins (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [org.id, user[0].id]);
}

export async function removeOrganizationAdmin(db: Db, input: { organization: string; email: string }) {
  const org = await organizationBySlug(db, input.organization);
  const email = normalizeEmail(input.email);
  await db.transaction(async (tx) => {
    // The organization's row is locked so two admins removing each other take turns.
    await tx.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [org.id]);
    const admins = await tx.query<{ email: string }>(
      'SELECT u.email FROM organization_admins a JOIN users u ON u.id = a.user_id WHERE a.organization_id = $1',
      [org.id],
    );
    if (!admins.some((a) => a.email === email)) throw new UserError(`${email} is not an admin of "${org.slug}".`, 'not_found', 'org.admin_not_found', { p1: email, p2: org.slug });
    if (admins.length === 1) throw new UserError('An organization needs at least one admin. Add another one first.', 'invalid', 'org.last_admin');
    await tx.query('DELETE FROM organization_admins WHERE organization_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)', [org.id, email]);
  });
}

// ---------------------------------------------------------------- invitations

export type InvitationTarget =
  | { kind: 'team'; teamId: string; role: Role }
  | { kind: 'organization'; organizationId: string };

export interface InvitationView {
  id: string;
  email: string;
  kind: 'team' | 'organization';
  role: Role | null;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

/** Creates an invitation and returns its secret token once. A newer invitation replaces a pending one. */
export async function createInvitation(db: Db, input: { email: string; invitedBy: string; target: InvitationTarget }) {
  const email = normalizeEmail(input.email);
  const target = input.target;
  let organizationId: string;
  let teamId: string | null = null;
  let role: Role | null = null;
  if (target.kind === 'team') {
    if (!ROLES.includes(target.role)) throw new UserError(`The role must be one of: ${ROLES.join(', ')}.`, 'invalid', 'role.invalid', { p1: ROLES.join(', ') });
    const team = await db.query<{ organization_id: string }>('SELECT organization_id FROM teams WHERE id = $1', [target.teamId]);
    if (!team[0]) throw new UserError('That team does not exist.', 'not_found', 'team.gone');
    organizationId = team[0].organization_id;
    teamId = target.teamId;
    role = target.role;
  } else {
    organizationId = target.organizationId;
  }
  await db.query(
    `UPDATE invitations SET revoked_at = now()
      WHERE email = $1 AND kind = $2 AND organization_id = $3 AND team_id IS NOT DISTINCT FROM $4
        AND accepted_at IS NULL AND revoked_at IS NULL`,
    [email, target.kind, organizationId, teamId],
  );
  const { token, hash } = newSecret();
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 86_400_000);
  await db.query(
    `INSERT INTO invitations (id, token_hash, email, kind, organization_id, team_id, role, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, hash, email, target.kind, organizationId, teamId, role, input.invitedBy, expiresAt],
  );
  return { id, token, email, expiresAt };
}

/** Pending invitations (not accepted or withdrawn), expired ones included so they can be sent again. */
export async function listInvitations(db: Db, where: { teamId: string } | { organizationId: string }): Promise<InvitationView[]> {
  const byTeam = 'teamId' in where;
  const rows = await db.query<{
    id: string;
    email: string;
    kind: 'team' | 'organization';
    role: Role | null;
    invited_by: string | null;
    created_at: Date;
    expires_at: Date;
  }>(
    `SELECT i.id, i.email, i.kind, i.role, u.name AS invited_by, i.created_at, i.expires_at
       FROM invitations i LEFT JOIN users u ON u.id = i.invited_by
      WHERE ${byTeam ? "i.team_id = $1 AND i.kind = 'team'" : "i.organization_id = $1 AND i.kind = 'organization'"}
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL
      ORDER BY i.created_at DESC`,
    [byTeam ? where.teamId : where.organizationId],
  );
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    kind: r.kind,
    role: r.role,
    invitedBy: r.invited_by,
    createdAt: new Date(r.created_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
    expired: new Date(r.expires_at).getTime() <= Date.now(),
  }));
}

async function pendingInvitation(db: Db, id: string, where: { teamId: string } | { organizationId: string }) {
  const byTeam = 'teamId' in where;
  const rows = await db.query<{ id: string; email: string; kind: 'team' | 'organization'; role: Role | null; team_id: string | null; organization_id: string }>(
    `SELECT id, email, kind, role, team_id, organization_id FROM invitations
      WHERE id = $1 AND ${byTeam ? "team_id = $2 AND kind = 'team'" : "organization_id = $2 AND kind = 'organization'"}
        AND accepted_at IS NULL AND revoked_at IS NULL`,
    [id, byTeam ? where.teamId : where.organizationId],
  );
  if (!rows[0]) throw new UserError('That invitation does not exist or was already used.', 'not_found', 'invite.gone');
  return rows[0];
}

export async function revokeInvitation(db: Db, id: string, where: { teamId: string } | { organizationId: string }) {
  const inv = await pendingInvitation(db, id, where);
  await db.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [inv.id]);
}

/** Replaces an invitation with a new one (new link, new expiry). */
export async function renewInvitation(db: Db, id: string, where: { teamId: string } | { organizationId: string }, invitedBy: string) {
  const inv = await pendingInvitation(db, id, where);
  const target: InvitationTarget =
    inv.kind === 'team' ? { kind: 'team', teamId: inv.team_id!, role: inv.role! } : { kind: 'organization', organizationId: inv.organization_id };
  return createInvitation(db, { email: inv.email, invitedBy, target });
}

export interface InvitationDetails {
  email: string;
  kind: 'team' | 'organization';
  role: Role | null;
  team: string | null;
  organization: string;
  invitedBy: string | null;
  expiresAt: string;
  status: 'open' | 'expired' | 'used';
  accountExists: boolean;
}

async function invitationByToken(db: Db, token: string) {
  const rows = await db.query<{
    id: string;
    email: string;
    kind: 'team' | 'organization';
    role: Role | null;
    team_id: string | null;
    team_name: string | null;
    organization_id: string;
    org_name: string;
    invited_by: string | null;
    expires_at: Date;
    accepted_at: Date | null;
    revoked_at: Date | null;
  }>(
    `SELECT i.id, i.email, i.kind, i.role, i.team_id, t.name AS team_name, i.organization_id, o.name AS org_name,
            u.name AS invited_by, i.expires_at, i.accepted_at, i.revoked_at
       FROM invitations i
       JOIN organizations o ON o.id = i.organization_id
       LEFT JOIN teams t ON t.id = i.team_id
       LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.token_hash = $1`,
    [hashToken(token)],
  );
  return rows[0];
}

/** What the invitation page shows. Withdrawn invitations look like unknown ones. */
export async function readInvitation(db: Db, token: string): Promise<InvitationDetails | null> {
  if (!token || token.length > 100) return null;
  const inv = await invitationByToken(db, token);
  if (!inv || inv.revoked_at) return null;
  const account = await db.query('SELECT 1 FROM users WHERE email = $1', [inv.email]);
  return {
    email: inv.email,
    kind: inv.kind,
    role: inv.role,
    team: inv.team_name,
    organization: inv.org_name,
    invitedBy: inv.invited_by,
    expiresAt: new Date(inv.expires_at).toISOString(),
    status: inv.accepted_at ? 'used' : new Date(inv.expires_at).getTime() <= Date.now() ? 'expired' : 'open',
    accountExists: account.length > 0,
  };
}

/**
 * Accepts an invitation, either for a signed-in person whose email matches it,
 * or by creating the account with a name and password.
 */
export async function acceptInvitation(
  db: Db,
  token: string,
  as: { userId: string; email: string } | { name: string; password: string },
): Promise<{ userId: string; teamId: string | null }> {
  const inv = token && token.length <= 100 ? await invitationByToken(db, token) : undefined;
  if (!inv || inv.revoked_at) throw new UserError('This invitation does not exist or was withdrawn.', 'not_found', 'invite.not_found');
  if (inv.accepted_at) throw new UserError('This invitation was already used.', 'invalid', 'invite.used');
  if (new Date(inv.expires_at).getTime() <= Date.now()) throw new UserError('This invitation expired. Ask for a new one.', 'invalid', 'invite.expired');

  let hash: string | undefined;
  if ('userId' in as) {
    if (as.email.toLowerCase() !== inv.email) {
      throw new UserError(`This invitation is for ${inv.email}. Sign out and sign in with that email to accept it.`, 'forbidden', 'invite.wrong_account', { p1: inv.email });
    }
  } else {
    const existing = await db.query('SELECT 1 FROM users WHERE email = $1', [inv.email]);
    if (existing.length) throw new UserError(`There is already an account for ${inv.email}. Sign in to accept the invitation.`, 'invalid', 'invite.account_exists', { p1: inv.email });
    checkPassword(as.password);
    // Hashing takes a moment: it happens before the transaction, which then only writes.
    hash = await hashPassword(as.password);
  }

  // One transaction: the account, the invitation taken and the membership all happen, or none.
  return db.transaction(async (tx) => {
    // Only one acceptance wins, even with two tabs; one withdrawn or expired meanwhile no longer counts.
    const taken = await tx.query(
      'UPDATE invitations SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id',
      [inv.id],
    );
    if (!taken.length) throw new UserError('This invitation was already used.', 'invalid', 'invite.used');
    let userId: string;
    if ('userId' in as) userId = as.userId;
    else {
      userId = (await createUser(tx, { email: inv.email, name: as.name })).id;
      await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, hash]);
    }
    if (inv.kind === 'team') {
      const current = await tx.query<{ role: Role }>('SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2', [inv.team_id, userId]);
      // An invitation as viewer or editor never takes the lead role away from the team's last lead.
      if (current[0]?.role === 'lead' && inv.role !== 'lead') await keepOneLead(tx, inv.team_id!, userId);
      await tx.query(
        `INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role, managed_by = NULL`,
        [inv.team_id, userId, inv.role],
      );
      await tx.query('UPDATE users SET last_team_id = $2 WHERE id = $1', [userId, inv.team_id]);
    } else {
      await tx.query('INSERT INTO organization_admins (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
        inv.organization_id,
        userId,
      ]);
    }
    return { userId, teamId: inv.team_id };
  });
}

// ------------------------------------------------------------- password reset

/** A one-time link to set a new password. Earlier unused links stop working. */
export async function createPasswordReset(
  db: Db,
  email: string,
  minutes = RESET_MINUTES,
): Promise<{ token: string; email: string; expiresAt: Date } | null> {
  const rows = await db.query<{ id: string; email: string }>('SELECT id, email FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  const user = rows[0];
  if (!user) return null;
  await db.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
  const { token, hash } = newSecret();
  const expiresAt = new Date(Date.now() + minutes * 60_000);
  await db.query('INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)', [
    randomUUID(),
    user.id,
    hash,
    expiresAt,
  ]);
  return { token, email: user.email, expiresAt };
}

/**
 * Brakes on recovery emails, per hour: three per email, so a mailbox is not
 * flooded, and twenty per visitor's address, so one visitor cannot flood
 * many. Without an address (the command line, tests) only the first applies.
 */
const RESET_WINDOW_MS = 3_600_000;
export const RESET_BRAKES = {
  email: new Limiter('reset-email', 3, RESET_WINDOW_MS),
  address: new Limiter('reset-address', 20, RESET_WINDOW_MS),
} as const;

export async function allowResetRequest(db: Db, email: string, address?: string): Promise<boolean> {
  const key = email.trim().toLowerCase();
  if (!key || key.length > MAX_EMAIL_LENGTH) return false;
  const from = address ? addressKey(address) : undefined;
  // The address first: requests it refuses do not use up the emails they name.
  if (from && !(await RESET_BRAKES.address.take(db, from))) return false;
  return RESET_BRAKES.email.take(db, key);
}

export async function readPasswordReset(db: Db, token: string): Promise<{ email: string } | null> {
  if (!token || token.length > 100) return null;
  const rows = await db.query<{ email: string }>(
    `SELECT u.email FROM password_resets r JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

/** Sets the new password and closes the person's open sessions. */
export async function resetPassword(db: Db, token: string, password: string): Promise<{ email: string }> {
  checkPassword(password);
  const found = await readPasswordReset(db, token);
  if (!found) throw new UserError('This link does not work anymore. Ask for a new one.', 'invalid', 'reset.invalid');
  // Hashing takes a moment: it happens first, so the link is never used up by a password that was not saved.
  const hash = await hashPassword(password);
  await db.transaction(async (tx) => {
    const taken = await tx.query<{ user_id: string }>(
      'UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id',
      [hashToken(token)],
    );
    if (!taken[0]) throw new UserError('This link does not work anymore. Ask for a new one.', 'invalid', 'reset.invalid');
    await storePasswordHash(tx, { id: taken[0].user_id, email: found.email }, hash);
  });
  return found;
}
