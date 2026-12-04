import type { Db } from './db.js';
import { hashToken } from './crypto.js';
import type { Role } from './admin.js';

/** Who is acting, and in which team. Every operation runs inside one team. */
export interface Principal {
  /** Set when the request came with a personal token (MCP). */
  tokenId?: string;
  userId: string;
  email: string;
  userName: string;
  teamId: string;
  teamSlug: string;
  teamName: string;
  organizationId: string;
  organizationSlug: string;
  role: Role;
}

/**
 * Resolves a personal token to its person and team. A token stops working
 * when it is revoked or when the person leaves the team.
 */
export async function authenticate(db: Db, token: string): Promise<Principal | null> {
  if (!token.startsWith('pt_') || token.length > 200) return null;
  const rows = await db.query<{
    token_id: string;
    user_id: string;
    email: string;
    user_name: string;
    team_id: string;
    team_slug: string;
    team_name: string;
    organization_id: string;
    organization_slug: string;
    role: Role;
  }>(
    `SELECT k.id AS token_id, u.id AS user_id, u.email, u.name AS user_name,
            t.id AS team_id, t.slug AS team_slug, t.name AS team_name,
            o.id AS organization_id, o.slug AS organization_slug, m.role
       FROM api_tokens k
       JOIN users u ON u.id = k.user_id
       JOIN teams t ON t.id = k.team_id
       JOIN organizations o ON o.id = t.organization_id
       JOIN team_members m ON m.team_id = k.team_id AND m.user_id = k.user_id
      WHERE k.token_hash = $1 AND k.revoked_at IS NULL`,
    [hashToken(token)],
  );
  const r = rows[0];
  if (!r) return null;
  await db.query(
    `UPDATE api_tokens SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [r.token_id],
  );
  return {
    tokenId: r.token_id,
    userId: r.user_id,
    email: r.email,
    userName: r.user_name,
    teamId: r.team_id,
    teamSlug: r.team_slug,
    teamName: r.team_name,
    organizationId: r.organization_id,
    organizationSlug: r.organization_slug,
    role: r.role,
  };
}

/** A person acting in one of their teams, without a token: for work they started, such as a share link. Null once they left the team. */
export async function principalFor(db: Db, userId: string, teamId: string): Promise<Principal | null> {
  const rows = await db.query<{
    user_id: string;
    email: string;
    user_name: string;
    team_id: string;
    team_slug: string;
    team_name: string;
    organization_id: string;
    organization_slug: string;
    role: Role;
  }>(
    `SELECT u.id AS user_id, u.email, u.name AS user_name, t.id AS team_id, t.slug AS team_slug, t.name AS team_name,
            o.id AS organization_id, o.slug AS organization_slug, m.role
       FROM team_members m
       JOIN users u ON u.id = m.user_id
       JOIN teams t ON t.id = m.team_id
       JOIN organizations o ON o.id = t.organization_id
      WHERE m.user_id = $1 AND m.team_id = $2`,
    [userId, teamId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    userId: r.user_id,
    email: r.email,
    userName: r.user_name,
    teamId: r.team_id,
    teamSlug: r.team_slug,
    teamName: r.team_name,
    organizationId: r.organization_id,
    organizationSlug: r.organization_slug,
    role: r.role,
  };
}
