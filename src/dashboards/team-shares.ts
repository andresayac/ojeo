import { randomUUID } from 'node:crypto';
import { audit } from '../audit.js';
import { principalFor, type Principal } from '../auth.js';
import { UserError } from '../errors.js';
import type { McpServices } from '../mcp.js';
import { Dashboards } from './service.js';

/**
 * Dashboards shared with another team of the same organization, in one of two
 * ways that whoever shares chooses:
 *
 * - With its data: the other team's members open the published version,
 *   read-only, with its filters, downloads and detail lists, and see what the
 *   person who shared it sees, in that dashboard only. Nothing else of the
 *   team is reachable from it: not its datasets, their queries or its servers.
 * - As a template: the other team starts a dashboard of its own from it in the
 *   creation wizard, where the assistant keeps its layout and connects it to
 *   that team's data. Nothing of the first team's data goes along.
 *
 * Sharing takes the share permission (the owner, or a lead), a published
 * version that is not private, and is logged. A share stops working while
 * that is no longer so (the dashboard unpublished, made private or archived,
 * or the person who shared it gone from the team or without the permission),
 * and is revoked by anyone with the permission.
 */

export const TEAM_SHARE_MODES = ['data', 'template'] as const;
export type TeamShareMode = (typeof TEAM_SHARE_MODES)[number];

interface ShareRow {
  id: string;
  dashboard_id: string;
  team_id: string;
  mode: TeamShareMode;
  shared_by: string;
  created_at: Date | string;
  slug: string;
  title: string | null;
  source_team_id: string;
  source_team: string;
  target_team: string;
  target_ref: string;
  shared_by_name: string;
}

const SELECT = `SELECT s.id, s.dashboard_id, s.team_id, s.mode, s.shared_by, s.created_at, d.slug,
                       (SELECT v.doc->>'title' FROM dashboard_versions v WHERE v.dashboard_id = d.id AND v.version = d.published_version) AS title,
                       d.team_id AS source_team_id, st.name AS source_team, tt.name AS target_team,
                       o.slug || '/' || tt.slug AS target_ref, u.name AS shared_by_name
                  FROM dashboard_team_shares s
                  JOIN dashboards d ON d.id = s.dashboard_id
                  JOIN teams st ON st.id = d.team_id
                  JOIN teams tt ON tt.id = s.team_id
                  JOIN organizations o ON o.id = tt.organization_id
                  JOIN users u ON u.id = s.shared_by`;

const iso = (v: Date | string) => new Date(v).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const gone = () =>
  new UserError('This shared dashboard is not available: it was unshared, is no longer published, or whoever shared it can no longer share it.', 'not_found', 'team_share.gone');

/** Whether a share works now, and as whom: the person who shared it, while they still may. */
async function working(services: McpServices, r: ShareRow): Promise<{ who: Principal; dashboards: Dashboards } | null> {
  const who = await principalFor(services.db, r.shared_by, r.source_team_id);
  if (!who) return null;
  const dashboards = new Dashboards(services, who);
  const d = await dashboards.forSchedules(r.slug).catch(() => null);
  if (!d || !d.published || !d.can_manage_all || d.visibility === 'private') return null;
  return { who, dashboards };
}

export class TeamShares {
  readonly #s: McpServices;
  readonly #who: Principal;

  constructor(services: McpServices, who: Principal) {
    this.#s = services;
    this.#who = who;
  }

  // ---- the team that shares --------------------------------------------------------

  async #shareable(name: string) {
    const d = await new Dashboards(this.#s, this.#who).forSchedules(name);
    if (!d.can_manage_all) {
      throw new UserError(`Only the owner of "${name}" or a lead of the team shares it with other teams.`, 'forbidden', 'team_share.forbidden', { p1: name });
    }
    return d;
  }

  /** The other teams a dashboard is shared with, and the teams it can be shared with. For those who may share it. */
  async forDashboard(name: string) {
    const d = await this.#shareable(name);
    const rows = await this.#s.db.query<ShareRow>(`${SELECT} WHERE s.dashboard_id = $1 ORDER BY lower(tt.name)`, [d.id]);
    const teams = await this.#s.db.query<{ ref: string; name: string }>(
      `SELECT o.slug || '/' || t.slug AS ref, t.name FROM teams t JOIN organizations o ON o.id = t.organization_id
        WHERE t.organization_id = $1 AND t.id <> $2 ORDER BY lower(t.name)`,
      [this.#who.organizationId, this.#who.teamId],
    );
    const shares = [];
    for (const r of rows) {
      shares.push({ team: r.target_ref, team_name: r.target_team, mode: r.mode, shared_by: r.shared_by_name, shared_at: iso(r.created_at), working: Boolean(await working(this.#s, r)) });
    }
    return {
      // Shared only once published for the team or an area: a private dashboard is its owner's alone.
      can_share: d.published && d.visibility !== 'private',
      published: d.published,
      visibility: d.visibility,
      teams,
      shares,
    };
  }

  async #team(ref: unknown): Promise<{ id: string; ref: string; name: string }> {
    const rows =
      typeof ref === 'string' && ref.length <= 200
        ? await this.#s.db.query<{ id: string; ref: string; name: string }>(
            `SELECT t.id, o.slug || '/' || t.slug AS ref, t.name FROM teams t JOIN organizations o ON o.id = t.organization_id
              WHERE o.slug || '/' || t.slug = $1 AND t.organization_id = $2 AND t.id <> $3`,
            [ref, this.#who.organizationId, this.#who.teamId],
          )
        : [];
    if (!rows[0]) throw new UserError(`There is no other team "${String(ref)}" in this organization.`, 'invalid', 'team_share.bad_team', { p1: String(ref) });
    return rows[0];
  }

  /** Shares a dashboard with another team, or changes how: with its data or as a template. */
  async share(name: string, input: { team?: unknown; mode?: unknown }) {
    const d = await this.#shareable(name);
    if (!d.published) throw new UserError(`Publish "${name}" first: other teams see the published version.`, 'invalid', 'team_share.unpublished', { p1: name });
    if (d.visibility === 'private') {
      throw new UserError(`"${name}" is published for you only. Publish it for the team or an area before sharing it with other teams.`, 'invalid', 'team_share.private', { p1: name });
    }
    if (!(TEAM_SHARE_MODES as readonly unknown[]).includes(input.mode)) {
      throw new UserError('mode must be "data" (with this dashboard\'s data) or "template" (a copy the other team connects to its own data).', 'invalid', 'team_share.bad_mode');
    }
    const mode = input.mode as TeamShareMode;
    const team = await this.#team(input.team);
    await this.#s.db.query(
      `INSERT INTO dashboard_team_shares (id, dashboard_id, team_id, mode, shared_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dashboard_id, team_id) DO UPDATE SET mode = EXCLUDED.mode, shared_by = EXCLUDED.shared_by, created_at = now()`,
      [randomUUID(), d.id, team.id, mode, this.#who.userId],
    );
    await audit(this.#s.db, {
      organizationId: this.#who.organizationId,
      teamId: this.#who.teamId,
      actorId: this.#who.userId,
      action: 'dashboard.team_share',
      target: name,
      details: { team: team.ref, mode },
    });
    return this.forDashboard(name);
  }

  /** Stops sharing a dashboard with a team. */
  async unshare(name: string, ref: string) {
    const d = await this.#shareable(name);
    const team = await this.#team(ref);
    const removed = await this.#s.db.query('DELETE FROM dashboard_team_shares WHERE dashboard_id = $1 AND team_id = $2 RETURNING id', [d.id, team.id]);
    if (!removed.length) throw new UserError(`"${name}" is not shared with ${team.name}.`, 'not_found', 'team_share.not_shared', { p1: name, p2: team.name });
    await audit(this.#s.db, {
      organizationId: this.#who.organizationId,
      teamId: this.#who.teamId,
      actorId: this.#who.userId,
      action: 'dashboard.team_unshare',
      target: name,
      details: { team: team.ref },
    });
    return this.forDashboard(name);
  }

  // ---- the team that receives --------------------------------------------------------

  /** What other teams share with this one now, newest first. Shares that stopped working are left out. */
  async received() {
    const rows = await this.#s.db.query<ShareRow>(`${SELECT} WHERE s.team_id = $1 ORDER BY s.created_at DESC`, [this.#who.teamId]);
    const out = [];
    for (const r of rows) {
      if (!(await working(this.#s, r))) continue;
      out.push({ id: r.id, title: r.title ?? r.slug, team: r.source_team, mode: r.mode, shared_by: r.shared_by_name, shared_at: iso(r.created_at) });
    }
    return out;
  }

  async #row(id: string, mode: TeamShareMode): Promise<ShareRow> {
    if (!UUID.test(id)) throw gone();
    const rows = await this.#s.db.query<ShareRow>(`${SELECT} WHERE s.id = $1 AND s.mode = $2`, [id, mode]);
    if (!rows[0]) throw gone();
    return rows[0];
  }

  /**
   * A dashboard shared with its data, for a member of the team it is shared
   * with (whichever of their teams they are working in): its name, and the
   * dashboards as the person who shared it, whose permissions its queries run with.
   */
  async open(id: string): Promise<{ slug: string; dashboards: Dashboards; team: string }> {
    const r = await this.#row(id, 'data');
    const member = await this.#s.db.query('SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2', [r.team_id, this.#who.userId]);
    if (!member.length) throw gone();
    const w = await working(this.#s, r);
    if (!w) throw gone();
    return { slug: r.slug, dashboards: w.dashboards, team: r.source_team };
  }

  /**
   * A template shared with this team, as the assistant reads it to start a
   * dashboard of the team's own: the published page, its filters and look, and
   * for each data source what the other team's dataset holds (its description
   * and columns), not its query or its data.
   */
  async template(id: string) {
    const r = await this.#row(id, 'template');
    if (r.team_id !== this.#who.teamId) throw gone();
    const w = await working(this.#s, r);
    if (!w) throw gone();
    const doc = (await w.dashboards.get(r.slug, 'published')).doc;
    const names = [...new Set(Object.values(doc.data ?? {}).map((e) => e.dataset))];
    const datasets = new Map(
      (
        await this.#s.db.query<{ name: string; description: string; columns: { name: string; type: string }[] }>(
          'SELECT name, description, columns FROM datasets WHERE team_id = $1 AND name = ANY($2::text[])',
          [r.source_team_id, names],
        )
      ).map((x) => [x.name, x]),
    );
    return {
      id: r.id,
      title: doc.title,
      team: r.source_team,
      shared_by: r.shared_by_name,
      doc: {
        title: doc.title,
        ...(doc.description ? { description: doc.description } : {}),
        ...(doc.filters ? { filters: doc.filters } : {}),
        ...(doc.tabs ? { tabs: doc.tabs } : {}),
        ...(doc.look ? { look: doc.look } : {}),
        // What each data source held in the other team: plan this team's own to match.
        data: Object.fromEntries(
          Object.entries(doc.data ?? {}).map(([source, e]) => {
            const ds = datasets.get(e.dataset);
            return [source, { label: e.label ?? source, holds: ds?.description ?? '', columns: (ds?.columns ?? []).map((c) => ({ name: c.name, type: c.type })) }];
          }),
        ),
        html: doc.html,
      },
    };
  }
}
