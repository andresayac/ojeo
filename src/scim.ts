import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isEmail, MAX_NAME_LENGTH, removeMember } from './admin.js';
import { audit } from './audit.js';
import type { Db } from './db.js';
import { applyTeams, teamsFor, type SsoRule } from './sso.js';

/**
 * SCIM 2.0 (RFC 7643 and 7644): the organization's directory (Microsoft Entra
 * ID, Okta, Google, JumpCloud…) creates its people here, keeps their names up
 * to date, says which of its groups they are in, and deactivates them when
 * they leave. The groups give teams and roles with the single sign-on's own
 * rules, so both agree; the directory works only within the organization's
 * email domains, like its sign-in, and never reaches anyone of another
 * organization or an installation admin.
 *
 * Deactivating someone ends their access to the organization at once: they
 * are taken out of its teams (as an admin would: their tokens, links and
 * deliveries end, even as a team's last lead), they lose their admin role in
 * it, their sessions end, and they can sign in neither with the provider nor
 * with a password. Activating them again gives them back the teams their
 * groups give.
 */

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
export const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
/** Resources in one page of a list, at most. */
const MAX_PAGE = 200;
const MAX_MEMBERS = 5_000;

/** A failure as SCIM tells it: an HTTP status, and for some a scimType. */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// ------------------------------------------------------------------ the token

/** A new token for the organization's directory, replacing the one it had. Shown once. */
export async function createScimToken(db: Db, organizationId: string, by: string): Promise<{ token: string; prefix: string }> {
  const token = `scim_${randomBytes(32).toString('base64url')}`;
  const prefix = token.slice(0, 12);
  await db.query(
    `INSERT INTO scim_tokens (organization_id, token_hash, prefix, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, prefix = EXCLUDED.prefix, created_by = EXCLUDED.created_by, created_at = now(), last_used_at = NULL`,
    [organizationId, sha(token), prefix, by],
  );
  return { token, prefix };
}

export async function removeScimToken(db: Db, organizationId: string): Promise<void> {
  await db.query('DELETE FROM scim_tokens WHERE organization_id = $1', [organizationId]);
}

/** The organization a directory's token is for, or null. */
export async function scimOrganization(db: Db, bearer: string | undefined): Promise<string | null> {
  if (!bearer || !bearer.startsWith('scim_')) return null;
  const rows = await db.query<{ organization_id: string }>('UPDATE scim_tokens SET last_used_at = now() WHERE token_hash = $1 RETURNING organization_id', [sha(bearer)]);
  return rows[0]?.organization_id ?? null;
}

/** What an organization admin sees of the directory: its token, and how many people and groups it keeps. */
export async function scimStatus(db: Db, organizationId: string) {
  const token = (
    await db.query<{ prefix: string; created_at: Date | string; last_used_at: Date | string | null }>('SELECT prefix, created_at, last_used_at FROM scim_tokens WHERE organization_id = $1', [
      organizationId,
    ])
  )[0];
  const people = (
    await db.query<{ active: number; inactive: number }>(
      'SELECT count(*) FILTER (WHERE active)::int AS active, count(*) FILTER (WHERE NOT active)::int AS inactive FROM scim_users WHERE organization_id = $1 AND deleted_at IS NULL',
      [organizationId],
    )
  )[0]!;
  const groups = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM scim_groups WHERE organization_id = $1', [organizationId]))[0]!.n;
  const sso = (await db.query('SELECT 1 FROM organization_sso WHERE organization_id = $1', [organizationId])).length > 0;
  return {
    token: token ? { prefix: token.prefix, created_at: new Date(token.created_at).toISOString(), last_used_at: token.last_used_at ? new Date(token.last_used_at).toISOString() : null } : null,
    people,
    groups,
    // It works within the single sign-on's domains and gives teams with its rules.
    ready: sso,
  };
}

// ------------------------------------------------------------------ people

interface ScimName {
  givenName?: unknown;
  familyName?: unknown;
  formatted?: unknown;
}
export interface ScimUserInput {
  userName?: unknown;
  name?: ScimName | null;
  displayName?: unknown;
  emails?: unknown;
  active?: unknown;
  externalId?: unknown;
}

interface Settings {
  domains: string[];
  rules: SsoRule[];
}

async function settingsOf(db: Db, organizationId: string): Promise<Settings> {
  const rows = await db.query<Settings>('SELECT domains, rules FROM organization_sso WHERE organization_id = $1', [organizationId]);
  if (!rows[0]) {
    throw new ScimError(400, 'Set up the organization’s single sign-on first: the directory works within its email domains and gives teams with its group rules.');
  }
  return rows[0];
}

const text = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Directories send booleans, and some (Entra) "True" and "False". */
function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  return fallback;
}

/** The person's email: their primary (or work, or first) email, else a userName that is one. */
function emailOf(input: ScimUserInput): string {
  const list = Array.isArray(input.emails) ? (input.emails as { value?: unknown; primary?: unknown; type?: unknown }[]) : [];
  const pick = list.find((e) => e?.primary === true) ?? list.find((e) => e?.type === 'work') ?? list[0];
  const email = [text(pick?.value), text(input.userName)].map((e) => e.toLowerCase()).find(isEmail);
  if (!email) throw new ScimError(400, 'A person needs an email: in userName, or in emails.', 'invalidValue');
  return email;
}

function nameOf(input: ScimUserInput, email: string): string {
  const n = input.name ?? {};
  const joined = [text(n.givenName), text(n.familyName)].filter(Boolean).join(' ');
  return (text(input.displayName) || text(n.formatted) || joined || email.split('@')[0]!).slice(0, MAX_NAME_LENGTH);
}

interface PersonRow {
  user_id: string;
  email: string;
  name: string;
  user_name: string;
  external_id: string | null;
  active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

const PERSON = `SELECT s.user_id, u.email, u.name, s.user_name, s.external_id, s.active, s.created_at, s.updated_at
                  FROM scim_users s JOIN users u ON u.id = s.user_id`;

async function person(db: Db, organizationId: string, id: string): Promise<PersonRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ScimError(404, `There is no person ${id}.`);
  const row = (await db.query<PersonRow>(`${PERSON} WHERE s.organization_id = $1 AND s.user_id = $2 AND s.deleted_at IS NULL`, [organizationId, id]))[0];
  if (!row) throw new ScimError(404, `There is no person ${id}.`);
  return row;
}

/** A person as SCIM shows them. */
async function userResource(db: Db, organizationId: string, p: PersonRow, base: string) {
  const groups = await db.query<{ id: string; display_name: string }>(
    'SELECT g.id, g.display_name FROM scim_groups g JOIN scim_group_members m ON m.group_id = g.id WHERE g.organization_id = $1 AND m.user_id = $2 ORDER BY g.display_name',
    [organizationId, p.user_id],
  );
  const [given, ...family] = p.name.split(' ');
  return {
    schemas: [USER_SCHEMA],
    id: p.user_id,
    ...(p.external_id ? { externalId: p.external_id } : {}),
    userName: p.user_name,
    name: { formatted: p.name, givenName: given ?? '', familyName: family.join(' ') },
    displayName: p.name,
    emails: [{ value: p.email, primary: true, type: 'work' }],
    active: p.active,
    groups: groups.map((g) => ({ value: g.id, display: g.display_name, $ref: `${base}/Groups/${g.id}` })),
    meta: { resourceType: 'User', created: new Date(p.created_at).toISOString(), lastModified: new Date(p.updated_at).toISOString(), location: `${base}/Users/${p.user_id}` },
  };
}

/** The teams a person's groups give, applied (only while active). */
async function recompute(db: Db, organizationId: string, userId: string, settings?: Settings): Promise<{ added: string[]; changed: string[]; removed: string[] } | null> {
  const p = (await db.query<{ email: string; active: boolean }>('SELECT u.email, s.active FROM scim_users s JOIN users u ON u.id = s.user_id WHERE s.organization_id = $1 AND s.user_id = $2', [organizationId, userId]))[0];
  if (!p?.active) return null;
  const { rules } = settings ?? (await settingsOf(db, organizationId));
  const groups = await db.query<{ display_name: string; external_id: string | null }>(
    'SELECT g.display_name, g.external_id FROM scim_groups g JOIN scim_group_members m ON m.group_id = g.id WHERE g.organization_id = $1 AND m.user_id = $2',
    [organizationId, userId],
  );
  // A rule names a group as the provider's sign-in does: by its name or by its id (Entra sends ids).
  const names = groups.flatMap((g) => [g.display_name, ...(g.external_id ? [g.external_id] : [])]);
  return applyTeams(db, organizationId, userId, p.email, teamsFor(rules, names));
}

/** The teams a change added, changed or removed, for the activity log: only what happened. */
function teamChanges(changes: { added: string[]; changed: string[]; removed: string[] } | null): Record<string, string[]> {
  return Object.fromEntries(Object.entries(changes ?? {}).filter(([, teams]) => teams.length));
}

/** Ends a person's access to the organization: its teams, its admin role, their sessions. */
async function deactivate(db: Db, organizationId: string, userId: string, email: string): Promise<string[]> {
  const teams = await db.query<{ ref: string }>(
    "SELECT o.slug || '/' || t.slug AS ref FROM team_members m JOIN teams t ON t.id = m.team_id JOIN organizations o ON o.id = t.organization_id WHERE m.user_id = $1 AND o.id = $2",
    [userId, organizationId],
  );
  for (const t of teams) await removeMember(db, { team: t.ref, email, force: true });
  await db.query('DELETE FROM organization_admins WHERE organization_id = $1 AND user_id = $2', [organizationId, userId]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  return teams.map((t) => t.ref);
}

async function setActive(db: Db, organizationId: string, p: PersonRow, active: boolean): Promise<void> {
  if (p.active === active) return;
  await db.query('UPDATE scim_users SET active = $3, updated_at = now() WHERE organization_id = $1 AND user_id = $2', [organizationId, p.user_id, active]);
  if (!active) {
    const teams = await deactivate(db, organizationId, p.user_id, p.email);
    await audit(db, { organizationId, action: 'scim.deactivate', target: p.email, details: { teams } });
  } else {
    const changes = await recompute(db, organizationId, p.user_id);
    await audit(db, { organizationId, action: 'scim.reactivate', target: p.email, details: teamChanges(changes) });
  }
}

/** Creates (or takes over, when it is theirs to manage) a person the directory sends. */
export async function createUser(db: Db, organizationId: string, input: ScimUserInput, base: string) {
  const settings = await settingsOf(db, organizationId);
  const email = emailOf(input);
  const domain = email.split('@')[1]!;
  if (!settings.domains.includes(domain)) throw new ScimError(400, `${domain} is not one of the organization’s domains in its single sign-on.`, 'invalidValue');
  const userName = text(input.userName) || email;
  const existing = (await db.query<{ id: string; is_admin: boolean }>('SELECT id, is_admin FROM users WHERE email = $1', [email]))[0];
  if (existing) {
    if (existing.is_admin) throw new ScimError(409, `${email} is an installation admin: no directory manages them.`, 'uniqueness');
    const elsewhere = await db.query(
      `SELECT 1 FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = $1 AND t.organization_id <> $2
       UNION ALL SELECT 1 FROM organization_admins a WHERE a.user_id = $1 AND a.organization_id <> $2
       UNION ALL SELECT 1 FROM scim_users s WHERE s.user_id = $1 AND s.organization_id <> $2 LIMIT 1`,
      [existing.id, organizationId],
    );
    if (elsewhere.length) throw new ScimError(409, `${email} belongs to another organization here: its directory cannot manage them.`, 'uniqueness');
    const linked = await db.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM scim_users WHERE organization_id = $1 AND user_id = $2', [organizationId, existing.id]);
    if (linked[0] && !linked[0].deleted) throw new ScimError(409, `${email} is already in the directory.`, 'uniqueness');
  }
  const id = existing?.id ?? randomUUID();
  await userNameFree(db, organizationId, userName, id);
  const name = nameOf(input, email);
  const active = bool(input.active, true);
  await db.transaction(async (tx) => {
    if (!existing) await tx.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [id, email, name]);
    else await tx.query('UPDATE users SET name = $2 WHERE id = $1', [id, name]);
    // Someone the directory deleted comes back when it creates them again.
    await tx.query(
      `INSERT INTO scim_users (organization_id, user_id, user_name, external_id, active) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET user_name = EXCLUDED.user_name, external_id = EXCLUDED.external_id, active = EXCLUDED.active,
         deleted_at = NULL, created_at = now(), updated_at = now()`,
      [organizationId, id, userName, text(input.externalId) || null, active],
    );
  });
  const changes = active ? await recompute(db, organizationId, id, settings) : null;
  if (!active && existing) await deactivate(db, organizationId, id, email);
  await audit(db, { organizationId, action: 'scim.create', target: email, details: { created: !existing, active, ...teamChanges(changes) } });
  return userResource(db, organizationId, await person(db, organizationId, id), base);
}

export async function getUser(db: Db, organizationId: string, id: string, base: string) {
  return userResource(db, organizationId, await person(db, organizationId, id), base);
}

/** A userName names one person of the organization's directory (ignoring case). */
async function userNameFree(db: Db, organizationId: string, userName: string, userId: string): Promise<void> {
  const taken = await db.query('SELECT 1 FROM scim_users WHERE organization_id = $1 AND lower(user_name) = lower($2) AND user_id <> $3 AND deleted_at IS NULL', [
    organizationId,
    userName,
    userId,
  ]);
  if (taken.length) throw new ScimError(409, `The userName ${userName} is someone else’s in the directory.`, 'uniqueness');
}

/** Changes a person's name, email, external id or whether they are active. */
async function changeUser(db: Db, organizationId: string, p: PersonRow, change: { userName?: string; email?: string; name?: string; externalId?: string | null; active?: boolean }) {
  if (change.userName && change.userName !== p.user_name) await userNameFree(db, organizationId, change.userName, p.user_id);
  if (change.email && change.email !== p.email) {
    const settings = await settingsOf(db, organizationId);
    if (!isEmail(change.email) || !settings.domains.includes(change.email.split('@')[1]!)) {
      throw new ScimError(400, `${change.email} is not an email of the organization’s domains.`, 'invalidValue');
    }
    if ((await db.query('SELECT 1 FROM users WHERE email = $1 AND id <> $2', [change.email, p.user_id])).length) throw new ScimError(409, `${change.email} is someone else’s email here.`, 'uniqueness');
    await db.query('UPDATE users SET email = $2 WHERE id = $1', [p.user_id, change.email]);
  }
  if (change.name) await db.query('UPDATE users SET name = $2 WHERE id = $1', [p.user_id, change.name.slice(0, MAX_NAME_LENGTH)]);
  await db.query(
    `UPDATE scim_users SET user_name = COALESCE($3, user_name), external_id = CASE WHEN $4 THEN $5 ELSE external_id END, updated_at = now()
      WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, p.user_id, change.userName ?? null, change.externalId !== undefined, change.externalId ?? null],
  );
  if (change.active !== undefined) await setActive(db, organizationId, { ...p, email: change.email ?? p.email }, change.active);
}

/** PUT: the person as the directory has them now. */
export async function replaceUser(db: Db, organizationId: string, id: string, input: ScimUserInput, base: string) {
  const p = await person(db, organizationId, id);
  const email = emailOf(input);
  await changeUser(db, organizationId, p, {
    userName: text(input.userName) || email,
    email,
    name: nameOf(input, email),
    externalId: text(input.externalId) || null,
    active: bool(input.active, true),
  });
  return getUser(db, organizationId, id, base);
}

interface PatchOperation {
  op?: unknown;
  path?: unknown;
  value?: unknown;
}

function operationsOf(body: unknown): PatchOperation[] {
  const ops = body && typeof body === 'object' ? (body as { Operations?: unknown }).Operations : undefined;
  if (!Array.isArray(ops) || !ops.length || ops.length > 100) throw new ScimError(400, `A PATCH needs Operations, as in ${PATCH_SCHEMA}.`, 'invalidSyntax');
  return ops as PatchOperation[];
}

/** PATCH: what the directory changed, in its operations. Attributes the platform does not keep (a title, a department) are left alone. */
export async function patchUser(db: Db, organizationId: string, id: string, body: unknown, base: string) {
  const p = await person(db, organizationId, id);
  const change: { userName?: string; email?: string; name?: string; externalId?: string | null; active?: boolean } = {};
  let given: string | undefined;
  let family: string | undefined;
  const apply = (path: string, value: unknown, op: string) => {
    const key = path.toLowerCase();
    if (key === 'active') change.active = op === 'remove' ? false : bool(value, p.active);
    else if (key === 'displayname' || key === 'name.formatted') change.name = text(value, MAX_NAME_LENGTH) || undefined;
    else if (key === 'name.givenname') given = text(value);
    else if (key === 'name.familyname') family = text(value);
    else if (key === 'externalid') change.externalId = op === 'remove' ? null : text(value) || null;
    else if (key === 'username') {
      change.userName = text(value) || undefined;
      // The email follows the userName only where it came from it (no email of its own): Entra's userName is a UPN.
      if (isEmail(text(value).toLowerCase()) && p.email === p.user_name.toLowerCase()) change.email ??= text(value).toLowerCase();
    } else if (key.startsWith('emails')) {
      const v = Array.isArray(value) ? (value[0] as { value?: unknown } | undefined)?.value : typeof value === 'object' && value ? (value as { value?: unknown }).value : value;
      if (isEmail(text(v).toLowerCase())) change.email = text(v).toLowerCase();
    } else if (key === 'name' && value && typeof value === 'object') {
      const n = value as ScimName;
      if (n.givenName !== undefined) given = text(n.givenName);
      if (n.familyName !== undefined) family = text(n.familyName);
      if (n.formatted !== undefined) change.name = text(n.formatted) || undefined;
    }
  };
  for (const o of operationsOf(body)) {
    const op = text(o.op).toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, `Unknown operation "${text(o.op)}".`, 'invalidSyntax');
    const path = text(o.path);
    if (path) apply(path, o.value, op);
    else if (o.value && typeof o.value === 'object') for (const [k, v] of Object.entries(o.value as Record<string, unknown>)) apply(k, v, op);
  }
  if ((given !== undefined || family !== undefined) && !change.name) {
    const [g, ...f] = p.name.split(' ');
    change.name = [given ?? g, family ?? f.join(' ')].filter(Boolean).join(' ') || undefined;
  }
  await changeUser(db, organizationId, p, change);
  return getUser(db, organizationId, id, base);
}

/** DELETE: the directory no longer has the person. Their access ends as when deactivated, and the directory lets them go. */
export async function deleteUser(db: Db, organizationId: string, id: string): Promise<void> {
  const p = await person(db, organizationId, id);
  const teams = await deactivate(db, organizationId, p.user_id, p.email);
  // Gone for the directory, kept as deactivated: they do not sign in again until it creates them anew.
  await db.query('UPDATE scim_users SET active = false, deleted_at = now(), updated_at = now() WHERE organization_id = $1 AND user_id = $2', [organizationId, p.user_id]);
  await db.query('DELETE FROM scim_group_members WHERE user_id = $1 AND group_id IN (SELECT id FROM scim_groups WHERE organization_id = $2)', [p.user_id, organizationId]);
  await audit(db, { organizationId, action: 'scim.delete', target: p.email, details: { teams } });
}

// ------------------------------------------------------------------ lists and filters

/** A filter as directories send them: one attribute equal to a value (userName eq "ana@acme.com"). */
function filterOf(filter: string | undefined, allowed: Record<string, string>): { column: string; value: string } | null {
  if (!filter?.trim()) return null;
  const m = /^\s*([A-Za-z.]+(?:\[[^\]]*\])?(?:\.[A-Za-z]+)?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  const attr = m?.[1]?.toLowerCase().replace(/\[[^\]]*\]/, '');
  const column = attr ? allowed[attr] : undefined;
  if (!m || !column) throw new ScimError(400, `The filter "${filter.slice(0, 100)}" is not one this server reads: use ${Object.keys(allowed).join(', ')} with eq.`, 'invalidFilter');
  return { column, value: m[2]!.replace(/\\(.)/g, '$1') };
}

function page(startIndex: string | undefined, count: string | undefined): { offset: number; limit: number; start: number } {
  const start = Math.max(1, Number.parseInt(startIndex ?? '1', 10) || 1);
  const limit = Math.min(MAX_PAGE, Math.max(0, Number.parseInt(count ?? String(MAX_PAGE), 10) || 0) || (count === '0' ? 0 : MAX_PAGE));
  return { offset: start - 1, limit, start };
}

export async function listUsers(db: Db, organizationId: string, q: { filter?: string; startIndex?: string; count?: string }, base: string) {
  const f = filterOf(q.filter, { username: 's.user_name', externalid: 's.external_id', emails: 'u.email', 'emails.value': 'u.email' });
  const { offset, limit, start } = page(q.startIndex, q.count);
  const where = `s.organization_id = $1 AND s.deleted_at IS NULL${f ? ` AND lower(${f.column}) = lower($2)` : ''}`;
  const params = f ? [organizationId, f.value] : [organizationId];
  const total = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM scim_users s JOIN users u ON u.id = s.user_id WHERE ${where}`, params))[0]!.n;
  const rows = await db.query<PersonRow>(`${PERSON} WHERE ${where} ORDER BY s.created_at, s.user_id LIMIT ${limit} OFFSET ${offset}`, params);
  const resources = [];
  for (const r of rows) resources.push(await userResource(db, organizationId, r, base));
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex: start, itemsPerPage: resources.length, Resources: resources };
}

// ------------------------------------------------------------------ groups

interface GroupRow {
  id: string;
  display_name: string;
  external_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

async function group(db: Db, organizationId: string, id: string): Promise<GroupRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ScimError(404, `There is no group ${id}.`);
  const row = (await db.query<GroupRow>('SELECT * FROM scim_groups WHERE organization_id = $1 AND id = $2', [organizationId, id]))[0];
  if (!row) throw new ScimError(404, `There is no group ${id}.`);
  return row;
}

async function groupResource(db: Db, g: GroupRow, base: string, withMembers = true) {
  const members = withMembers
    ? await db.query<{ user_id: string; name: string }>('SELECT m.user_id, u.name FROM scim_group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 ORDER BY u.name', [g.id])
    : [];
  return {
    schemas: [GROUP_SCHEMA],
    id: g.id,
    ...(g.external_id ? { externalId: g.external_id } : {}),
    displayName: g.display_name,
    ...(withMembers ? { members: members.map((m) => ({ value: m.user_id, display: m.name, $ref: `${base}/Users/${m.user_id}` })) } : {}),
    meta: { resourceType: 'Group', created: new Date(g.created_at).toISOString(), lastModified: new Date(g.updated_at).toISOString(), location: `${base}/Groups/${g.id}` },
  };
}

/** Member ids the directory sends that are people it manages here; others are left out. */
async function knownMembers(db: Db, organizationId: string, value: unknown): Promise<string[]> {
  const ids = (Array.isArray(value) ? value : value ? [value] : [])
    .map((m) => (typeof m === 'object' && m ? (m as { value?: unknown }).value : m))
    .filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v))
    .slice(0, MAX_MEMBERS);
  if (!ids.length) return [];
  const rows = await db.query<{ user_id: string }>('SELECT user_id FROM scim_users WHERE organization_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL', [
    organizationId,
    ids,
  ]);
  return rows.map((r) => r.user_id);
}

/** The people whose groups changed get the teams their groups give now. */
async function recomputeAll(db: Db, organizationId: string, userIds: Iterable<string>) {
  const settings = await settingsOf(db, organizationId);
  for (const id of new Set(userIds)) await recompute(db, organizationId, id, settings);
}

export async function createGroup(db: Db, organizationId: string, input: { displayName?: unknown; externalId?: unknown; members?: unknown }, base: string) {
  await settingsOf(db, organizationId);
  const name = text(input.displayName, 200);
  if (!name) throw new ScimError(400, 'A group needs a displayName.', 'invalidValue');
  if ((await db.query('SELECT 1 FROM scim_groups WHERE organization_id = $1 AND display_name = $2', [organizationId, name])).length) {
    throw new ScimError(409, `There is already a group "${name}".`, 'uniqueness');
  }
  const id = randomUUID();
  const members = await knownMembers(db, organizationId, input.members);
  await db.transaction(async (tx) => {
    await tx.query('INSERT INTO scim_groups (id, organization_id, display_name, external_id) VALUES ($1, $2, $3, $4)', [id, organizationId, name, text(input.externalId) || null]);
    for (const m of members) await tx.query('INSERT INTO scim_group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, m]);
  });
  await recomputeAll(db, organizationId, members);
  await audit(db, { organizationId, action: 'scim.group', target: name, details: { created: true, members: members.length } });
  return groupResource(db, await group(db, organizationId, id), base);
}

export async function getGroup(db: Db, organizationId: string, id: string, base: string, withMembers = true) {
  return groupResource(db, await group(db, organizationId, id), base, withMembers);
}

export async function listGroups(db: Db, organizationId: string, q: { filter?: string; startIndex?: string; count?: string; excludedAttributes?: string }, base: string) {
  const f = filterOf(q.filter, { displayname: 'display_name', externalid: 'external_id' });
  const { offset, limit, start } = page(q.startIndex, q.count);
  const where = `organization_id = $1${f ? ` AND lower(${f.column}) = lower($2)` : ''}`;
  const params = f ? [organizationId, f.value] : [organizationId];
  const total = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM scim_groups WHERE ${where}`, params))[0]!.n;
  const rows = await db.query<GroupRow>(`SELECT * FROM scim_groups WHERE ${where} ORDER BY created_at, id LIMIT ${limit} OFFSET ${offset}`, params);
  const withMembers = !/\bmembers\b/i.test(q.excludedAttributes ?? '');
  const resources = [];
  for (const r of rows) resources.push(await groupResource(db, r, base, withMembers));
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex: start, itemsPerPage: resources.length, Resources: resources };
}

async function setMembers(db: Db, organizationId: string, g: GroupRow, change: { add?: string[]; remove?: string[]; set?: string[] }) {
  const before = (await db.query<{ user_id: string }>('SELECT user_id FROM scim_group_members WHERE group_id = $1', [g.id])).map((r) => r.user_id);
  await db.transaction(async (tx) => {
    if (change.set) await tx.query('DELETE FROM scim_group_members WHERE group_id = $1', [g.id]);
    for (const m of [...(change.set ?? []), ...(change.add ?? [])]) await tx.query('INSERT INTO scim_group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [g.id, m]);
    if (change.remove?.length) await tx.query('DELETE FROM scim_group_members WHERE group_id = $1 AND user_id = ANY($2::uuid[])', [g.id, change.remove]);
    await tx.query('UPDATE scim_groups SET updated_at = now() WHERE id = $1', [g.id]);
  });
  const after = (await db.query<{ user_id: string }>('SELECT user_id FROM scim_group_members WHERE group_id = $1', [g.id])).map((r) => r.user_id);
  const touched = [...before.filter((u) => !after.includes(u)), ...after.filter((u) => !before.includes(u))];
  await recomputeAll(db, organizationId, touched);
  return touched.length;
}

export async function replaceGroup(db: Db, organizationId: string, id: string, input: { displayName?: unknown; externalId?: unknown; members?: unknown }, base: string) {
  const g = await group(db, organizationId, id);
  const name = text(input.displayName, 200) || g.display_name;
  await renameGroup(db, organizationId, g, name, text(input.externalId) || null);
  const changed = await setMembers(db, organizationId, { ...g, display_name: name }, { set: await knownMembers(db, organizationId, input.members) });
  await audit(db, { organizationId, action: 'scim.group', target: name, details: { replaced: true, changed } });
  return getGroup(db, organizationId, id, base);
}

async function renameGroup(db: Db, organizationId: string, g: GroupRow, name: string, externalId?: string | null) {
  if (name !== g.display_name && (await db.query('SELECT 1 FROM scim_groups WHERE organization_id = $1 AND display_name = $2 AND id <> $3', [organizationId, name, g.id])).length) {
    throw new ScimError(409, `There is already a group "${name}".`, 'uniqueness');
  }
  await db.query('UPDATE scim_groups SET display_name = $2, external_id = COALESCE($3, external_id), updated_at = now() WHERE id = $1', [g.id, name, externalId ?? null]);
  // A rule may name the group: its members' teams follow the new name.
  if (name !== g.display_name) {
    const members = (await db.query<{ user_id: string }>('SELECT user_id FROM scim_group_members WHERE group_id = $1', [g.id])).map((r) => r.user_id);
    await recomputeAll(db, organizationId, members);
  }
}

/** PATCH: members added or removed (one by one, or all), or a new name. */
export async function patchGroup(db: Db, organizationId: string, id: string, body: unknown, base: string) {
  const g = await group(db, organizationId, id);
  let changed = 0;
  for (const o of operationsOf(body)) {
    const op = text(o.op).toLowerCase();
    const path = text(o.path);
    const one = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path);
    if (op === 'add' && /^members$/i.test(path)) changed += await setMembers(db, organizationId, g, { add: await knownMembers(db, organizationId, o.value) });
    else if (op === 'remove' && one) changed += await setMembers(db, organizationId, g, { remove: [one[1]!] });
    else if (op === 'remove' && /^members$/i.test(path)) {
      const ids = o.value === undefined ? undefined : await knownMembers(db, organizationId, o.value);
      changed += await setMembers(db, organizationId, g, ids ? { remove: ids } : { set: [] });
    } else if (op === 'replace' && /^members$/i.test(path)) changed += await setMembers(db, organizationId, g, { set: await knownMembers(db, organizationId, o.value) });
    else if ((op === 'replace' || op === 'add') && /^displayname$/i.test(path)) await renameGroup(db, organizationId, g, text(o.value, 200) || g.display_name);
    else if ((op === 'replace' || op === 'add') && !path && o.value && typeof o.value === 'object') {
      const v = o.value as { displayName?: unknown; members?: unknown; externalId?: unknown };
      if (v.displayName !== undefined || v.externalId !== undefined) await renameGroup(db, organizationId, g, text(v.displayName, 200) || g.display_name, text(v.externalId) || null);
      if (v.members !== undefined) changed += await setMembers(db, organizationId, g, op === 'add' ? { add: await knownMembers(db, organizationId, v.members) } : { set: await knownMembers(db, organizationId, v.members) });
    } else if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, `Unknown operation "${text(o.op)}".`, 'invalidSyntax');
  }
  if (changed) await audit(db, { organizationId, action: 'scim.group', target: g.display_name, details: { changed } });
  return getGroup(db, organizationId, id, base);
}

export async function deleteGroup(db: Db, organizationId: string, id: string): Promise<void> {
  const g = await group(db, organizationId, id);
  const members = (await db.query<{ user_id: string }>('SELECT user_id FROM scim_group_members WHERE group_id = $1', [g.id])).map((r) => r.user_id);
  await db.query('DELETE FROM scim_groups WHERE id = $1', [g.id]);
  await recomputeAll(db, organizationId, members);
  await audit(db, { organizationId, action: 'scim.group', target: g.display_name, details: { deleted: true } });
}

// ------------------------------------------------------------------ what the server supports

export function serviceProviderConfig(base: string) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    documentationUri: 'https://datatracker.ietf.org/doc/html/rfc7644',
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_PAGE },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The token an organization admin creates in the organization’s settings.', primary: true }],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
  };
}

/** The attributes the server keeps of people and groups; others a directory sends are left alone. */
export function schemas(base: string) {
  const attr = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
    name,
    type,
    multiValued: false,
    required: false,
    caseExact: false,
    mutability: 'readWrite',
    returned: 'default',
    uniqueness: 'none',
    ...extra,
  });
  const ref = (name: string, of: string) =>
    attr(name, 'complex', {
      multiValued: true,
      subAttributes: [attr('value', 'string'), attr('display', 'string', { mutability: 'readOnly' }), attr('$ref', 'reference', { referenceTypes: [of] })],
    });
  const resources = [
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: USER_SCHEMA,
      name: 'User',
      description: 'A person of the organization',
      attributes: [
        attr('userName', 'string', { required: true, uniqueness: 'server' }),
        attr('name', 'complex', { subAttributes: [attr('formatted', 'string'), attr('givenName', 'string'), attr('familyName', 'string')] }),
        attr('displayName', 'string'),
        attr('emails', 'complex', { multiValued: true, subAttributes: [attr('value', 'string'), attr('type', 'string'), attr('primary', 'boolean')] }),
        attr('active', 'boolean'),
        attr('externalId', 'string', { caseExact: true }),
        { ...ref('groups', 'Group'), mutability: 'readOnly' },
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${USER_SCHEMA}` },
    },
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: GROUP_SCHEMA,
      name: 'Group',
      description: 'A group of the directory: its rules give teams and roles',
      attributes: [attr('displayName', 'string', { required: true, uniqueness: 'server' }), attr('externalId', 'string', { caseExact: true }), ref('members', 'User')],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${GROUP_SCHEMA}` },
    },
  ];
  return { schemas: [LIST_SCHEMA], totalResults: resources.length, Resources: resources };
}

export function resourceTypes(base: string) {
  return {
    schemas: [LIST_SCHEMA],
    totalResults: 2,
    Resources: [
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER_SCHEMA, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` } },
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: GROUP_SCHEMA, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` } },
    ],
  };
}
