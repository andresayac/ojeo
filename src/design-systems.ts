import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { slugify } from './admin.js';
import {
  accentProblem,
  cleanDesign,
  DESIGN_CARDS,
  DESIGN_DISPLAYS,
  DESIGN_FONTS,
  DESIGN_RADII,
  DESIGN_SLUG,
  DESIGN_TABLES,
  hexColor,
  MAX_PALETTE,
  MIN_PALETTE,
  PLATFORM_SYSTEM,
  type DesignTokens,
} from './shared/design.js';

/**
 * Design systems of an organization: its admins define them, each team picks
 * one as the default of its dashboards, and a dashboard may name another (or
 * the platform's look) in its look. Systems are named by an id that does not
 * change, so renaming one keeps every dashboard that uses it.
 */

/** Systems an organization may keep: enough for brands and sub-brands, few enough to choose from. */
export const MAX_DESIGN_SYSTEMS = 30;
const MAX_NAME = 80;

export interface DesignSystem {
  id: string;
  name: string;
  tokens: DesignTokens;
  updated_at: string;
  updated_by: string | null;
  /** Teams that have it as their default. */
  teams: string[];
}

/** What a dashboard is drawn with: a system of its organization, or null for the platform's look. */
export interface ResolvedDesign {
  id: string;
  name: string;
  tokens: DesignTokens;
}

/** Tokens as a person sent them, checked: every problem is named, with what would be right. */
export function parseTokens(input: unknown): DesignTokens {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('Send the design as an object of tokens.', 'invalid', 'design.invalid');
  const v = input as Record<string, unknown>;
  const accent = hexColor(v['accent']);
  if (!accent) throw new UserError('The accent must be a color like #047857.', 'invalid', 'design.accent');
  const problem = accentProblem(accent);
  if (problem) {
    throw new UserError(
      `The accent ${accent} is too light to read as text on the page (${problem.contrast}:1; it needs 4.5:1). Pick a darker shade.`,
      'invalid',
      'design.accent_contrast',
      { p1: accent, p2: problem.contrast },
    );
  }
  const raw = Array.isArray(v['palette']) ? v['palette'] : [];
  const palette = raw.map(hexColor);
  if (raw.length < MIN_PALETTE || raw.length > MAX_PALETTE || palette.some((c) => c === null)) {
    throw new UserError(`The chart palette needs ${MIN_PALETTE} to ${MAX_PALETTE} colors like #257de0.`, 'invalid', 'design.palette', { p1: MIN_PALETTE, p2: MAX_PALETTE });
  }
  if (new Set(palette).size !== palette.length) throw new UserError('Each color of the chart palette must be different.', 'invalid', 'design.palette_repeated');
  const pick = <T extends string | number>(name: string, list: readonly T[]): T => {
    if (!list.includes(v[name] as T)) throw new UserError(`"${name}" must be one of: ${list.join(', ')}.`, 'invalid', 'design.token', { p1: name, p2: list.join(', ') });
    return v[name] as T;
  };
  return {
    accent,
    palette: palette as string[],
    font: pick('font', DESIGN_FONTS),
    display: pick('display', DESIGN_DISPLAYS),
    radius: pick('radius', DESIGN_RADII),
    cards: pick('cards', DESIGN_CARDS),
    tables: pick('tables', DESIGN_TABLES),
  };
}

function checkName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) throw new UserError('The design system needs a name.', 'invalid', 'design.name');
  if (trimmed.length > MAX_NAME) throw new UserError(`The name is too long (at most ${MAX_NAME} characters).`, 'invalid', 'name.too_long', { p1: MAX_NAME });
  return trimmed;
}

interface Row {
  id: string;
  slug: string;
  name: string;
  tokens: unknown;
  updated_at: Date | string;
  updated_by: string | null;
  teams: string[] | null;
}

const asDesign = (r: Row): DesignSystem => ({
  id: r.slug,
  name: r.name,
  tokens: cleanDesign(r.tokens)!,
  updated_at: new Date(r.updated_at).toISOString(),
  updated_by: r.updated_by,
  teams: r.teams ?? [],
});

/** The organization's design systems, by name, with who changed each last and the teams using it. */
export async function listDesignSystems(db: Db, organizationId: string): Promise<DesignSystem[]> {
  const rows = await db.query<Row>(
    `SELECT d.id, d.slug, d.name, d.tokens, d.updated_at, u.name AS updated_by,
            (SELECT array_agg(t.name ORDER BY t.name) FROM teams t WHERE t.design_system_id = d.id) AS teams
       FROM design_systems d LEFT JOIN users u ON u.id = d.updated_by
      WHERE d.organization_id = $1
      ORDER BY lower(d.name), d.slug`,
    [organizationId],
  );
  return rows.map(asDesign);
}

/**
 * Saves a design system: a new one when no id is given (its id comes from the
 * name), else the one with that id. Dashboards using it are drawn with the
 * new tokens from the next time they open.
 */
export async function saveDesignSystem(db: Db, o: { organizationId: string; userId: string; id?: string; name: unknown; tokens: unknown }): Promise<DesignSystem> {
  const name = checkName(o.name);
  const tokens = parseTokens(o.tokens);
  if (o.id !== undefined) {
    const updated = await db.query<{ slug: string }>(
      `UPDATE design_systems SET name = $3, tokens = $4::jsonb, updated_by = $5, updated_at = now()
        WHERE organization_id = $1 AND slug = $2 RETURNING slug`,
      [o.organizationId, o.id, name, JSON.stringify(tokens), o.userId],
    );
    if (!updated.length) throw new UserError(`There is no design system "${o.id}".`, 'not_found', 'design.not_found', { p1: o.id });
    return (await listDesignSystems(db, o.organizationId)).find((d) => d.id === o.id)!;
  }
  const count = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM design_systems WHERE organization_id = $1', [o.organizationId]))[0]?.n ?? 0;
  if (count >= MAX_DESIGN_SYSTEMS) {
    throw new UserError(`An organization keeps at most ${MAX_DESIGN_SYSTEMS} design systems: delete one first.`, 'invalid', 'design.too_many', { p1: MAX_DESIGN_SYSTEMS });
  }
  const taken = new Set((await db.query<{ slug: string }>('SELECT slug FROM design_systems WHERE organization_id = $1', [o.organizationId])).map((r) => r.slug));
  taken.add(PLATFORM_SYSTEM);
  const base = slugify(name, 'design').slice(0, 36).replace(/-+$/, '') || 'design';
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  await db.query(
    `INSERT INTO design_systems (id, organization_id, slug, name, tokens, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, now())`,
    [randomUUID(), o.organizationId, slug, name, JSON.stringify(tokens), o.userId],
  );
  return (await listDesignSystems(db, o.organizationId)).find((d) => d.id === slug)!;
}

/** Deletes a design system. Teams that had it as default go back to the platform's look, and so do dashboards that named it. */
export async function deleteDesignSystem(db: Db, organizationId: string, id: string): Promise<void> {
  const gone = await db.query('DELETE FROM design_systems WHERE organization_id = $1 AND slug = $2 RETURNING slug', [organizationId, id]);
  if (!gone.length) throw new UserError(`There is no design system "${id}".`, 'not_found', 'design.not_found', { p1: id });
}

/** The default design system of a team: its id, or null for the platform's look. */
export async function teamDesignSystem(db: Db, teamId: string): Promise<string | null> {
  const rows = await db.query<{ slug: string | null }>('SELECT d.slug FROM teams t LEFT JOIN design_systems d ON d.id = t.design_system_id WHERE t.id = $1', [teamId]);
  return rows[0]?.slug ?? null;
}

/** Sets a team's default design system, one of its organization's, or none (null). */
export async function setTeamDesignSystem(db: Db, team: { id: string; organizationId: string }, id: string | null): Promise<string | null> {
  if (id === null) {
    await db.query('UPDATE teams SET design_system_id = NULL WHERE id = $1', [team.id]);
    return null;
  }
  const found = await db.query<{ id: string }>('SELECT id FROM design_systems WHERE organization_id = $1 AND slug = $2', [team.organizationId, id]);
  if (!found.length) throw new UserError(`There is no design system "${id}".`, 'not_found', 'design.not_found', { p1: id });
  await db.query('UPDATE teams SET design_system_id = $2 WHERE id = $1', [team.id, found[0]!.id]);
  return id;
}

/** The design systems a team's dashboards can pick: its organization's, with the team's default. */
export async function teamDesignChoices(db: Db, teamId: string): Promise<{ default: string | null; systems: { id: string; name: string; tokens: DesignTokens }[] }> {
  const rows = await db.query<{ slug: string; name: string; tokens: unknown; is_default: boolean }>(
    `SELECT d.slug, d.name, d.tokens, d.id = t.design_system_id AS is_default
       FROM teams t JOIN design_systems d ON d.organization_id = t.organization_id
      WHERE t.id = $1
      ORDER BY lower(d.name), d.slug`,
    [teamId],
  );
  return {
    default: rows.find((r) => r.is_default)?.slug ?? null,
    systems: rows.map((r) => ({ id: r.slug, name: r.name, tokens: cleanDesign(r.tokens)! })),
  };
}

/**
 * What a team's dashboard is drawn with. The design its look names, when the
 * organization still has it; "platform" for the platform's own look; else the
 * team's default; else none (null), the platform's look.
 */
export async function resolveDesign(db: Db, teamId: string, design: string | undefined): Promise<ResolvedDesign | null> {
  if (design === PLATFORM_SYSTEM) return null;
  const named = design && DESIGN_SLUG.test(design) ? design : null;
  const rows = await db.query<{ slug: string; name: string; tokens: unknown; named: boolean }>(
    `SELECT d.slug, d.name, d.tokens, d.slug = $2 AS named
       FROM teams t JOIN design_systems d ON d.organization_id = t.organization_id
      WHERE t.id = $1 AND (d.slug = $2 OR d.id = t.design_system_id)`,
    [teamId, named],
  );
  const row = rows.find((r) => r.named) ?? rows[0];
  return row ? { id: row.slug, name: row.name, tokens: cleanDesign(row.tokens)! } : null;
}
