import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { newToken, type SecretBox } from './crypto.js';
import { UserError } from './errors.js';
import { pinnedVersions } from './catalog.js';
import type { ConnectionSettings } from './connectors/types.js';
import type { PluginRegistry } from './plugins.js';
import { clearSignInBrake, hashPassword } from './sessions.js';
import { MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH } from './limiter.js';
import { kindOfUrl, pluginKinds, serverCodeRuns, usesCredentials } from './connectors/kinds.js';
import { teamAccess } from './connection-access.js';
import { listAgents } from './agents/service.js';

/**
 * Administration of organizations, teams, areas, people, tokens, connections
 * and plugins. Used by the command line today and by the admin screens later.
 */

export type Role = 'lead' | 'editor' | 'viewer';
export const ROLES: readonly Role[] = ['lead', 'editor', 'viewer'];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONNECTION_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Dots split the domain, so each part of the pattern has one way to match: checking stays linear. */
export const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
export const MIN_PASSWORD_LENGTH = 10;
/** Longest name of a person, organization, team or area. */
export const MAX_NAME_LENGTH = 120;

/** True for an email address the platform accepts (it also bounds the length before matching). */
export function isEmail(email: string): boolean {
  return email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email);
}

export const CONNECTION_DEFAULTS = { timeoutMs: 60_000, maxRows: 10_000, maxConcurrent: 4 };

/**
 * An id from a name: lower-case Latin letters, digits and hyphens. A name with
 * none of them (營銷, Продажи) gets `fallback` with a few random characters.
 */
export function slugify(text: string, fallback = 'item'): string {
  const slug = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '');
  return slug || `${fallback}-${randomUUID().slice(0, 6)}`;
}

function checkName(name: string, what: string, code: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new UserError(`The ${what} needs a name.`, 'invalid', code);
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw new UserError(`The name is too long (at most ${MAX_NAME_LENGTH} characters).`, 'invalid', 'name.too_long', { p1: MAX_NAME_LENGTH });
  }
  return trimmed;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

function checkSlug(slug: string): string {
  if (!SLUG.test(slug)) throw new UserError(`Invalid id "${slug}". Use lowercase letters, digits and hyphens.`, 'invalid', 'id.invalid', { p1: slug });
  return slug;
}

export interface TeamRef {
  id: string;
  slug: string;
  name: string;
  organizationId: string;
  organizationSlug: string;
}

export async function findTeam(db: Db, ref: string): Promise<TeamRef> {
  const [orgSlug, teamSlug, extra] = ref.split('/');
  if (!orgSlug || !teamSlug || extra !== undefined) {
    throw new UserError('Name the team as organization/team, for example: acme/sales.');
  }
  const rows = await db.query<{ id: string; slug: string; name: string; organization_id: string; organization_slug: string }>(
    `SELECT t.id, t.slug, t.name, o.id AS organization_id, o.slug AS organization_slug
       FROM teams t JOIN organizations o ON o.id = t.organization_id
      WHERE o.slug = $1 AND t.slug = $2`,
    [orgSlug, teamSlug],
  );
  const row = rows[0];
  if (!row) throw new UserError(`Team "${ref}" does not exist.`, 'invalid', 'team.not_found', { p1: ref });
  return { id: row.id, slug: row.slug, name: row.name, organizationId: row.organization_id, organizationSlug: row.organization_slug };
}

async function findUserId(db: Db, email: string): Promise<string> {
  const rows = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  if (!rows[0]) throw new UserError(`Nobody has the email ${email}.`, 'invalid', 'person.not_found', { p1: email });
  return rows[0].id;
}

async function isMember(db: Db, teamId: string, userId: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, userId])).length > 0;
}

export async function createOrganization(db: Db, input: { name: string; slug?: string }) {
  const name = checkName(input.name, 'organization', 'org.name_required');
  const slug = checkSlug(input.slug ?? slugify(name, 'org'));
  const id = randomUUID();
  try {
    await db.query('INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)', [id, slug, name]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`Organization "${slug}" already exists.`, 'invalid', 'org.exists', { p1: slug });
    throw err;
  }
  return { id, slug, name };
}

export async function createTeam(db: Db, input: { organization: string; name: string; slug?: string }) {
  const name = checkName(input.name, 'team', 'team.name_required');
  const orgs = await db.query<{ id: string }>('SELECT id FROM organizations WHERE slug = $1', [input.organization]);
  if (!orgs[0]) throw new UserError(`Organization "${input.organization}" does not exist.`, 'invalid', 'org.not_found', { p1: input.organization });
  const slug = checkSlug(input.slug ?? slugify(name, 'team'));
  const id = randomUUID();
  try {
    await db.query('INSERT INTO teams (id, organization_id, slug, name) VALUES ($1, $2, $3, $4)', [id, orgs[0].id, slug, name]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`Team "${input.organization}/${slug}" already exists.`, 'invalid', 'team.exists', { p1: input.organization, p2: slug });
    throw err;
  }
  return { id, slug, name, ref: `${input.organization}/${slug}` };
}

/** Changes a team's id, its name, or both. Members, tokens, connections and dashboards stay with the team. */
export async function renameTeam(db: Db, input: { team: string; slug?: string; name?: string }) {
  const team = await findTeam(db, input.team);
  const slug = input.slug === undefined ? team.slug : checkSlug(input.slug);
  const name = input.name === undefined ? team.name : checkName(input.name, 'team', 'team.name_required');
  try {
    await db.query('UPDATE teams SET slug = $1, name = $2 WHERE id = $3', [slug, name, team.id]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`Team "${team.organizationSlug}/${slug}" already exists.`, 'invalid', 'team.exists', { p1: team.organizationSlug, p2: slug });
    throw err;
  }
  return { id: team.id, slug, name, ref: `${team.organizationSlug}/${slug}` };
}

export async function createUser(db: Db, input: { email: string; name: string }) {
  const email = input.email.trim().toLowerCase();
  if (!isEmail(email)) throw new UserError(`Invalid email: ${input.email.slice(0, 80)}`, 'invalid', 'email.invalid', { p1: input.email.slice(0, 80) });
  const name = checkName(input.name, 'person', 'person.name_required');
  const id = randomUUID();
  try {
    await db.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [id, email, name]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`Someone already has the email ${email}.`, 'invalid', 'person.exists', { p1: email });
    throw err;
  }
  return { id, email, name };
}

export function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UserError(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`, 'invalid', 'password.short', { p1: MIN_PASSWORD_LENGTH });
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new UserError(`The password is too long (at most ${MAX_PASSWORD_LENGTH} characters).`, 'invalid', 'password.long', { p1: MAX_PASSWORD_LENGTH });
  }
}

/**
 * Stores a new password hash. A new password closes every open session and
 * revokes the person's personal tokens: whoever held the old password, or a
 * session with it, keeps nothing that still works. Run it inside a transaction.
 */
export async function storePasswordHash(tx: Db, user: { id: string; email: string }, hash: string): Promise<void> {
  await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hash]);
  await tx.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  await tx.query('UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
  await clearSignInBrake(tx, user.email);
}

export async function setPassword(db: Db, input: { email: string; password: string }) {
  checkPassword(input.password);
  const userId = await findUserId(db, input.email);
  // Hashing takes a moment: it happens before the transaction, which then only writes.
  const hash = await hashPassword(input.password);
  await db.transaction((tx) => storePasswordHash(tx, { id: userId, email: input.email.trim().toLowerCase() }, hash));
}

export async function setMember(db: Db, input: { team: string; email: string; role: Role }) {
  if (!ROLES.includes(input.role)) throw new UserError(`The role must be one of: ${ROLES.join(', ')}.`, 'invalid', 'role.invalid', { p1: ROLES.join(', ') });
  const team = await findTeam(db, input.team);
  const userId = await findUserId(db, input.email);
  await db.transaction(async (tx) => {
    if (input.role !== 'lead') await keepOneLead(tx, team.id, userId);
    // An admin's choice is the admin's from now on: single sign-on no longer changes this membership.
    await tx.query(
      `INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role, managed_by = NULL`,
      [team.id, userId, input.role],
    );
  });
  return { team: `${team.organizationSlug}/${team.slug}`, email: input.email, role: input.role };
}

/**
 * A team always keeps at least one lead: refuses to demote or remove the last
 * one. It locks the team's row first, so two leads demoting each other at the
 * same moment take turns and the second one is refused. Call it in a transaction.
 */
export async function keepOneLead(tx: Db, teamId: string, userId: string) {
  await tx.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
  const leads = await tx.query<{ user_id: string }>(`SELECT user_id FROM team_members WHERE team_id = $1 AND role = 'lead'`, [teamId]);
  if (leads.length === 1 && leads[0]!.user_id === userId) {
    throw new UserError('A team needs at least one lead. Make someone else lead first.', 'invalid', 'team.last_lead');
  }
}

/**
 * Takes a person out of a team. What worked through their membership ends for
 * good, instead of coming back if they are added again: their personal tokens
 * for the team, the share links they created in it, their areas there, and
 * invitations for their email to the team that are still open.
 */
export async function removeMember(db: Db, input: { team: string; email: string; force?: boolean }) {
  const team = await findTeam(db, input.team);
  const userId = await findUserId(db, input.email);
  await db.transaction(async (tx) => {
    // The directory deactivating someone (force) takes them out even as the team's last lead: access ends first.
    if (!input.force) await keepOneLead(tx, team.id, userId);
    const rows = await tx.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2 RETURNING user_id', [team.id, userId]);
    if (!rows.length) throw new UserError(`${input.email} is not a member of "${input.team}".`, 'invalid', 'member.not_found', { p1: input.email, p2: input.team });
    await tx.query('DELETE FROM area_members WHERE user_id = $1 AND area_id IN (SELECT id FROM areas WHERE team_id = $2)', [userId, team.id]);
    // Access granted on the team's dashboards ends with membership: a person who comes back starts afresh.
    await tx.query('DELETE FROM dashboard_access WHERE user_id = $1 AND dashboard_id IN (SELECT id FROM dashboards WHERE team_id = $2)', [userId, team.id]);
    // So do the team's emails to them; the deliveries they scheduled stop, as they read data as them.
    await tx.query(
      `DELETE FROM dashboard_schedule_recipients WHERE user_id = $1
          AND schedule_id IN (SELECT s.id FROM dashboard_schedules s JOIN dashboards d ON d.id = s.dashboard_id WHERE d.team_id = $2)`,
      [userId, team.id],
    );
    await tx.query(
      `UPDATE dashboard_schedules SET paused = true, last_status = 'failed', last_error = 'owner_left'
        WHERE created_by = $1 AND dashboard_id IN (SELECT id FROM dashboards WHERE team_id = $2)`,
      [userId, team.id],
    );
    await tx.query('UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND team_id = $2 AND revoked_at IS NULL', [userId, team.id]);
    // Their own accounts in the team's applications are forgotten too: no token of theirs stays behind.
    await tx.query('DELETE FROM app_accounts WHERE user_id = $1 AND app_id IN (SELECT id FROM apps WHERE team_id = $2)', [userId, team.id]);
    await tx.query('DELETE FROM app_sign_ins WHERE user_id = $1 AND app_id IN (SELECT id FROM apps WHERE team_id = $2)', [userId, team.id]);
    await tx.query('UPDATE share_links SET revoked_at = now() WHERE created_by = $1 AND team_id = $2 AND revoked_at IS NULL', [userId, team.id]);
    await tx.query(
      `UPDATE invitations SET revoked_at = now()
        WHERE team_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [team.id, input.email.trim().toLowerCase()],
    );
  });
}

export async function createArea(db: Db, input: { team: string; name: string; slug?: string }) {
  const team = await findTeam(db, input.team);
  const name = checkName(input.name, 'area', 'area.name_required');
  const slug = checkSlug(input.slug ?? slugify(name, 'area'));
  try {
    await db.query('INSERT INTO areas (id, team_id, slug, name) VALUES ($1, $2, $3, $4)', [randomUUID(), team.id, slug, name]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`Area "${slug}" already exists in "${input.team}".`, 'invalid', 'area.exists', { p1: slug, p2: input.team });
    throw err;
  }
  return { slug, name };
}

export async function addAreaMember(db: Db, input: { team: string; area: string; email: string }) {
  const team = await findTeam(db, input.team);
  const userId = await findUserId(db, input.email);
  if (!(await isMember(db, team.id, userId))) throw new UserError(`${input.email} is not a member of "${input.team}".`, 'invalid', 'member.not_found', { p1: input.email, p2: input.team });
  const areas = await db.query<{ id: string }>('SELECT id FROM areas WHERE team_id = $1 AND slug = $2', [team.id, input.area]);
  if (!areas[0]) throw new UserError(`Area "${input.area}" does not exist in "${input.team}".`, 'invalid', 'area.not_found_in', { p1: input.area, p2: input.team });
  await db.query('INSERT INTO area_members (area_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [areas[0].id, userId]);
}

export async function createToken(db: Db, input: { team: string; email: string; name?: string }) {
  const team = await findTeam(db, input.team);
  const userId = await findUserId(db, input.email);
  if (!(await isMember(db, team.id, userId))) {
    throw new UserError(`${input.email} is not a member of "${input.team}". Add them first with: member set.`);
  }
  return issueToken(db, { userId, teamId: team.id, name: input.name });
}

/** Creates a personal token. The token itself is returned once and never stored. */
export async function issueToken(db: Db, input: { userId: string; teamId: string; name?: string | undefined }) {
  const { token, prefix, hash } = newToken();
  await db.query(
    'INSERT INTO api_tokens (id, user_id, team_id, name, prefix, token_hash) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), input.userId, input.teamId, input.name?.trim().slice(0, 80) || 'Personal token', prefix, hash],
  );
  return { token, prefix };
}

export async function listTokens(db: Db, input: { userId: string; teamId: string }) {
  return db.query<{ prefix: string; name: string; created_at: Date; last_used_at: Date | null }>(
    `SELECT prefix, name, created_at, last_used_at FROM api_tokens
      WHERE user_id = $1 AND team_id = $2 AND revoked_at IS NULL ORDER BY created_at DESC`,
    [input.userId, input.teamId],
  );
}

export async function revokeToken(db: Db, prefix: string, owner?: { userId: string }) {
  const rows = await db.query(
    `UPDATE api_tokens SET revoked_at = now()
      WHERE prefix = $1 AND revoked_at IS NULL ${owner ? 'AND user_id = $2' : ''} RETURNING id`,
    owner ? [prefix, owner.userId] : [prefix],
  );
  if (!rows.length) throw new UserError(`There is no active token starting with ${prefix}.`, 'invalid', 'token.not_found', { p1: prefix });
  return rows.length;
}

export async function setPluginEnabled(db: Db, plugins: PluginRegistry, input: { team: string; plugin: string; enabled: boolean }) {
  const team = await findTeam(db, input.team);
  const plugin = plugins.get(input.plugin);
  if (!plugin) {
    throw new UserError(`Plugin "${input.plugin}" is not installed. Installed: ${plugins.list().map((p) => p.name).join(', ') || 'none'}.`, 'invalid', 'plugin.not_installed', { p1: input.plugin, p2: plugins.list().map((p) => p.name).join(', ') || 'none' });
  }
  if (plugin.builtin) throw new UserError(`"${plugin.name}" is built in and always enabled.`, 'invalid', 'plugin.builtin', { p1: plugin.name });
  // Themes, connectors and formats are for everyone: only components are chosen team by team.
  if (!plugin.components.length) {
    throw new UserError(`"${plugin.name}" adds no components, so there is nothing to enable for a team: what it adds is there for everyone.`, 'invalid', 'plugin.no_components', { p1: plugin.name });
  }
  if (input.enabled) {
    await db.query('INSERT INTO team_plugins (team_id, plugin) VALUES ($1, $2) ON CONFLICT DO NOTHING', [team.id, plugin.name]);
  } else {
    await db.query('DELETE FROM team_plugins WHERE team_id = $1 AND plugin = $2', [team.id, plugin.name]);
  }
}

export interface ConnectionInput {
  team: string;
  name: string;
  /** The platform's (clickhouse, postgres, mysql) or a plugin's. */
  kind: string;
  url: string;
  username: string;
  password: string;
  databases?: string[];
  timeoutMs?: number;
  maxRows?: number;
  maxConcurrent?: number;
  /** The team's database agent that reaches it (agents/service.ts), if any. */
  agentId?: string | null;
}

export interface ConnectionRow {
  id: string;
  team_id: string;
  name: string;
  kind: string;
  settings: Omit<ConnectionSettings, 'defaultDatabase'>;
  secret: string;
  databases: string[];
  /** The database agent that reaches its database, or null when the platform reaches it itself. */
  agent_id?: string | null;
  updated_at: Date | string;
}

export async function createConnection(db: Db, box: SecretBox, input: ConnectionInput) {
  const team = await findTeam(db, input.team);
  if (!CONNECTION_NAME.test(input.name)) {
    throw new UserError(`Invalid connection name "${input.name}". Use lowercase letters, digits, hyphens and underscores.`, 'invalid', 'connection.name_invalid', { p1: input.name });
  }
  if (usesCredentials(input.kind) && !input.username.trim()) throw new UserError('The connection needs a database user.', 'invalid', 'connection.user_required');
  const settings = {
    url: connectionUrl(input.url),
    username: input.username.trim(),
    timeoutMs: input.timeoutMs ?? CONNECTION_DEFAULTS.timeoutMs,
    maxRows: input.maxRows ?? CONNECTION_DEFAULTS.maxRows,
    maxConcurrent: input.maxConcurrent ?? CONNECTION_DEFAULTS.maxConcurrent,
  };
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO connections (id, team_id, name, kind, settings, secret, databases, agent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, team.id, input.name, input.kind, JSON.stringify(settings), box.seal(input.password), input.databases ?? [], input.agentId ?? null],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError(`The team already has a connection named "${input.name}".`, 'invalid', 'connection.exists', { p1: input.name });
    throw err;
  }
  return { id, team: `${team.organizationSlug}/${team.slug}`, name: input.name };
}

export async function getConnection(db: Db, teamRef: string, name: string): Promise<ConnectionRow> {
  const team = await findTeam(db, teamRef);
  const rows = await db.query<ConnectionRow>('SELECT * FROM connections WHERE team_id = $1 AND name = $2', [team.id, name]);
  if (!rows[0]) throw new UserError(`Team "${teamRef}" has no connection named "${name}".`, 'invalid', 'connection.not_found', { p1: teamRef, p2: name });
  return rows[0];
}

export async function setConnectionDatabases(db: Db, input: { team: string; name: string; databases: string[] }) {
  const conn = await getConnection(db, input.team, input.name);
  await db.query('UPDATE connections SET databases = $1, updated_at = now() WHERE id = $2', [input.databases, conn.id]);
}

export async function overview(db: Db) {
  const orgs = await db.query<{ id: string; slug: string; name: string }>('SELECT id, slug, name FROM organizations ORDER BY slug');
  const teams = await db.query<{ id: string; organization_id: string; slug: string; name: string }>(
    'SELECT id, organization_id, slug, name FROM teams ORDER BY slug',
  );
  const members = await db.query<{ team_id: string; email: string; name: string; role: Role }>(
    'SELECT m.team_id, u.email, u.name, m.role FROM team_members m JOIN users u ON u.id = m.user_id ORDER BY u.email',
  );
  const areas = await db.query<{ team_id: string; slug: string; name: string; members: number }>(
    `SELECT a.team_id, a.slug, a.name, count(m.user_id)::int AS members
       FROM areas a LEFT JOIN area_members m ON m.area_id = a.id GROUP BY a.id ORDER BY a.slug`,
  );
  const connections = await db.query<ConnectionRow>('SELECT * FROM connections ORDER BY name');
  const plugins = await db.query<{ team_id: string; plugin: string }>('SELECT team_id, plugin FROM team_plugins ORDER BY plugin');
  const tokens = await db.query<{ team_id: string; prefix: string; name: string; email: string; last_used_at: Date | null; revoked_at: Date | null }>(
    `SELECT k.team_id, k.prefix, k.name, u.email, k.last_used_at, k.revoked_at
       FROM api_tokens k JOIN users u ON u.id = k.user_id ORDER BY k.created_at`,
  );
  const people = await db.query<{ email: string; name: string; has_password: boolean }>(
    'SELECT email, name, password_hash IS NOT NULL AS has_password FROM users ORDER BY email',
  );
  return {
    people,
    organizations: orgs.map((o) => ({
      slug: o.slug,
      name: o.name,
      teams: teams
        .filter((t) => t.organization_id === o.id)
        .map((t) => ({
          slug: t.slug,
          name: t.name,
          members: members.filter((m) => m.team_id === t.id).map(({ email, name, role }) => ({ email, name, role })),
          areas: areas.filter((a) => a.team_id === t.id).map(({ slug, name, members: n }) => ({ slug, name, members: n })),
          plugins: plugins.filter((p) => p.team_id === t.id).map((p) => p.plugin),
          connections: connections
            .filter((c) => c.team_id === t.id)
            .map((c) => ({ name: c.name, kind: c.kind, url: c.settings.url, username: c.settings.username, databases: c.databases })),
          tokens: tokens
            .filter((k) => k.team_id === t.id)
            .map((k) => ({ prefix: k.prefix, name: k.name, email: k.email, lastUsedAt: k.last_used_at, revoked: Boolean(k.revoked_at) })),
        })),
    })),
  };
}

// ------------------------------------------------------------------ areas

async function findArea(db: Db, teamId: string, slug: string) {
  const rows = await db.query<{ id: string; slug: string; name: string }>('SELECT id, slug, name FROM areas WHERE team_id = $1 AND slug = $2', [
    teamId,
    slug,
  ]);
  if (!rows[0]) throw new UserError(`Area "${slug}" does not exist in this team.`, 'not_found', 'area.not_found', { p1: slug });
  return rows[0];
}

export async function renameArea(db: Db, input: { team: string; area: string; name: string }) {
  const team = await findTeam(db, input.team);
  const area = await findArea(db, team.id, input.area);
  const name = checkName(input.name, 'area', 'area.name_required');
  await db.query('UPDATE areas SET name = $2 WHERE id = $1', [area.id, name]);
}

/** Deletes an area. Its dashboards stay in the team, without an area. */
export async function deleteArea(db: Db, input: { team: string; area: string }) {
  const team = await findTeam(db, input.team);
  const area = await findArea(db, team.id, input.area);
  await db.transaction(async (tx) => {
    await tx.query('UPDATE dashboards SET area_id = NULL WHERE area_id = $1', [area.id]);
    await tx.query('DELETE FROM areas WHERE id = $1', [area.id]);
  });
}

export async function removeAreaMember(db: Db, input: { team: string; area: string; email: string }) {
  const team = await findTeam(db, input.team);
  const area = await findArea(db, team.id, input.area);
  const userId = await findUserId(db, input.email);
  await db.query('DELETE FROM area_members WHERE area_id = $1 AND user_id = $2', [area.id, userId]);
}

// ------------------------------------------------------------ connections

/** Changes where a connection points, its credential, its limits or its databases. */
export async function updateConnection(
  db: Db,
  box: SecretBox,
  input: {
    team: string;
    name: string;
    url?: string;
    username?: string;
    password?: string;
    databases?: string[];
    timeoutMs?: number;
    maxRows?: number;
    /** The agent that reaches it now; null: the platform reaches it itself. */
    agentId?: string | null;
  },
) {
  const conn = await getConnection(db, input.team, input.name);
  const settings = { ...conn.settings };
  if (input.url !== undefined) {
    settings.url = connectionUrl(input.url);
    // Its datasets are written in its database's SQL: another kind of database is another connection.
    if (connectionKind(settings.url) !== conn.kind) {
      throw new UserError('A connection keeps its kind of database. Create a new connection for the other one.', 'invalid', 'connection.kind_changed');
    }
  }
  if (input.username !== undefined) {
    if (usesCredentials(conn.kind) && !input.username.trim()) throw new UserError('The connection needs a database user.', 'invalid', 'connection.user_required');
    settings.username = input.username.trim();
  }
  if (input.timeoutMs !== undefined) settings.timeoutMs = input.timeoutMs;
  if (input.maxRows !== undefined) settings.maxRows = input.maxRows;
  await db.query('UPDATE connections SET settings = $2, secret = $3, databases = $4, agent_id = $5, updated_at = now() WHERE id = $1', [
    conn.id,
    JSON.stringify(settings),
    input.password !== undefined ? box.seal(input.password) : conn.secret,
    input.databases ?? conn.databases,
    input.agentId !== undefined ? input.agentId : (conn.agent_id ?? null),
  ]);
}

export type { ConnectionKind } from './shared/connection-kind.js';

/** The kind of database an address reaches: the platform's, or a plugin's by its scheme. */
export function connectionKind(url: string): string {
  return kindOfUrl(url);
}

/** Checks a connection address and returns it without a trailing slash. */
export function connectionUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UserError(`Invalid address: ${value}. Example: http://10.0.0.5:8123`, 'invalid', 'connection.url_invalid', { p1: value });
  }
  const added = pluginKinds();
  const schemes = added.flatMap((k) => k.schemes.map((scheme) => `${scheme}:`));
  if (![...['http:', 'https:', 'postgres:', 'postgresql:', 'mysql:', 'mariadb:'], ...schemes].includes(url.protocol)) {
    const others = added.map((k) => `, ${k.example.split(':')[0]}: (${k.title})`).join('');
    throw new UserError(
      `The address must start with http:// or https:// (ClickHouse), postgres:// (PostgreSQL) or mysql:// (MySQL, MariaDB)${others}.`,
      'invalid',
      added.length ? 'connection.url_scheme_more' : 'connection.url_scheme',
      added.length ? { p1: added.map((k) => `${k.example.split(':')[0]}: (${k.title})`).join(', ') } : undefined,
    );
  }
  if (url.username || url.password) throw new UserError('Do not put a user or password inside the address.', 'invalid', 'connection.url_credentials');
  // A PostgreSQL connection is to one database: its name ends the address.
  if ((url.protocol === 'postgres:' || url.protocol === 'postgresql:') && !url.pathname.replace(/^\//, '')) {
    throw new UserError('Put the name of the database at the end of the address, for example postgres://10.0.0.5:5432/sales.', 'invalid', 'connection.url_database');
  }
  // Link-local addresses hold cloud metadata services (credentials of the machine itself), never a database.
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === 'metadata.google.internal' || host === 'fd00:ec2::254') {
    throw new UserError('That address is reserved for the machine itself, not for a database.', 'invalid', 'connection.url_reserved');
  }
  return url.toString().replace(/\/$/, '');
}

/** Deletes a connection that no dataset uses. */
export async function deleteConnection(db: Db, input: { team: string; name: string }) {
  const conn = await getConnection(db, input.team, input.name);
  if (conn.kind === 'files') {
    const tables = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM file_tables WHERE team_id = $1', [conn.team_id]);
    if (tables[0]!.n > 0) {
      throw new UserError('This connection holds the files the team imported. Delete those files first.', 'invalid', 'connection.files_left', { p1: tables[0]!.n });
    }
  }
  const current = await db.query<{ name: string }>('SELECT name FROM datasets WHERE connection_id = $1 ORDER BY name', [conn.id]);
  // A published dashboard may still read an older version of a dataset that now uses another connection.
  const pinned = (await pinnedVersions(db, conn.team_id)).filter((p) => p.connection_id === conn.id);
  const used = [...new Set([...current.map((d) => d.name), ...pinned.map((p) => p.name)])].sort().map((name) => ({ name }));
  if (used.length) {
    throw new UserError(
      `${used.length} dataset(s) use this connection (${used.slice(0, 5).map((d) => d.name).join(', ')}${used.length > 5 ? '…' : ''}). ` +
        'Change its credential instead, or delete those datasets first (a published dashboard can still read an earlier version of a dataset: publishing it again moves it to the latest).',
      'invalid',
      'connection.in_use',
      { p1: used.length, p2: used.slice(0, 5).map((d) => d.name).join(', ') + (used.length > 5 ? '…' : '') },
    );
  }
  await db.transaction(async (tx) => {
    await tx.query('UPDATE query_log SET connection_id = NULL WHERE connection_id = $1', [conn.id]);
    await tx.query('DELETE FROM connections WHERE id = $1', [conn.id]);
  });
}

// ------------------------------------------------------------ admin views

/**
 * How a connection has been doing, from the queries the platform ran on it:
 * the last one that worked, the last error, and the last day's count and
 * typical time. Failed queries include wrong SQL, so the error text says which.
 */
export async function connectionHealth(db: Db, connectionId: string) {
  const [s] = await db.query<{
    last_ok_at: Date | string | null;
    last_error_at: Date | string | null;
    queries: number;
    errors: number;
    median_ms: number | null;
  }>(
    // The last good and bad queries walk the (connection, time) index from the newest;
    // the counts read the last day only. Nothing scans the connection's whole history.
    `SELECT (SELECT created_at FROM query_log WHERE connection_id = $1 AND error IS NULL ORDER BY created_at DESC LIMIT 1) AS last_ok_at,
            (SELECT created_at FROM query_log WHERE connection_id = $1 AND error IS NOT NULL ORDER BY created_at DESC LIMIT 1) AS last_error_at,
            count(*)::int AS queries,
            count(*) FILTER (WHERE error IS NOT NULL)::int AS errors,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE error IS NULL) AS median_ms
       FROM query_log WHERE connection_id = $1 AND created_at > now() - interval '24 hours'`,
    [connectionId],
  );
  const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  const lastOk = iso(s?.last_ok_at);
  const lastError = iso(s?.last_error_at);
  const error = lastError
    ? ((
        await db.query<{ error: string }>('SELECT error FROM query_log WHERE connection_id = $1 AND error IS NOT NULL ORDER BY created_at DESC LIMIT 1', [
          connectionId,
        ])
      )[0]?.error ?? null)
    : null;
  const status: 'unused' | 'ok' | 'failing' = !lastOk && !lastError ? 'unused' : lastError && (!lastOk || lastError > lastOk) ? 'failing' : 'ok';
  return {
    status,
    last_ok_at: lastOk,
    last_error_at: lastError,
    last_error: error ? error.slice(0, 400) : null,
    queries_24h: Number(s?.queries ?? 0),
    errors_24h: Number(s?.errors ?? 0),
    median_ms_24h: s?.median_ms === null || s?.median_ms === undefined ? null : Math.round(Number(s.median_ms)),
  };
}

export async function teamAdminView(db: Db, plugins: PluginRegistry, teamId: string) {
  const access = await teamAccess(db, teamId);
  // Someone who signed in once (with a password or through single sign-on) is active, and so is
  // someone the organization's directory keeps active: they sign in with its provider, without a password.
  const members = await db.query<{ email: string; name: string; role: Role; has_password: boolean; managed_by: string | null; two_factor: boolean }>(
    `SELECT u.email, u.name, m.role, m.managed_by,
            (u.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)
              OR EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND s.active)) AS has_password,
            u.totp_enabled_at IS NOT NULL AS two_factor
       FROM team_members m JOIN users u ON u.id = m.user_id
      WHERE m.team_id = $1 ORDER BY CASE m.role WHEN 'lead' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.name`,
    [teamId],
  );
  const areas = await db.query<{ slug: string; name: string; emails: string[] | null; dashboards: number }>(
    `SELECT a.slug, a.name,
            array_agg(u.email ORDER BY u.email) FILTER (WHERE u.email IS NOT NULL) AS emails,
            (SELECT count(*)::int FROM dashboards d WHERE d.area_id = a.id) AS dashboards
       FROM areas a
       LEFT JOIN area_members am ON am.area_id = a.id
       LEFT JOIN users u ON u.id = am.user_id
      WHERE a.team_id = $1 GROUP BY a.id ORDER BY a.name`,
    [teamId],
  );
  const connections = await db.query<ConnectionRow & { datasets: number }>(
    `SELECT c.*, (SELECT count(*)::int FROM datasets d WHERE d.connection_id = c.id) AS datasets
       FROM connections c WHERE c.team_id = $1 ORDER BY c.name`,
    [teamId],
  );
  const enabled = new Set(
    (await db.query<{ plugin: string }>('SELECT plugin FROM team_plugins WHERE team_id = $1', [teamId])).map((r) => r.plugin),
  );
  const agents = await listAgents(db, teamId);
  const agentNames = new Map((await db.query<{ id: string; name: string }>('SELECT id, name FROM db_agents WHERE team_id = $1', [teamId])).map((a) => [a.id, a.name]));
  return {
    members: members.map((m) => ({
      email: m.email,
      name: m.name,
      role: m.role,
      active: m.has_password,
      // The organization's single sign-on gave this membership, and keeps it up to date.
      sso: m.managed_by === 'sso',
      // Signs in with a code after the password.
      two_factor: m.two_factor,
      areas: areas.filter((a) => a.emails?.includes(m.email)).map((a) => a.slug),
    })),
    areas: areas.map((a) => ({ id: a.slug, name: a.name, members: a.emails ?? [], dashboards: a.dashboards })),
    connections: await Promise.all(
      connections.map(async (c) => ({
        name: c.name,
        kind: c.kind,
        url: c.settings.url,
        username: c.settings.username,
        databases: c.databases,
        timeout_s: Math.round(c.settings.timeoutMs / 1000),
        max_rows: c.settings.maxRows,
        datasets: c.datasets,
        // The database agent that reaches it, by name; null: the platform reaches it itself.
        agent: c.agent_id ? (agentNames.get(c.agent_id) ?? null) : null,
        health: await connectionHealth(db, c.id),
        // Areas that query it otherwise than with the team's credential: their own database user, or none.
        access: access.filter((x) => x.connection === c.name).map(({ area, area_name, access: kind, username }) => ({ area, area_name, access: kind, username })),
      })),
    ),
    // The team's database agents (agents/service.ts).
    agents,
    plugins: plugins.list().map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      version: p.version,
      builtin: p.builtin,
      enabled: p.builtin || enabled.has(p.name),
      components: p.components.map((c) => c.tag),
      // What else it adds: themes for the organization's design systems, kinds of database and file formats for everyone.
      themes: p.themes.map((t) => t.name),
      connectors: p.connectors.map((c) => c.title),
      formats: p.formats.map((f) => f.title),
      // Its connectors and formats are off when whoever runs the server did not allow its server code.
      server_off: Boolean(p.server) && !serverCodeRuns(p.name),
    })),
    // Kinds of database plugins add, for the connection form: the schemes that pick them and whether they take a user and password.
    connection_kinds: pluginKinds().map((k) => ({ kind: k.kind, title: k.title, description: k.description, schemes: k.schemes, example: k.example, credentials: k.credentials })),
  };
}

export async function organizationAdminView(db: Db, organizationId: string) {
  const admins = await db.query<{ email: string; name: string }>(
    `SELECT u.email, u.name FROM organization_admins a JOIN users u ON u.id = a.user_id
      WHERE a.organization_id = $1 ORDER BY u.name`,
    [organizationId],
  );
  const teams = await db.query<{ slug: string; name: string; members: number; leads: string[] | null }>(
    `SELECT t.slug, t.name,
            (SELECT count(*)::int FROM team_members m WHERE m.team_id = t.id) AS members,
            (SELECT array_agg(u.name ORDER BY u.name) FROM team_members m JOIN users u ON u.id = m.user_id
              WHERE m.team_id = t.id AND m.role = 'lead') AS leads
       FROM teams t WHERE t.organization_id = $1 ORDER BY t.name`,
    [organizationId],
  );
  return { admins, teams: teams.map((t) => ({ id: t.slug, name: t.name, members: t.members, leads: t.leads ?? [] })) };
}

export async function listPeople(db: Db) {
  const rows = await db.query<{ email: string; name: string; is_admin: boolean; has_password: boolean; deactivated: boolean; teams: string[] | null; orgs: string[] | null }>(
    `SELECT u.email, u.name, u.is_admin,
            (u.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)
              OR EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND s.active)) AS has_password,
            EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND NOT s.active) AS deactivated,
            (SELECT array_agg(o.slug || '/' || t.slug ORDER BY o.slug, t.slug)
               FROM team_members m JOIN teams t ON t.id = m.team_id JOIN organizations o ON o.id = t.organization_id
              WHERE m.user_id = u.id) AS teams,
            (SELECT array_agg(o.slug ORDER BY o.slug) FROM organization_admins a JOIN organizations o ON o.id = a.organization_id
              WHERE a.user_id = u.id) AS orgs
       FROM users u ORDER BY u.name`,
  );
  return rows.map((r) => ({
    email: r.email,
    name: r.name,
    installation_admin: r.is_admin,
    active: r.has_password,
    // Their organization's directory deactivated them: they do not sign in.
    deactivated: r.deactivated,
    teams: r.teams ?? [],
    admin_of: r.orgs ?? [],
  }));
}
