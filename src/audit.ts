import type { Db } from './db.js';

/**
 * The audit log: who shared or published what, who changed people,
 * permissions, connections, guides or certifications, and what was asked of
 * the AI with which tools. Organization admins read their organization's log,
 * team leads their team's. Secrets never reach it.
 */

export interface AuditEntry {
  organizationId: string;
  teamId?: string | null | undefined;
  actorId?: string | null | undefined;
  action: string;
  target?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

/** Records an entry. A failure to record never breaks the action it describes. */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  try {
    await db.query('INSERT INTO audit_log (organization_id, team_id, actor_id, action, target, details) VALUES ($1, $2, $3, $4, $5, $6)', [
      e.organizationId,
      e.teamId ?? null,
      e.actorId ?? null,
      e.action,
      (e.target ?? '').slice(0, 300),
      JSON.stringify(e.details ?? {}),
    ]);
  } catch (err) {
    console.error('[audit]', err);
  }
}

const SECRET = /pass|secret|token|api_?key|^key$|credential/i;

/** A request body as it may be kept: no secrets, short strings, small lists. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value !== 'object' || value === null) return value;
  if (depth > 2) return '…';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET.test(k)) {
      out[k] = v === null || v === undefined || v === '' ? v : '(hidden)';
      continue;
    }
    // A guide's or a dataset's text is kept elsewhere, not here.
    if (k === 'body' || k === 'sql') {
      out[k] = typeof v === 'string' ? `(${v.length} characters)` : '…';
      continue;
    }
    out[k] = redact(v, depth + 1);
  }
  return out;
}

/** Administration routes and the action each successful call records. */
const ADMIN_ACTIONS: [method: string, pattern: string, action: string][] = [
  ['POST', '/api/admin/organizations', 'organization.create'],
  ['POST', '/api/admin/people/reset-link', 'person.reset_link'],
  ['POST', '/api/admin/orgs/:org/teams', 'team.create'],
  ['PATCH', '/api/admin/orgs/:org/teams/:team', 'team.rename'],
  ['DELETE', '/api/admin/orgs/:org/admins/:email', 'org_admin.remove'],
  ['POST', '/api/admin/orgs/:org/invitations', 'invitation.create'],
  ['POST', '/api/admin/orgs/:org/invitations/:id/renew', 'invitation.renew'],
  ['DELETE', '/api/admin/orgs/:org/invitations/:id', 'invitation.revoke'],
  ['PUT', '/api/admin/orgs/:org/ai', 'ai.settings'],
  ['PUT', '/api/admin/orgs/:org/share-links', 'org.share_links'],
  ['PUT', '/api/admin/orgs/:org/two-factor', 'org.two_factor'],
  ['PUT', '/api/admin/orgs/:org/retention', 'org.retention'],
  ['DELETE', '/api/admin/teams/:org/:team/members/:email/two-factor', 'member.two_factor_reset'],
  ['PUT', '/api/admin/orgs/:org/delivery-domains', 'org.delivery_domains'],
  ['PUT', '/api/admin/orgs/:org/sso', 'org.sso'],
  ['DELETE', '/api/admin/orgs/:org/sso', 'org.sso_removed'],
  ['POST', '/api/admin/orgs/:org/scim-token', 'org.scim_token'],
  ['DELETE', '/api/admin/orgs/:org/scim-token', 'org.scim_token_removed'],
  ['POST', '/api/admin/teams/:org/:team/agents', 'agent.create'],
  ['POST', '/api/admin/teams/:org/:team/agents/:name/token', 'agent.token'],
  ['DELETE', '/api/admin/teams/:org/:team/agents/:name', 'agent.delete'],
  ['POST', '/api/admin/orgs/:org/design-systems', 'design.create'],
  ['PUT', '/api/admin/orgs/:org/design-systems/:id', 'design.update'],
  ['DELETE', '/api/admin/orgs/:org/design-systems/:id', 'design.delete'],
  ['PUT', '/api/admin/teams/:org/:team/design-system', 'team.design_system'],
  ['POST', '/api/admin/teams/:org/:team/components/:tag/:version/review', 'component.review'],
  ['DELETE', '/api/admin/teams/:org/:team/components/:tag', 'component.delete'],
  ['POST', '/api/admin/teams/:org/:team/pages/:bundle/allow', 'page.allow'],
  ['DELETE', '/api/admin/orgs/:org/ai', 'ai.key_removed'],
  ['PUT', '/api/admin/orgs/:org/teams/:team/ai', 'ai.team_limit'],
  ['POST', '/api/admin/teams/:org/:team/invitations', 'invitation.create'],
  ['POST', '/api/admin/teams/:org/:team/invitations/:id/renew', 'invitation.renew'],
  ['DELETE', '/api/admin/teams/:org/:team/invitations/:id', 'invitation.revoke'],
  ['PATCH', '/api/admin/teams/:org/:team/members/:email', 'member.role'],
  ['DELETE', '/api/admin/teams/:org/:team/members/:email', 'member.remove'],
  ['POST', '/api/admin/teams/:org/:team/areas', 'area.create'],
  ['PATCH', '/api/admin/teams/:org/:team/areas/:area', 'area.rename'],
  ['DELETE', '/api/admin/teams/:org/:team/areas/:area', 'area.delete'],
  ['PUT', '/api/admin/teams/:org/:team/areas/:area/members/:email', 'area.member_add'],
  ['DELETE', '/api/admin/teams/:org/:team/areas/:area/members/:email', 'area.member_remove'],
  ['POST', '/api/admin/teams/:org/:team/connections', 'connection.create'],
  // Checking a connection can use its stored password: who tried which address is recorded.
  ['POST', '/api/admin/teams/:org/:team/connections/check', 'connection.check'],
  ['PATCH', '/api/admin/teams/:org/:team/connections/:name', 'connection.update'],
  ['DELETE', '/api/admin/teams/:org/:team/connections/:name', 'connection.delete'],
  ['PUT', '/api/admin/teams/:org/:team/connections/:name/access/:area', 'connection.access'],
  ['DELETE', '/api/admin/teams/:org/:team/connections/:name/access/:area', 'connection.access_clear'],
  ['POST', '/api/admin/teams/:org/:team/apps', 'app.create'],
  ['PATCH', '/api/admin/teams/:org/:team/apps/:name', 'app.update'],
  ['DELETE', '/api/admin/teams/:org/:team/apps/:name', 'app.delete'],
  ['POST', '/api/admin/teams/:org/:team/apps/:name/refresh', 'app.refresh'],
  ['PUT', '/api/admin/teams/:org/:team/apps/:name/tools/:tool', 'app.tool_class'],
  ['PUT', '/api/admin/teams/:org/:team/apps/:name/tools', 'app.tools_class'],
  ['POST', '/api/admin/teams/:org/:team/extracts', 'extract.create'],
  ['PATCH', '/api/admin/teams/:org/:team/extracts/:id', 'extract.update'],
  ['DELETE', '/api/admin/teams/:org/:team/extracts/:id', 'extract.delete'],
  ['POST', '/api/admin/teams/:org/:team/extracts/:id/run', 'extract.run'],
  ['PUT', '/api/admin/teams/:org/:team/plugins/:plugin', 'plugin.enable'],
  ['PUT', '/api/admin/teams/:org/:team/region', 'team.region'],
  ['DELETE', '/api/admin/teams/:org/:team/plugins/:plugin', 'plugin.disable'],
  ['POST', '/api/admin/teams/:org/:team/guides', 'guide.create'],
  ['PUT', '/api/admin/teams/:org/:team/guides/:name', 'guide.update'],
  ['DELETE', '/api/admin/teams/:org/:team/guides/:name', 'guide.delete'],
  ['POST', '/api/admin/teams/:org/:team/guides/import', 'guide.import'],
  // * is the rest of the path: a file's path inside its guide, slashes and all.
  ['DELETE', '/api/admin/teams/:org/:team/guides/:name/files/*', 'guide.file_delete'],
  ['DELETE', '/api/admin/teams/:org/:team/guides/:name/removed', 'guide.files_allowed'],
  ['PUT', '/api/admin/teams/:org/:team/datasets/:name/certified', 'dataset.certify'],
  ['DELETE', '/api/admin/teams/:org/:team/datasets/:name/certified', 'dataset.uncertify'],
  ['PUT', '/api/admin/teams/:org/:team/datasets/:name/cache', 'dataset.cache'],
  ['DELETE', '/api/admin/teams/:org/:team/datasets/:name', 'dataset.delete'],
  ['PATCH', '/api/admin/teams/:org/:team/datasets/:name', 'dataset.rename'],
];

/**
 * The action an administration request records, and the names in its path:
 * organization, team and the thing it acts on. Null for requests that are not
 * recorded (reading).
 */
export function adminAction(method: string, path: string): { action: string; org: string | null; team: string | null; target: string } | null {
  const parts = path
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  for (const [m, pattern, action] of ADMIN_ACTIONS) {
    if (m !== method) continue;
    const pat = pattern.split('/').filter(Boolean);
    const rest = pat[pat.length - 1] === '*';
    if (rest ? parts.length < pat.length : pat.length !== parts.length) continue;
    const values: Record<string, string> = {};
    let match = true;
    pat.forEach((seg, i) => {
      if (seg === '*') values['*'] = parts.slice(i).join('/');
      else if (seg.startsWith(':')) values[seg.slice(1)] = parts[i]!;
      else if (seg !== parts[i]) match = false;
    });
    if (!match) continue;
    const { org = null, team = null, ...named } = values;
    return { action, org, team, target: Object.values(named).join(' / ') };
  }
  return null;
}

export interface AuditRow {
  id: number;
  at: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  actor: { name: string; email: string } | null;
  team: { id: string; name: string } | null;
}

/** The newest entries first; before is an entry id, to page back. */
export async function listAudit(
  db: Db,
  input: { organizationId: string; teamId?: string | undefined; before?: number | undefined; limit?: number | undefined },
): Promise<{ entries: AuditRow[]; more: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const params: unknown[] = [input.organizationId];
  let where = 'a.organization_id = $1';
  if (input.teamId) {
    params.push(input.teamId);
    where += ` AND a.team_id = $${params.length}`;
  }
  if (input.before) {
    params.push(input.before);
    where += ` AND a.id < $${params.length}`;
  }
  params.push(limit + 1);
  const rows = await db.query<{
    id: number | string;
    created_at: Date | string;
    action: string;
    target: string;
    details: Record<string, unknown>;
    actor_name: string | null;
    actor_email: string | null;
    team_slug: string | null;
    team_name: string | null;
    org_slug: string;
  }>(
    `SELECT a.id, a.created_at, a.action, a.target, a.details, u.name AS actor_name, u.email AS actor_email,
            t.slug AS team_slug, t.name AS team_name, o.slug AS org_slug
       FROM audit_log a
       JOIN organizations o ON o.id = a.organization_id
       LEFT JOIN users u ON u.id = a.actor_id
       LEFT JOIN teams t ON t.id = a.team_id
      WHERE ${where}
      ORDER BY a.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const entries = rows.slice(0, limit).map((r) => ({
    id: Number(r.id),
    at: new Date(r.created_at).toISOString(),
    action: r.action,
    target: r.target,
    details: r.details ?? {},
    actor: r.actor_name !== null ? { name: r.actor_name, email: r.actor_email ?? '' } : null,
    team: r.team_slug ? { id: `${r.org_slug}/${r.team_slug}`, name: r.team_name ?? r.team_slug } : null,
  }));
  return { entries, more: rows.length > limit };
}
