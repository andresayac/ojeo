import { randomUUID } from 'node:crypto';
import type { ConnectionRow } from './admin.js';
import type { SecretBox } from './crypto.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';

/**
 * Who reads what on a connection, by area. The members of an area may query
 * a connection as a database user of their own, whose privileges and row
 * policies the database enforces (the tables and the rows they may read), or
 * not at all. Everyone else queries it with the team's credential.
 *
 * The rules live in the database, so no way of writing a query gets around
 * them: the platform only chooses the credential, for every query a person's
 * work runs (dashboards, the assistant, Claude, share links and deliveries as
 * whoever made them), and keeps their results apart in the cache.
 */

export const ACCESS_KINDS = ['own', 'none'] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];

/** The credential a person queries a connection with when it is not the team's. */
export interface PersonAccess {
  id: string;
  username: string;
  /** The password, encrypted with the server's key. */
  secret: string;
  /** Changes when the credential does, so a connector made with the old one is not used. */
  stamp: string;
}

interface AccessRow {
  id: string;
  access: AccessKind;
  username: string | null;
  secret: string | null;
  updated_at: Date | string;
  area: string;
}

/**
 * The credential this person queries the connection with: null for the
 * team's. An area with no access wins over every other; two areas with
 * different users of their own are refused rather than one chosen.
 */
export async function accessOf(db: Db, conn: Pick<ConnectionRow, 'id' | 'name'>, userId: string): Promise<PersonAccess | null> {
  const rows = await db.query<AccessRow>(
    `SELECT x.id, x.access, x.username, x.secret, x.updated_at, a.name AS area
       FROM connection_access x
       JOIN areas a ON a.id = x.area_id
       JOIN area_members m ON m.area_id = x.area_id AND m.user_id = $2
      WHERE x.connection_id = $1
      ORDER BY a.name`,
    [conn.id, userId],
  );
  if (!rows.length) return null;
  const none = rows.find((r) => r.access === 'none');
  if (none) {
    throw new UserError(`The area "${none.area}" has no access to the connection "${conn.name}". Ask a team lead.`, 'forbidden', 'connection.no_access', { p1: none.area, p2: conn.name });
  }
  if (rows.length > 1) {
    const areas = rows.map((r) => `"${r.area}"`).join(', ');
    throw new UserError(
      `You are in the areas ${areas}, each with its own database user for "${conn.name}". Ask a team lead to leave you in one of them.`,
      'forbidden',
      'connection.access_conflict',
      { p1: areas, p2: conn.name },
    );
  }
  const r = rows[0]!;
  return { id: r.id, username: r.username!, secret: r.secret!, stamp: new Date(r.updated_at).toISOString() };
}

/** Whether this person may query the connection at all (for listing it). */
export async function canQuery(db: Db, conn: Pick<ConnectionRow, 'id' | 'name'>, userId: string): Promise<boolean> {
  return accessOf(db, conn, userId).then(
    () => true,
    () => false,
  );
}

/** Every area's access to the team's connections, for its leads: never a password. */
export async function teamAccess(db: Db, teamId: string) {
  return db.query<{ connection: string; area: string; area_name: string; access: AccessKind; username: string | null }>(
    `SELECT c.name AS connection, a.slug AS area, a.name AS area_name, x.access, x.username
       FROM connection_access x
       JOIN connections c ON c.id = x.connection_id
       JOIN areas a ON a.id = x.area_id
      WHERE c.team_id = $1
      ORDER BY c.name, a.name`,
    [teamId],
  );
}

async function areaId(db: Db, teamId: string, area: string): Promise<string> {
  const [row] = await db.query<{ id: string }>('SELECT id FROM areas WHERE team_id = $1 AND slug = $2', [teamId, area]);
  if (!row) throw new UserError(`There is no area "${area}" in this team.`, 'not_found', 'area.not_found', { p1: area });
  return row.id;
}

/** Sets an area's access to a connection: a database user of its own (already checked by the caller), or none. */
export async function setAreaAccess(
  db: Db,
  box: SecretBox,
  input: { teamId: string; conn: ConnectionRow; area: string; access: AccessKind; username?: string; password?: string; by: string },
) {
  const area = await areaId(db, input.teamId, input.area);
  const own = input.access === 'own';
  if (own && (!input.username?.trim() || !input.password)) {
    throw new UserError('Give the database user of the area, and its password.', 'invalid', 'connection.access_credential');
  }
  await db.query(
    `INSERT INTO connection_access (id, connection_id, area_id, access, username, secret, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (connection_id, area_id) DO UPDATE SET
       access = EXCLUDED.access, username = EXCLUDED.username, secret = EXCLUDED.secret, updated_at = now()`,
    [randomUUID(), input.conn.id, area, input.access, own ? input.username!.trim() : null, own ? box.seal(input.password!) : null, input.by],
  );
}

/** The area queries the connection with the team's credential again. */
export async function clearAreaAccess(db: Db, input: { teamId: string; conn: ConnectionRow; area: string }) {
  const area = await areaId(db, input.teamId, input.area);
  await db.query('DELETE FROM connection_access WHERE connection_id = $1 AND area_id = $2', [input.conn.id, area]);
}
