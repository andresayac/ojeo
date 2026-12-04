import type { Db } from './db.js';
import { UserError } from './errors.js';
import { GUIDE_LIMITS, GUIDE_NAME, type GuideText } from './shared/skill.js';

/**
 * Team guides (Agent Skills format): instructions the team's leads write for
 * the assistant, such as how to investigate a kind of question, which
 * datasets hold the business rules or how the team names things. Every
 * member's assistant sees their names and descriptions and reads the full
 * text of the one that fits. Only the team's leads write them.
 */

export interface GuideSummary {
  name: string;
  description: string;
}

export interface Guide extends GuideText {
  updated_at: string;
  updated_by: string | null;
}

export async function listGuides(db: Db, teamId: string): Promise<GuideSummary[]> {
  return db.query<GuideSummary>('SELECT name, description FROM team_guides WHERE team_id = $1 ORDER BY name', [teamId]);
}

/** The guides with who changed each and when, for the team's administration. */
export async function listGuidesForAdmin(db: Db, teamId: string) {
  const rows = await db.query<{ name: string; description: string; size: number; updated_at: Date | string; updated_by: string | null }>(
    `SELECT g.name, g.description, length(g.body) AS size, g.updated_at, u.name AS updated_by
       FROM team_guides g LEFT JOIN users u ON u.id = g.updated_by
      WHERE g.team_id = $1 ORDER BY g.name`,
    [teamId],
  );
  return rows.map((r) => ({ ...r, size: Number(r.size), updated_at: new Date(r.updated_at).toISOString() }));
}

export async function readGuide(db: Db, teamId: string, name: string): Promise<Guide> {
  const rows = await db.query<{ name: string; description: string; body: string; updated_at: Date | string; updated_by: string | null }>(
    `SELECT g.name, g.description, g.body, g.updated_at, u.name AS updated_by
       FROM team_guides g LEFT JOIN users u ON u.id = g.updated_by
      WHERE g.team_id = $1 AND g.name = $2`,
    [teamId, name],
  );
  const g = rows[0];
  if (!g) {
    const all = await listGuides(db, teamId);
    throw new UserError(
      `There is no guide "${name}" in this team. Guides: ${all.map((x) => x.name).join(', ') || 'none'}.`,
      'not_found',
      'guide.not_found',
      { p1: name },
    );
  }
  return { ...g, updated_at: new Date(g.updated_at).toISOString() };
}

/**
 * Creates a guide, or changes the one named previous (renaming it when the
 * name changes). A new guide never replaces one with the same name.
 */
export async function saveGuide(db: Db, input: { teamId: string; userId: string; guide: GuideText; previous?: string | undefined }) {
  const name = input.guide.name.trim();
  const description = input.guide.description.trim();
  const body = input.guide.body.trim();
  if (!GUIDE_NAME.test(name) || name.length > GUIDE_LIMITS.name) {
    throw new UserError(
      `Invalid guide name "${name}". Use lowercase letters, digits and hyphens, up to ${GUIDE_LIMITS.name} characters, e.g. sales-drop.`,
      'invalid',
      'guide.invalid_name',
      { p1: name },
    );
  }
  if (!description || description.length > GUIDE_LIMITS.description) {
    throw new UserError(`Describe when to use the guide, in up to ${GUIDE_LIMITS.description} characters.`, 'invalid', 'guide.invalid_description', {
      p1: GUIDE_LIMITS.description,
    });
  }
  if (!body || body.length > GUIDE_LIMITS.body) {
    throw new UserError(`Write the guide's instructions, in up to ${GUIDE_LIMITS.body} characters.`, 'invalid', 'guide.invalid_body', { p1: GUIDE_LIMITS.body });
  }
  return db.transaction(async (tx) => {
    const taken = async () => (await tx.query('SELECT 1 FROM team_guides WHERE team_id = $1 AND name = $2', [input.teamId, name])).length > 0;
    if (input.previous === undefined) {
      if (await taken()) throw new UserError(`There is already a guide "${name}".`, 'invalid', 'guide.exists', { p1: name });
      const count = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM team_guides WHERE team_id = $1', [input.teamId]);
      if (Number(count[0]?.n ?? 0) >= GUIDE_LIMITS.perTeam) {
        throw new UserError(`A team can have up to ${GUIDE_LIMITS.perTeam} guides.`, 'invalid', 'guide.too_many', { p1: GUIDE_LIMITS.perTeam });
      }
      await tx.query('INSERT INTO team_guides (team_id, name, description, body, updated_by) VALUES ($1, $2, $3, $4, $5)', [
        input.teamId,
        name,
        description,
        body,
        input.userId,
      ]);
      return { name, status: 'created' as const };
    }
    if (input.previous !== name && (await taken())) throw new UserError(`There is already a guide "${name}".`, 'invalid', 'guide.exists', { p1: name });
    const changed = await tx.query(
      'UPDATE team_guides SET name = $3, description = $4, body = $5, updated_by = $6, updated_at = now() WHERE team_id = $1 AND name = $2 RETURNING name',
      [input.teamId, input.previous, name, description, body, input.userId],
    );
    if (!changed.length) throw new UserError(`There is no guide "${input.previous}" in this team.`, 'not_found', 'guide.not_found', { p1: input.previous });
    return { name, status: 'updated' as const };
  });
}

export async function deleteGuide(db: Db, teamId: string, name: string): Promise<void> {
  const rows = await db.query('DELETE FROM team_guides WHERE team_id = $1 AND name = $2 RETURNING name', [teamId, name]);
  if (!rows.length) throw new UserError(`There is no guide "${name}" in this team.`, 'not_found', 'guide.not_found', { p1: name });
}
