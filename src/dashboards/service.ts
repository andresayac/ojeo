import { randomUUID } from 'node:crypto';
import type { Role } from '../admin.js';
import type { Principal } from '../auth.js';
import type { Db } from '../db.js';
import { resolveDesign, type ResolvedDesign } from '../design-systems.js';
import { UserError } from '../errors.js';
import type { ComponentSpec, PluginRegistry } from '../plugins.js';
import type { ServerPlugins } from '../server-plugins.js';
import { TeamComponents, type DrawMode } from '../team-components.js';
import { PLATFORM_SYSTEM } from '../shared/design.js';
import { DATE_PRESETS, DATE_RANGE_FIELDS, isIsoDate, resolveDateRange, todayIn, type DatePreset, type DateRange } from '../shared/template.js';
import { pinOf, teamRegion, Workspace, type DatasetPins, type Region, type Services } from '../workspace.js';
import { applyTouchEdit, lookWithoutDefaults, type TouchEdit } from './touch.js';
import { layoutOf } from './layout.js';
import { bundleFiles, bundleInfo, type PageFile } from '../pages.js';
import { diffDashboards, diffParsed, parseVersion, type BlockChanges } from './diff.js';
import { edits, seesPublished, type AccessFacts, type EditPolicy, type Visibility } from './access.js';

/** Two JSON values are the same, whatever the order of their keys (the database may reorder them). */
function sameJson(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** A detail list's input for a list parameter: its values one per line, none when empty; numbers for float[]. */
export function listInput(value: string, type: string): unknown[] {
  const items = value
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
  return type === 'float[]' ? items.map((v) => (Number.isFinite(Number(v)) ? Number(v) : v)) : items;
}

/** PostgreSQL refused a row because one with the same key exists (SQLSTATE 23505). */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

function nameTaken(name: string): UserError {
  return new UserError(`The name "${name}" is already used in this team. Choose another one.`, 'invalid', 'dashboard.name_taken', { p1: name });
}

/** An entry of a page's data sources or detail lists by a name from a request: its own entries only, never Object's. */
function ownEntry<T>(record: Record<string, T> | undefined, name: string): T | undefined {
  return record && Object.hasOwn(record, name) ? record[name] : undefined;
}
import {
  dependentFilters,
  PARAM_FILTER_REF,
  sourcesForTab,
  splitBlocks,
  validateDashboard,
  type DashboardDoc,
  type ValidationContext,
  type ValidationResult,
} from './validate.js';

/** What a template is good for, as its gallery card says it. */
export const MAX_TEMPLATE_NOTE = 300;

/** Rows a detail list shows at most (the most relevant first, as the dataset orders them). */
export const DRILL_ROW_LIMIT = 1_000;

/**
 * Pins a version of a dashboard ($1, $2) to the latest version of every
 * dataset its data sources and detail lists read. A published version runs
 * those until it is published again. Migration 19 holds the same rule.
 */
const PIN_DATASETS = `
UPDATE dashboard_versions v
   SET dataset_pins = COALESCE((
     SELECT jsonb_object_agg(ds.name, jsonb_build_object('id', ds.id, 'version', ds.version))
       FROM datasets ds
      WHERE ds.team_id = d.team_id
        AND (EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(v.doc->'data') = 'object' THEN v.doc->'data' ELSE '{}'::jsonb END) e
                      WHERE e.value->>'dataset' = ds.name)
          OR EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(v.doc->'drill') = 'object' THEN v.doc->'drill' ELSE '{}'::jsonb END) e
                      WHERE e.value->>'dataset' = ds.name))
   ), '{}'::jsonb)
  FROM dashboards d
 WHERE d.id = $1 AND v.dashboard_id = d.id AND v.version = $2`;

/**
 * Adds to a published version's pins the datasets its datasets are built on,
 * however far down, at their latest versions: a change to a base's rules
 * reaches it, like any other change, when it is published again.
 */
async function pinBases(db: Db, dashboardId: string, version: number) {
  const [row] = await db.query<{ pins: DatasetPins | null; team_id: string }>(
    'SELECT v.dataset_pins AS pins, d.team_id FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE v.dashboard_id = $1 AND v.version = $2',
    [dashboardId, version],
  );
  if (!row?.pins) return;
  const pins: DatasetPins = { ...row.pins };
  let todo = Object.values(pins);
  let added = false;
  while (todo.length) {
    const found = await db.query<{ name: string; id: string; version: number }>(
      `SELECT DISTINCT b.name, b.id, b.version
         FROM dataset_versions dv
         CROSS JOIN LATERAL unnest(dv.bases) AS base(name)
         JOIN datasets b ON b.team_id = $1 AND b.name = base.name
        WHERE (dv.dataset_id::text || ':' || dv.version) = ANY($2::text[])`,
      [row.team_id, todo.map((p) => `${p.id}:${p.version}`)],
    );
    todo = [];
    for (const f of found) {
      if (Object.hasOwn(pins, f.name)) continue;
      pins[f.name] = { id: f.id, version: f.version };
      todo.push(pins[f.name]!);
      added = true;
    }
  }
  if (added) await db.query('UPDATE dashboard_versions SET dataset_pins = $3 WHERE dashboard_id = $1 AND version = $2', [dashboardId, version, JSON.stringify(pins)]);
}

/**
 * Dashboards of the active team: listing, drafts and versions, block edits,
 * publishing and loading their data with the viewer's permissions.
 * Called by the MCP tools and by the web API.
 */

export interface PlatformServices extends Services {
  plugins: PluginRegistry;
  /** Plugin code that runs in the server: its formats to download data in. */
  serverPlugins?: ServerPlugins | undefined;
  /** Where plugins come from, for the installation admin's gallery; absent where it is not managed (tests). */
  pluginSetup?: PluginSetup | undefined;
  timeZone: string;
}

/** Who a published dashboard is for (private, area, team) and who edits it (role, listed): see dashboards/access.ts. */
export type { EditPolicy, Visibility } from './access.js';

/** The platform's plugins folder, the folder of those installed from a gallery, the gallery, and whose server code runs. */
export interface PluginSetup {
  shippedDir: string;
  installedDir: string;
  gallery: string | null;
  serverPlugins: string[];
}
export type FilterValues = Record<string, string | string[] | undefined>;
/** A filter's value for a request: a date range's dates, a list's choices, or the text searched ('' for none). */
export type FilterState = DateRange | string[] | string;
/** Longest text a search filter passes on. */
export const MAX_SEARCH = 200;
export type VersionKind = 'draft' | 'published';
/** A version to show: the draft, the published one, or an earlier one by number (editors only). */
export type VersionRef = VersionKind | number;
/** Who saved a version: an assistant through MCP, a person in the web app, or the web app's assistant. */
export type VersionSource = 'mcp' | 'web' | 'ai';

interface DashboardRow {
  id: string;
  team_id: string;
  slug: string;
  title: string;
  owner_id: string;
  owner_name: string;
  visibility: Visibility;
  draft_version: number;
  published_version: number | null;
  area_slug: string | null;
  area_name: string | null;
  updated_at: Date | string;
  archived_at: Date | string | null;
  archived_by_name: string | null;
  /** The owner is no longer a member of the team. */
  owner_gone: boolean;
  edit_policy: EditPolicy;
  /** The person asking is a member of the dashboard's area. */
  in_area: boolean;
  /** What the person asking was granted on this dashboard, if anything. */
  my_access: 'view' | 'edit' | null;
  /** Offered as a template of the team: when, by whom, and what for. */
  template_at: Date | string | null;
  template_by_name: string | null;
  template_note: string | null;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Dashboards with what the person asking (the parameter `user`, such as $3) may do with each. */
const selectFor = (user: string) => `SELECT d.id, d.team_id, d.slug, d.title, d.owner_id, u.name AS owner_name, d.visibility,
                       d.draft_version, d.published_version, a.slug AS area_slug, a.name AS area_name, d.updated_at,
                       d.archived_at, au.name AS archived_by_name, d.edit_policy,
                       d.template_at, tu.name AS template_by_name, d.template_note,
                       NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = d.team_id AND m.user_id = d.owner_id) AS owner_gone,
                       EXISTS (SELECT 1 FROM area_members am WHERE am.area_id = d.area_id AND am.user_id = ${user}) AS in_area,
                       (SELECT CASE WHEN g.can_edit THEN 'edit' ELSE 'view' END FROM dashboard_access g
                         WHERE g.dashboard_id = d.id AND g.user_id = ${user}) AS my_access
                  FROM dashboards d
                  JOIN users u ON u.id = d.owner_id
                  LEFT JOIN areas a ON a.id = d.area_id
                  LEFT JOIN users au ON au.id = d.archived_by
                  LEFT JOIN users tu ON tu.id = d.template_by`;

/** Data kept this long or less is live: a page showing it reads it again by itself. */
export const LIVE_SECONDS = 60;
/** A live page reads its data at most this often. */
export const MIN_REFRESH_SECONDS = 10;

export class Dashboards {
  readonly #s: PlatformServices;
  readonly #who: Principal;
  readonly #ws: Workspace;

  constructor(services: PlatformServices, who: Principal) {
    this.#s = services;
    this.#who = who;
    this.#ws = new Workspace(services, who);
  }

  // ---- permissions ---------------------------------------------------------

  #isOwner(d: DashboardRow) {
    return d.owner_id === this.#who.userId;
  }

  /**
   * Editing the draft: its owner; a person granted edit, whatever their role;
   * a lead, for a team or area dashboard; an editor, for a team dashboard or
   * one of their area's, unless editing is only for the people listed.
   * (The same rule in SQL: EDITABLE_SQL in dashboards/access.ts.)
   */
  canEdit(d: DashboardRow): boolean {
    return edits(this.#facts(d));
  }

  /** What decides the person asking's access to a dashboard. */
  #facts(d: DashboardRow): AccessFacts {
    return { visibility: d.visibility, edit_policy: d.edit_policy, owner: this.#isOwner(d), role: this.#who.role, in_area: d.in_area, grant: d.my_access };
  }

  /**
   * Changing who sees and edits it: its owner, or a lead of the team for a team
   * or area dashboard or one whose owner left. A lead given access to someone's
   * private dashboard does not get to widen it.
   */
  canShare(d: DashboardRow): boolean {
    return this.#isOwner(d) || (this.#who.role === 'lead' && d.visibility !== 'private') || this.#ownerLeft(d);
  }

  /**
   * A lead looks after the dashboards of someone who left the team: a private
   * one would otherwise be out of everyone's reach.
   */
  #ownerLeft(d: DashboardRow): boolean {
    return d.owner_gone && this.#who.role === 'lead';
  }

  /** Archiving and restoring: whoever can edit it, or a lead when its owner left the team. */
  canManage(d: DashboardRow): boolean {
    return this.canEdit(d) || this.#ownerLeft(d);
  }

  canView(d: DashboardRow, kind: VersionKind): boolean {
    // An archived dashboard is only seen by those who can restore it.
    if (d.archived_at !== null) return this.canManage(d);
    if (kind === 'published') return d.published_version !== null && (seesPublished(this.#facts(d)) || this.#ownerLeft(d));
    return this.canManage(d);
  }

  /** Deleting for good: the owner, or a lead of the team for a team or area dashboard or one whose owner left. */
  canDelete(d: DashboardRow): boolean {
    return this.#isOwner(d) || (d.visibility !== 'private' && this.#who.role === 'lead') || this.#ownerLeft(d);
  }

  #assertActive(d: DashboardRow) {
    if (d.archived_at !== null) {
      throw new UserError(`"${d.slug}" is archived. Restore it in the web app before changing it.`, 'invalid', 'dashboard.archived', { p1: d.slug });
    }
  }

  /**
   * Publishing for an audience: private only by its owner; for its area (it
   * needs one) or the team, by an editor or lead who can edit it. A viewer
   * granted edit saves drafts, but does not widen who sees it.
   */
  canPublish(d: DashboardRow, visibility: Visibility): boolean {
    if (!this.canEdit(d)) return false;
    if (visibility === 'private') return this.#isOwner(d);
    if (visibility === 'area' && !d.area_slug) return false;
    return this.#who.role !== 'viewer';
  }

  // ---- reading ---------------------------------------------------------------

  async #enabledPlugins(): Promise<string[]> {
    const rows = await this.#s.db.query<{ plugin: string }>('SELECT plugin FROM team_plugins WHERE team_id = $1', [this.#who.teamId]);
    return rows.map((r) => r.plugin);
  }

  /** The team's own components (pt-x-…), as drafts draw them: the newest version of each. */
  get #own(): TeamComponents {
    return new TeamComponents(this.#s.db, this.#who.teamId);
  }

  /** The components this team's pages can use: its plugins' and its own (the newest version, as drafts have them). */
  async #componentMap(enabled?: string[]): Promise<Map<string, ComponentSpec & { plugin: string }>> {
    const map = this.#s.plugins.components(enabled ?? (await this.#enabledPlugins()));
    for (const spec of await this.#own.specs('draft')) if (!map.has(spec.tag)) map.set(spec.tag, spec);
    return map;
  }

  async components() {
    return [...(await this.#componentMap()).values()];
  }

  /** Plugin scripts the dashboard frame must load for this team. */
  async pluginScripts(): Promise<string[]> {
    return this.#s.plugins.scriptsFor(await this.#enabledPlugins());
  }

  /**
   * The script of the team's own components for the frame of a page of this
   * kind, by its address and hash: a draft draws the newest versions, a
   * published page the approved ones. Null when the team has none.
   */
  async ownComponents(kind: 'draft' | 'published' | 'history', address: string): Promise<{ src: string; sha256: string } | null> {
    const bundle = await this.#own.bundle(kind === 'published' ? 'published' : 'draft');
    return bundle ? { src: address.replace('{mode}', kind === 'published' ? 'published' : 'draft'), sha256: bundle.sha256 } : null;
  }

  /** The text of that script, for the frame (by its parent page) or for the server's browser. */
  async ownComponentsCode(mode: DrawMode): Promise<string | null> {
    return (await this.#own.bundle(mode))?.code ?? null;
  }

  async context(): Promise<ValidationContext> {
    const [datasets, enabled] = await Promise.all([this.#ws.datasetInfo(), this.#enabledPlugins()]);
    return { datasets, components: await this.#componentMap(enabled) };
  }

  async #find(slug: string): Promise<DashboardRow | undefined> {
    const rows = await this.#s.db.query<DashboardRow>(`${selectFor('$3')} WHERE d.team_id = $1 AND d.slug = $2`, [this.#who.teamId, slug, this.#who.userId]);
    return rows[0];
  }

  /** A dashboard the caller may see. Others in the team look exactly like missing ones. */
  async #visible(slug: string): Promise<DashboardRow> {
    const d = await this.#find(slug);
    if (!d || !(this.canView(d, 'published') || this.canView(d, 'draft'))) {
      throw new UserError(`There is no dashboard "${slug}" that you can see in this team. Use list_dashboards.`, 'not_found', 'dashboard.not_found', { p1: slug });
    }
    return d;
  }

  /** title: the dashboards table keeps the draft's; people who cannot see the draft get the published one's. */
  #summary(d: DashboardRow, title = d.title) {
    return {
      name: d.slug,
      title,
      owner: d.owner_name,
      mine: this.#isOwner(d),
      visibility: d.visibility,
      edit_policy: d.edit_policy,
      area: d.area_slug ? { id: d.area_slug, name: d.area_name } : null,
      published: d.published_version !== null,
      unpublished_changes: d.published_version === null || d.draft_version > d.published_version,
      draft_version: d.draft_version,
      published_version: d.published_version,
      can_edit: this.canEdit(d),
      can_manage: this.canManage(d),
      can_delete: this.canDelete(d),
      can_share: this.canShare(d),
      updated_at: new Date(d.updated_at).toISOString(),
      archived: d.archived_at !== null,
      archived_at: d.archived_at ? new Date(d.archived_at).toISOString() : null,
      archived_by: d.archived_by_name,
      // Offered as a template, while it is published for the team or an area: those who see it may start from it.
      template:
        d.template_at !== null && d.published_version !== null && d.visibility !== 'private'
          ? { note: d.template_note ?? '', by: d.template_by_name, at: new Date(d.template_at).toISOString() }
          : null,
    };
  }

  /**
   * Offers a dashboard as a template of the team, with what it is good for, or
   * stops offering it (note null). Its owner or a team lead; it must be
   * published for the team or an area, so whoever is offered it can see it.
   */
  async setTemplate(slug: string, note: string | null) {
    const d = await this.#visible(slug);
    if (!this.canShare(d)) throw new UserError(`You cannot offer "${slug}" as a template.`, 'forbidden', 'dashboard.cannot_template', { p1: slug });
    if (note === null) {
      await this.#s.db.query('UPDATE dashboards SET template_at = NULL, template_by = NULL, template_note = NULL WHERE id = $1', [d.id]);
      return { name: d.slug, title: d.title, note: null };
    }
    if (d.archived_at !== null || d.published_version === null || d.visibility === 'private') {
      throw new UserError(`Publish "${slug}" for the team or an area first: a template is offered to those who see it.`, 'invalid', 'dashboard.template_unpublished', { p1: slug });
    }
    const text = note.replace(/\s+/g, ' ').trim();
    if (text.length > MAX_TEMPLATE_NOTE) {
      throw new UserError(`Say what it is good for in up to ${MAX_TEMPLATE_NOTE} characters.`, 'invalid', 'dashboard.template_note', { p1: MAX_TEMPLATE_NOTE });
    }
    await this.#s.db.query('UPDATE dashboards SET template_at = now(), template_by = $2, template_note = $3 WHERE id = $1', [d.id, this.#who.userId, text]);
    return { name: d.slug, title: d.title, note: text };
  }

  /**
   * The team's templates this person may start from, newest first: each one's
   * published title, what it is good for, who offered it, and the shape of its
   * page (no data).
   */
  async templates() {
    const { dashboards } = await this.list({ scope: 'all' });
    const out = [];
    for (const d of dashboards.filter((x) => x.template)) {
      const page = await this.get(d.name, 'published').catch(() => null);
      if (!page) continue;
      out.push({
        name: d.name,
        title: page.doc.title,
        description: page.doc.description ?? null,
        note: d.template!.note,
        by: d.template!.by,
        at: d.template!.at,
        area: d.area,
        layout: layoutOf(page.doc.html, page.doc.tabs),
      });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  /**
   * mine: dashboards I own. team: dashboards published for the team.
   * shared: dashboards of others that someone gave me access to.
   * archived: archived dashboards I can restore; every other list leaves them out.
   */
  async list(input: { scope?: 'mine' | 'team' | 'shared' | 'all' | 'archived'; query?: string; area?: string } = {}) {
    const scope = input.scope ?? 'all';
    const where = ['d.team_id = $1', scope === 'archived' ? 'd.archived_at IS NOT NULL' : 'd.archived_at IS NULL'];
    const params: unknown[] = [this.#who.teamId];
    if (scope === 'mine') {
      params.push(this.#who.userId);
      where.push(`d.owner_id = $${params.length}`);
    } else if (scope === 'team') {
      // The team's: published for the team or for an area (those outside the area are left out below).
      where.push(`d.visibility IN ('team', 'area') AND d.published_version IS NOT NULL`);
    }
    const needle = input.query?.trim().toLowerCase();
    if (needle) {
      params.push(`%${needle}%`);
      const n = `$${params.length}`;
      // The draft's title for those who see the draft, the published one's for the others (checked below).
      where.push(
        `(lower(d.title) LIKE ${n} OR d.slug LIKE ${n} OR EXISTS (SELECT 1 FROM dashboard_versions pv
           WHERE pv.dashboard_id = d.id AND pv.version = d.published_version AND lower(pv.doc->>'title') LIKE ${n}))`,
      );
    }
    if (input.area) {
      params.push(input.area);
      where.push(`a.slug = $${params.length}`);
    }
    // The person asking: whether they are in each dashboard's area, and what they were granted.
    params.push(this.#who.userId);
    const user = `$${params.length}`;
    if (scope === 'shared') {
      where.push(`d.owner_id <> ${user} AND EXISTS (SELECT 1 FROM dashboard_access g WHERE g.dashboard_id = d.id AND g.user_id = ${user})`);
    }
    const rows = (await this.#s.db.query<DashboardRow>(`${selectFor(user)} WHERE ${where.join(' AND ')} ORDER BY d.updated_at DESC`, params)).filter(
      (d) => this.canView(d, 'published') || this.canView(d, 'draft'),
    );
    // Someone who only sees the published version gets its title, not the draft's.
    const published = rows.filter((d) => !this.canView(d, 'draft') && d.published_version !== d.draft_version);
    const titles = new Map<string, string>();
    if (published.length) {
      const r = await this.#s.db.query<{ id: string; title: string }>(
        `SELECT d.id, v.doc->>'title' AS title
           FROM dashboards d JOIN dashboard_versions v ON v.dashboard_id = d.id AND v.version = d.published_version
          WHERE d.team_id = $1 AND d.id = ANY($2::uuid[])`,
        [this.#who.teamId, published.map((d) => d.id)],
      );
      for (const t of r) titles.set(t.id, t.title);
    }
    const shown = rows.map((d) => this.#summary(d, titles.get(d.id) ?? d.title));
    return {
      dashboards: needle ? shown.filter((s) => s.title.toLowerCase().includes(needle) || s.name.includes(needle)) : shown,
    };
  }

  async get(slug: string, ref?: VersionRef) {
    return (await this.#load(slug, ref)).dashboard;
  }

  /**
   * A version of a dashboard, and for the published one the dataset versions
   * it was published with (pins). Drafts and earlier versions read the latest
   * version of each dataset (pins: null).
   */
  async #load(slug: string, ref?: VersionRef) {
    const d = await this.#visible(slug);
    let chosen: VersionKind | 'history';
    let version: number;
    if (typeof ref === 'number') {
      // Earlier versions are part of the history, which only editors see.
      if (!this.canEdit(d) || !Number.isInteger(ref) || ref < 1 || ref > d.draft_version) {
        throw new UserError(`"${slug}" has no version ${ref} that you can see.`, 'not_found', 'dashboard.no_version', { p1: slug, p2: ref });
      }
      version = ref;
      chosen = ref === d.draft_version ? 'draft' : 'history';
    } else {
      const kind: VersionKind = ref ?? (this.canView(d, 'published') ? 'published' : 'draft');
      if (!this.canView(d, kind)) {
        throw new UserError(
          kind === 'published' ? `Dashboard "${slug}" has not been published yet.` : `You cannot see the draft of "${slug}".`,
          'not_found',
        );
      }
      chosen = kind;
      version = kind === 'published' ? d.published_version! : d.draft_version;
    }
    const rows = await this.#s.db.query<{ doc: DashboardDoc; created_at: Date | string; author: string | null; dataset_pins: DatasetPins | null }>(
      `SELECT v.doc, v.created_at, u.name AS author, v.dataset_pins
         FROM dashboard_versions v LEFT JOIN users u ON u.id = v.author_id
        WHERE v.dashboard_id = $1 AND v.version = $2`,
      [d.id, version],
    );
    const v = rows[0]!;
    return {
      dashboard: {
        // Someone who cannot see the draft gets the title of the version they see.
        ...this.#summary(d, this.canView(d, 'draft') ? d.title : v.doc.title),
        version: { kind: chosen, number: version, author: v.author, saved_at: new Date(v.created_at).toISOString() },
        can_publish_team: this.canPublish(d, 'team'),
        can_publish_area: this.canPublish(d, 'area'),
        can_publish_private: this.canPublish(d, 'private'),
        doc: v.doc,
      },
      // A published version without pins (none was recorded) reads the latest versions.
      pins: chosen === 'published' ? v.dataset_pins : null,
    };
  }

  async validate(doc: unknown): Promise<ValidationResult> {
    return validateDashboard(doc, await this.context());
  }

  #invalid(result: ValidationResult): UserError {
    return new UserError(
      `The dashboard was not saved because it has ${result.errors.length} problem(s):\n- ${result.errors.join('\n- ')}`,
    );
  }

  async #areaId(area: string | undefined): Promise<string | null | undefined> {
    if (area === undefined) return undefined;
    if (area === '') return null;
    const rows = await this.#s.db.query<{ id: string }>('SELECT id FROM areas WHERE team_id = $1 AND slug = $2', [this.#who.teamId, area]);
    if (!rows[0]) {
      const all = await this.#s.db.query<{ slug: string }>('SELECT slug FROM areas WHERE team_id = $1 ORDER BY slug', [this.#who.teamId]);
      throw new UserError(`There is no area "${area}" in this team. Areas: ${all.map((a) => a.slug).join(', ') || 'none'}.`);
    }
    return rows[0].id;
  }

  /**
   * Saves a new draft version, creating the dashboard if needed. Drafts are
   * never published by this call.
   *
   * baseVersion is the draft version the caller read. When given (or required,
   * with null) and the dashboard exists, nothing is saved if a newer draft
   * appeared since: the caller would overwrite changes it never saw. The check
   * and the write happen on the locked dashboard row, so two saves on the same
   * base cannot both succeed.
   */
  async save(input: { name: string; doc: unknown; area?: string | undefined; source: VersionSource; baseVersion?: number | null | undefined }) {
    if (!SLUG.test(input.name) || input.name.length > 60) {
      throw new UserError(`Invalid dashboard name "${input.name}". Use lowercase letters, digits and hyphens, e.g. lead-funnel.`);
    }
    const result = await this.validate(input.doc);
    if (!result.ok || !result.doc) throw this.#invalid(result);
    const doc = result.doc;
    // A page made outside: its files must be this team's.
    if (doc.page && !(await bundleInfo(this.#s.db, doc.page.bundle, this.#who.teamId))) {
      throw new UserError(
        `page.bundle "${doc.page.bundle}" is not a page of this team. Upload the page's files with save_page.`,
        'invalid',
        'page.not_found',
      );
    }
    const areaId = await this.#areaId(input.area);
    const existing = await this.#find(input.name);
    if (existing && !this.canEdit(existing)) {
      throw new UserError(`The name "${input.name}" is already used in this team by a dashboard you cannot edit. Choose another name.`, 'forbidden');
    }
    if (existing) this.#assertActive(existing);
    // A first check before any work; the one that counts is made on the locked row below.
    if (existing && input.baseVersion !== undefined) this.#checkBase(existing.slug, existing.draft_version, input.baseVersion);
    // The latest draft when the save started: what the new version is compared with.
    let previous: DashboardDoc | undefined;
    if (existing) {
      // The same page as the draft the caller started from: no new version, so the history only lists real changes.
      const latest = await this.#s.db.query<{ doc: DashboardDoc }>('SELECT doc FROM dashboard_versions WHERE dashboard_id = $1 AND version = $2', [
        existing.id,
        existing.draft_version,
      ]);
      previous = latest[0]?.doc;
      if (latest[0] && sameJson(latest[0].doc, doc)) {
        if (areaId !== undefined) await this.#s.db.query('UPDATE dashboards SET area_id = $2, updated_at = now() WHERE id = $1', [existing.id, areaId]);
        return {
          name: input.name,
          status: 'unchanged' as const,
          version: existing.draft_version,
          message: 'The draft already looks like this: nothing was saved.',
          blocks: result.blocks,
          warnings: result.warnings,
        };
      }
    }
    let saved: { status: 'created' | 'updated'; version: number };
    try {
      saved = await this.#s.db.transaction(async (tx) => {
        if (!existing) {
          const id = randomUUID();
          await tx.query(
            `INSERT INTO dashboards (id, team_id, area_id, slug, title, owner_id, draft_version)
             VALUES ($1, $2, $3, $4, $5, $6, 1)`,
            [id, this.#who.teamId, areaId ?? null, input.name, doc.title, this.#who.userId],
          );
          await tx.query(
            'INSERT INTO dashboard_versions (dashboard_id, version, doc, author_id, source, changes) VALUES ($1, 1, $2, $3, $4, $5)',
            [id, JSON.stringify(doc), this.#who.userId, input.source, JSON.stringify(diffDashboards(null, doc))],
          );
          return { status: 'created' as const, version: 1 };
        }
        // The row stays locked until the new version is written: the base is compared with what is there now.
        const locked = await tx.query<{ draft_version: number; archived_at: Date | string | null }>(
          'SELECT draft_version, archived_at FROM dashboards WHERE id = $1 FOR UPDATE',
          [existing.id],
        );
        const row = locked[0];
        if (!row) {
          throw new UserError(`There is no dashboard "${input.name}" that you can see in this team. Use list_dashboards.`, 'not_found', 'dashboard.not_found', { p1: input.name });
        }
        if (row.archived_at !== null) this.#assertActive({ ...existing, archived_at: row.archived_at });
        if (typeof input.baseVersion === 'number') this.#checkBase(existing.slug, row.draft_version, input.baseVersion);
        const next = row.draft_version + 1;
        // What it changed from the version before it, stored so the history does not read every page.
        // Someone may have saved since this save read the draft (without a base): then that version is the one before.
        const before =
          row.draft_version === existing.draft_version && previous
            ? previous
            : (await tx.query<{ doc: DashboardDoc }>('SELECT doc FROM dashboard_versions WHERE dashboard_id = $1 AND version = $2', [existing.id, row.draft_version]))[0]?.doc;
        await tx.query(
          'INSERT INTO dashboard_versions (dashboard_id, version, doc, author_id, source, changes) VALUES ($1, $2, $3, $4, $5, $6)',
          [existing.id, next, JSON.stringify(doc), this.#who.userId, input.source, JSON.stringify(diffDashboards(before ?? null, doc))],
        );
        await tx.query(
          `UPDATE dashboards SET draft_version = $2, title = $3, updated_at = now()${areaId !== undefined ? ', area_id = $4' : ''} WHERE id = $1`,
          areaId !== undefined ? [existing.id, next, doc.title, areaId] : [existing.id, next, doc.title],
        );
        return { status: 'updated' as const, version: next };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Someone else wrote first: another version with the same number, or another dashboard with this name.
      if (!existing) throw nameTaken(input.name);
      const now = await this.#find(input.name);
      throw this.#stale(input.name, now?.draft_version ?? existing.draft_version, typeof input.baseVersion === 'number' ? input.baseVersion : existing.draft_version);
    }
    return { name: input.name, ...saved, blocks: result.blocks, warnings: result.warnings };
  }

  /** Replaces, inserts or removes one block of the latest draft and saves it as a new draft. */
  /** The latest draft, for a change; the named block's place in it. */
  /** The latest draft of a dashboard the caller can edit. */
  async #latestDraft(name: string) {
    return this.get(name, 'draft').catch(async (err: unknown) => {
      const d = await this.#find(name);
      // Saying "you cannot edit it" only about a dashboard the person can see: a private one stays unseen.
      if (d && !this.canEdit(d) && this.canView(d, 'published')) {
        throw new UserError(`You cannot edit "${name}".`, 'forbidden', 'dashboard.cannot_edit', { p1: name });
      }
      throw err;
    });
  }

  async #draftBlock(name: string, block: string, baseVersion: number | null | undefined) {
    const current = await this.#latestDraft(name);
    if (baseVersion !== undefined) this.#checkBase(name, current.version.number, baseVersion);
    const blocks = splitBlocks(current.doc.html);
    const target = blocks.find((b) => b.name === block);
    if (!target) {
      throw new UserError(`There is no block "${block}" in "${name}". Blocks: ${blocks.map((b) => `"${b.name}"`).join(', ')}.`);
    }
    return { current, target };
  }

  /** Data sources after adding or replacing some by name; null removes one. */
  #mergeData(data: DashboardDoc['data'], changes: Record<string, Record<string, unknown> | null> | undefined): DashboardDoc['data'] {
    if (!changes) return data;
    // Without a prototype, a name such as "__proto__" is a key like any other.
    const merged: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, data ?? {});
    for (const [source, entry] of Object.entries(changes)) {
      if (entry === null) delete merged[source];
      else merged[source] = entry;
    }
    return merged as DashboardDoc['data'];
  }

  async editBlock(input: {
    name: string;
    action: 'replace' | 'insert_after' | 'insert_before' | 'remove';
    block: string;
    html?: string;
    /** Data sources to add or replace by name in the same draft; null removes one. */
    data?: Record<string, Record<string, unknown> | null>;
    source: VersionSource;
    baseVersion?: number | null | undefined;
  }) {
    const { current, target } = await this.#draftBlock(input.name, input.block, input.baseVersion);
    const html = current.doc.html;
    if (input.action !== 'remove' && !input.html?.trim()) throw new UserError('Send the html of the block.');
    const piece = `\n${input.html?.trim() ?? ''}\n`;
    let next: string;
    switch (input.action) {
      case 'replace':
        next = html.slice(0, target.start) + piece.trim() + html.slice(target.end);
        break;
      case 'insert_after':
        next = html.slice(0, target.end) + piece + html.slice(target.end);
        break;
      case 'insert_before':
        next = html.slice(0, target.start) + piece + html.slice(target.start);
        break;
      case 'remove':
        next = html.slice(0, target.start) + html.slice(target.end);
        break;
    }
    const data = this.#mergeData(current.doc.data, input.data);
    // Saved only on top of the draft it was made on.
    return this.save({ name: input.name, doc: { ...current.doc, html: next, ...(data ? { data } : {}) }, source: input.source, baseVersion: current.version.number });
  }

  /**
   * Replaces one exact piece of a block of the latest draft: the piece must
   * appear exactly once in that block. Lets the AI change only what a person
   * selected, without sending the whole block.
   */
  async replaceInBlock(input: {
    name: string;
    block: string;
    old: string;
    html: string;
    data?: Record<string, Record<string, unknown> | null>;
    source: VersionSource;
    baseVersion?: number | null | undefined;
  }) {
    if (!input.old) throw new UserError('Send old_html: the exact text to replace.');
    const { current, target } = await this.#draftBlock(input.name, input.block, input.baseVersion);
    const html = current.doc.html;
    const text = html.slice(target.start, target.end);
    const at = text.indexOf(input.old);
    if (at < 0) {
      throw new UserError(
        `old_html does not appear in block "${input.block}" of the latest draft. Read the draft with get_dashboard and copy the exact text.`,
      );
    }
    const count = text.split(input.old).length - 1;
    if (count > 1) {
      throw new UserError(`old_html appears ${count} times in block "${input.block}". Include more of the surrounding html so it appears once.`);
    }
    const next = html.slice(0, target.start) + text.slice(0, at) + input.html + text.slice(at + input.old.length) + html.slice(target.end);
    const data = this.#mergeData(current.doc.data, input.data);
    return this.save({ name: input.name, doc: { ...current.doc, html: next, ...(data ? { data } : {}) }, source: input.source, baseVersion: current.version.number });
  }

  /** Where a data source of a dashboard comes from, for a person who can see that version. */
  /** The versions of a dashboard, newest first, with who saved each, how, and what it changed. Editors only. */
  async history(slug: string, limit = 50) {
    const d = await this.#find(slug);
    if (!d || !this.canEdit(d)) {
      throw new UserError(`There is no dashboard "${slug}" that you can edit in this team.`, 'not_found', 'dashboard.not_found', { p1: slug });
    }
    // Each version stores what it changed when it is saved: the pages themselves are not read.
    const rows = await this.#s.db.query<{ version: number; changes: BlockChanges | null; created_at: Date | string; author: string | null; source: VersionSource }>(
      `SELECT v.version, v.changes, v.created_at, u.name AS author, v.source
         FROM dashboard_versions v LEFT JOIN users u ON u.id = v.author_id
        WHERE v.dashboard_id = $1 ORDER BY v.version DESC LIMIT $2`,
      [d.id, limit],
    );
    const missing = rows.filter((r) => r.changes === null);
    if (missing.length) {
      const filled = await this.#fillChanges(d.id, missing.map((r) => r.version));
      for (const r of missing) r.changes = filled.get(r.version) ?? { added: [], changed: [], removed: [], settings: false };
    }
    return {
      draft: d.draft_version,
      published: d.published_version,
      versions: rows.map((r) => ({
        number: r.version,
        author: r.author,
        source: r.source,
        saved_at: new Date(r.created_at).toISOString(),
        changes: r.changes!,
      })),
    };
  }

  /**
   * What versions saved before changes were stored (migration 19) changed:
   * computed from their pages and the ones before them, and written back so
   * it is done once.
   */
  async #fillChanges(dashboardId: string, versions: number[]): Promise<Map<number, BlockChanges>> {
    const wanted = [...new Set(versions.flatMap((v) => [v, v - 1]))].filter((v) => v >= 1);
    const docs = await this.#s.db.query<{ version: number; doc: DashboardDoc }>(
      'SELECT version, doc FROM dashboard_versions WHERE dashboard_id = $1 AND version = ANY($2::int[])',
      [dashboardId, wanted],
    );
    // Each page is split into blocks once, then compared with the one before it.
    const parsed = new Map(docs.map((r) => [r.version, parseVersion(r.doc)]));
    const out = new Map<number, BlockChanges>();
    for (const v of versions) {
      const after = parsed.get(v);
      if (after) out.set(v, diffParsed(parsed.get(v - 1) ?? null, after));
    }
    await this.#s.db
      .query(
        `UPDATE dashboard_versions v SET changes = x.changes
           FROM jsonb_to_recordset($2::jsonb) AS x(version integer, changes jsonb)
          WHERE v.dashboard_id = $1 AND v.version = x.version AND v.changes IS NULL`,
        [dashboardId, JSON.stringify([...out].map(([version, changes]) => ({ version, changes })))],
      )
      // The history is still right; it is only computed again next time.
      .catch((err: unknown) => console.error('[history] could not store the changes of older versions', err));
    return out;
  }

  async sourceInfo(slug: string, kind: VersionRef | undefined, source: string) {
    const { dashboard, pins } = await this.#load(slug, kind);
    const entry = ownEntry(dashboard.doc.data, source);
    if (!entry) throw new UserError(`This dashboard has no data source "${source}".`, 'not_found', 'dashboard.no_source', { p1: source });
    // The published version shows the dataset version it was published with.
    const dataset = await this.#ws.datasetSource(entry.dataset, pinOf(pins, entry.dataset)).catch(() => null);
    return {
      source,
      label: entry.label ?? source,
      dataset: entry.dataset,
      dataset_version: dataset?.version ?? null,
      params: entry.params ?? {},
      description: dataset?.description ?? null,
      certified: dataset?.certified ?? false,
      certified_by: dataset?.certified_by ?? null,
      columns: dataset?.columns ?? [],
      sql: dataset?.sql ?? null,
      cache_seconds: dataset?.cache_seconds ?? null,
      based_on: dataset?.based_on ?? [],
    };
  }

  #checkBase(name: string, draft: number, base: number | null) {
    if (base === null) {
      throw new UserError(
        `"${name}" already exists: pass base_version, the draft version you read with get_dashboard, so changes saved since are not overwritten.`,
        'invalid',
        'dashboard.base_required',
        { p1: name },
      );
    }
    if (base !== draft) throw this.#stale(name, draft, base);
  }

  #stale(name: string, draft: number, base: number): UserError {
    return new UserError(
      `Nothing was saved: the draft of "${name}" is now version ${draft}, not version ${base}. Someone saved it after you read it. Read it again with get_dashboard and make your change on version ${draft}.`,
      'invalid',
      'dashboard.stale',
      { p1: name, p2: draft, p3: base },
    );
  }

  /** One saved version of a dashboard the caller can edit, to compare or restore it. */
  async version(slug: string, version: number): Promise<{ id: string; title: string; draft_version: number; doc: DashboardDoc }> {
    const d = await this.#find(slug);
    if (!d || !this.canEdit(d)) {
      throw new UserError(`There is no dashboard "${slug}" that you can edit in this team.`, 'not_found', 'dashboard.not_found', { p1: slug });
    }
    const rows = await this.#s.db.query<{ doc: DashboardDoc }>('SELECT doc FROM dashboard_versions WHERE dashboard_id = $1 AND version = $2', [d.id, version]);
    if (!rows[0]) throw new UserError(`"${slug}" has no version ${version}.`, 'not_found', 'dashboard.no_version', { p1: slug, p2: version });
    return { id: d.id, title: d.title, draft_version: d.draft_version, doc: rows[0].doc };
  }

  /**
   * Saves an earlier version as the new draft. The versions in between stay
   * in the history. With baseVersion, only on top of that draft.
   */
  async revert(slug: string, version: number, baseVersion?: number) {
    const v = await this.version(slug, version);
    if (baseVersion !== undefined) this.#checkBase(slug, v.draft_version, baseVersion);
    return this.save({ name: slug, doc: v.doc, source: 'web', ...(baseVersion !== undefined ? { baseVersion } : {}) });
  }

  /**
   * A change a person made by touching the dashboard: a text, a block's place
   * or width, a copy or a removal. It applies to the draft the person was
   * looking at; if a newer draft was saved since, nothing is saved.
   */
  async touch(name: string, edit: TouchEdit, baseVersion: number, copyLabel: string) {
    const current = await this.#latestDraft(name);
    this.#checkBase(name, current.version.number, baseVersion);
    if (edit.op === 'look') {
      const { look: _old, ...rest } = current.doc;
      const { design } = edit.look;
      const drawnWith = await resolveDesign(this.#s.db, this.#who.teamId, design);
      // A system the organization does not have (or no longer has) is not saved.
      if (design && design !== PLATFORM_SYSTEM && drawnWith?.id !== design) {
        throw new UserError(`There is no design system "${design}".`, 'not_found', 'design.not_found', { p1: design });
      }
      const look = lookWithoutDefaults(edit.look, drawnWith !== null);
      return this.save({ name, doc: look ? { ...rest, look } : rest, source: 'web', baseVersion });
    }
    if (edit.op === 'assumptions') {
      const { assumptions: _old, ...rest } = current.doc;
      const keep = (current.doc.assumptions ?? []).filter((a) => edit.keep.includes(a));
      return this.save({ name, doc: keep.length ? { ...rest, assumptions: keep } : rest, source: 'web', baseVersion });
    }
    const html = applyTouchEdit(current.doc.html, edit, copyLabel);
    return this.save({ name, doc: { ...current.doc, html }, source: 'web', baseVersion });
  }

  /** The team's regional settings, with the page's own currency when it sets one. */
  async regionOf(doc: Pick<DashboardDoc, 'currency'>): Promise<Region> {
    const region = await teamRegion(this.#s, this.#who.teamId);
    return doc.currency ? { ...region, currency: doc.currency } : region;
  }

  /** The design system the page is drawn with: the one its look names, else the team's; null for the platform's look. */
  designOf(doc: Pick<DashboardDoc, 'look'>): Promise<ResolvedDesign | null> {
    return resolveDesign(this.#s.db, this.#who.teamId, doc.look?.design);
  }

  // ---- keeping the list tidy -------------------------------------------------------

  /** Takes a dashboard out of the lists. It keeps its versions and can be restored. */
  async archive(slug: string) {
    const d = await this.#manageable(slug);
    if (d.archived_at === null) {
      await this.#s.db.query('UPDATE dashboards SET archived_at = now(), archived_by = $2 WHERE id = $1', [d.id, this.#who.userId]);
    }
    return { name: d.slug, title: d.title };
  }

  async restore(slug: string) {
    const d = await this.#manageable(slug);
    await this.#s.db.query('UPDATE dashboards SET archived_at = NULL, archived_by = NULL, updated_at = now() WHERE id = $1', [d.id]);
    return { name: d.slug, title: d.title };
  }

  /** Deletes an archived dashboard and its versions for good. Conversations about it stay, without it. */
  async remove(slug: string) {
    const d = await this.#manageable(slug);
    if (d.archived_at === null) {
      throw new UserError(`Archive "${d.slug}" before deleting it.`, 'invalid', 'dashboard.not_archived', { p1: d.slug });
    }
    if (!this.canDelete(d)) {
      throw new UserError(`Only its owner or a team lead can delete "${d.slug}".`, 'forbidden', 'dashboard.cannot_delete', { p1: d.slug });
    }
    await this.#s.db.transaction(async (tx) => {
      await tx.query('DELETE FROM conversation_changes WHERE dashboard_id = $1', [d.id]);
      await tx.query('UPDATE conversations SET dashboard_id = NULL WHERE dashboard_id = $1', [d.id]);
      await tx.query('DELETE FROM dashboard_versions WHERE dashboard_id = $1', [d.id]);
      await tx.query('DELETE FROM dashboards WHERE id = $1', [d.id]);
    });
    return { name: d.slug, title: d.title };
  }

  /**
   * A private copy for the caller: of the latest draft when they can edit the
   * dashboard, else of the published version. Its own history starts at version 1.
   */
  async duplicate(slug: string, input: { name?: string | undefined; copyLabel: string }) {
    const d = await this.#visible(slug);
    const source = await this.get(slug, this.canView(d, 'draft') ? 'draft' : 'published');
    const name = input.name ?? (await this.#freeName(`${d.slug}-copy`));
    if (await this.#find(name)) throw nameTaken(name);
    const label = input.copyLabel.trim().slice(0, 20) || 'copy';
    const title = `${source.doc.title.slice(0, 118 - label.length)} (${label})`;
    const saved = await this.save({ name, doc: { ...source.doc, title }, area: d.area_slug ?? undefined, source: 'web' });
    return { name, title, version: saved.version, from: d.slug };
  }

  /** Files a dashboard under another area of the team, or under none. */
  async move(slug: string, area: string | null) {
    const d = await this.#editable(slug);
    this.#assertActive(d);
    const areaId = area === null ? null : await this.#areaId(area);
    await this.#s.db.query('UPDATE dashboards SET area_id = $2, updated_at = now() WHERE id = $1', [d.id, areaId ?? null]);
    return { name: d.slug, area };
  }

  /** The team's areas, to file dashboards under. */
  async areas() {
    const rows = await this.#s.db.query<{ slug: string; name: string }>('SELECT slug, name FROM areas WHERE team_id = $1 ORDER BY name', [this.#who.teamId]);
    return rows.map((r) => ({ id: r.slug, name: r.name }));
  }

  /** A dashboard whose links the caller manages: one they can edit, published and not archived. */
  async forSharing(slug: string): Promise<{ id: string; name: string; title: string }> {
    const d = await this.#editable(slug);
    this.#assertActive(d);
    if (d.published_version === null) {
      throw new UserError(`Publish "${d.slug}" first: a link shows the published version.`, 'invalid', 'share.unpublished', { p1: d.slug });
    }
    return { id: d.id, name: d.slug, title: d.title };
  }

  /** A dashboard the caller can edit; one they can only see says so, and one they cannot see looks missing. */
  async #editable(slug: string): Promise<DashboardRow> {
    const d = await this.#visible(slug);
    if (!this.canEdit(d)) throw new UserError(`You cannot edit "${slug}".`, 'forbidden', 'dashboard.cannot_edit', { p1: slug });
    return d;
  }

  /** A dashboard the caller can archive, restore or (see canDelete) delete. */
  async #manageable(slug: string): Promise<DashboardRow> {
    const d = await this.#visible(slug);
    if (!this.canManage(d)) throw new UserError(`You cannot edit "${slug}".`, 'forbidden', 'dashboard.cannot_edit', { p1: slug });
    return d;
  }

  /** "sales-copy", then "sales-copy-2"…, within the 60 characters a name may have. */
  /** A name no dashboard of the team has: the base, or the base with -2, -3… */
  freeName(base: string): Promise<string> {
    return this.#freeName(base);
  }

  /**
   * The page made outside the platform a dashboard draws, with every file, to
   * draw it on the server; null for a dashboard of blocks. Open: a lead allowed it.
   */
  async pageOf(doc: Pick<DashboardDoc, 'page'>): Promise<{ entry: string; files: PageFile[]; open: boolean } | null> {
    if (!doc.page) return null;
    const info = await bundleInfo(this.#s.db, doc.page.bundle, this.#who.teamId);
    if (!info) return null;
    return { entry: info.entry, files: await bundleFiles(this.#s.db, info.id), open: info.approved };
  }

  async #freeName(base: string): Promise<string> {
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? '' : `-${i}`;
      const name = `${base.slice(0, 60 - suffix.length).replace(/-+$/, '')}${suffix}`;
      if (!(await this.#find(name))) return name;
    }
  }

  /**
   * Publishes the draft the person reviewed (version), for the owner only, its
   * area or the whole team. If a newer draft was saved since, nothing is published:
   * the person would ship changes they never saw.
   */
  async publish(name: string, visibility: Visibility, version: number) {
    const d = await this.#visible(name);
    this.#assertActive(d);
    if (!this.canPublish(d, visibility)) {
      throw new UserError(
        visibility === 'private'
          ? 'Only the owner can keep a dashboard private.'
          : visibility === 'area' && !d.area_slug
            ? 'Put the dashboard in an area before publishing it for an area.'
            : `Publishing for the ${visibility === 'area' ? 'area' : 'team'} needs the editor or lead role in this team and the right to edit this dashboard.`,
        'forbidden',
      );
    }
    // A published page draws the approved version of the team's components: one still waiting would show otherwise.
    if (Number.isInteger(version) && version >= 1 && version <= d.draft_version) {
      const reviewed = await this.#s.db.query<{ html: string; bundle: string | null }>(
        "SELECT doc->>'html' AS html, doc->'page'->>'bundle' AS bundle FROM dashboard_versions WHERE dashboard_id = $1 AND version = $2",
        [d.id, version],
      );
      // A page made outside shows people their data, read as them: a lead looks at its code before anyone but its editors sees it.
      const bundle = reviewed[0]?.bundle;
      if (bundle && !(await bundleInfo(this.#s.db, bundle, this.#who.teamId))?.approved) {
        throw new UserError(
          'It cannot be published yet: a team lead must allow the page’s files first (Edit › Page › Allow it).',
          'invalid',
          'page.publish_unallowed',
        );
      }
      const waiting = reviewed[0] ? await this.#own.publishProblems(reviewed[0].html) : [];
      if (waiting.length) {
        throw new UserError(`It cannot be published yet: ${waiting.join('; ')}. A lead reviews it in the team's settings, under Components.`, 'invalid', 'dashboard.components_pending', {
          p1: waiting.join('; '),
        });
      }
    }
    const rows = await this.#s.db.transaction(async (tx) => {
      // One statement: the draft is published only while it is still the one reviewed.
      const published = await tx.query<{ published_version: number }>(
        `UPDATE dashboards SET published_version = draft_version, visibility = $2, updated_at = now()
          WHERE id = $1 AND draft_version = $3 AND archived_at IS NULL
          RETURNING published_version`,
        [d.id, visibility, version],
      );
      // It reads the datasets as they are now, as the draft did, until it is published again,
      // whatever their queries become. Publishing the same version again moves it to their latest.
      if (published[0]) {
        await tx.query(PIN_DATASETS, [d.id, published[0].published_version]);
        await pinBases(tx, d.id, published[0].published_version);
      }
      return published;
    });
    if (!rows[0]) {
      const now = await this.#find(name);
      if (now) this.#assertActive(now);
      throw this.#stale(name, now?.draft_version ?? d.draft_version, version);
    }
    return { name, visibility, version: rows[0].published_version };
  }

  // ---- access -----------------------------------------------------------------

  #mustShare(d: DashboardRow) {
    if (!this.canShare(d)) {
      throw new UserError(`Only the owner of "${d.slug}" or a lead of the team can change who sees and edits it.`, 'forbidden', 'dashboard.share_forbidden', { p1: d.slug });
    }
  }

  /**
   * Who sees and edits a dashboard, for its owner and the team's leads: its
   * visibility, who may edit, the people granted access, and every member of
   * the team with what they can do with it and why.
   */
  async access(name: string) {
    const d = await this.#visible(name);
    this.#mustShare(d);
    return {
      name: d.slug,
      visibility: d.visibility,
      edit_policy: d.edit_policy,
      area: d.area_slug ? { id: d.area_slug, name: d.area_name } : null,
      owner: d.owner_name,
      members: (await this.#members(d)).map(({ user_id: _, ...m }) => m),
    };
  }

  /**
   * The members of the team who see a dashboard's published version (none
   * while it is unpublished), for those who can see it themselves.
   */
  async audience(name: string): Promise<{ user_id: string; email: string; name: string }[]> {
    const d = await this.#visible(name);
    if (d.published_version === null || d.archived_at !== null) return [];
    return (await this.#members(d)).filter((m) => m.sees).map((m) => ({ user_id: m.user_id, email: m.email, name: m.name }));
  }

  /**
   * A published dashboard as scheduled deliveries need it: its id, and what
   * the person asking may do. Scheduling (sending it to people by email) is
   * for those who edit it with the editor or lead role, as publishing is;
   * changing anyone's schedule, for its owner and the team's leads.
   */
  async forSchedules(name: string) {
    const d = await this.#visible(name);
    return {
      id: d.id,
      name: d.slug,
      title: d.title,
      published: d.published_version !== null && d.archived_at === null,
      can_schedule: this.canEdit(d) && this.#who.role !== 'viewer',
      can_manage_all: this.canShare(d),
      visibility: d.visibility,
    };
  }

  /** Every member of the team, with what they can do with a dashboard. */
  async #members(d: DashboardRow) {
    const members = await this.#s.db.query<{ user_id: string; email: string; name: string; role: Role; in_area: boolean; grant: 'view' | 'edit' | null }>(
      `SELECT u.id AS user_id, u.email, u.name, m.role,
              EXISTS (SELECT 1 FROM area_members am JOIN dashboards x ON x.area_id = am.area_id WHERE x.id = $2 AND am.user_id = u.id) AS in_area,
              (SELECT CASE WHEN g.can_edit THEN 'edit' ELSE 'view' END FROM dashboard_access g WHERE g.dashboard_id = $2 AND g.user_id = u.id) AS "grant"
         FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.team_id = $1
        ORDER BY lower(u.name), u.email`,
      [this.#who.teamId, d.id],
    );
    return members.map((m) => {
      const facts: AccessFacts = { visibility: d.visibility, edit_policy: d.edit_policy, owner: m.user_id === d.owner_id, role: m.role, in_area: m.in_area, grant: m.grant };
      return {
        user_id: m.user_id,
        email: m.email,
        name: m.name,
        role: m.role,
        owner: facts.owner,
        in_area: m.in_area,
        grant: m.grant,
        sees: seesPublished(facts),
        edits: edits(facts),
      };
    });
  }

  /**
   * Changes who edits it (edit_policy) and who is granted access (grants, the
   * whole list: each member's email and whether they may edit). People must be
   * members of the team; the owner needs no grant.
   */
  async setAccess(name: string, input: { editPolicy?: unknown; grants?: unknown }) {
    const d = await this.#visible(name);
    this.#assertActive(d);
    this.#mustShare(d);
    const policy = input.editPolicy;
    if (policy !== undefined && policy !== 'role' && policy !== 'listed') {
      throw new UserError('edit_policy must be role or listed.', 'invalid', 'dashboard.bad_edit_policy');
    }
    let grants: { email: string; canEdit: boolean }[] | undefined;
    if (input.grants !== undefined) {
      if (!Array.isArray(input.grants) || input.grants.length > 500) throw new UserError('grants must be a list of people.', 'invalid', 'dashboard.bad_grants');
      grants = input.grants.map((g) => {
        const r = (g ?? {}) as Record<string, unknown>;
        if (typeof r['email'] !== 'string' || !r['email'].trim()) throw new UserError('Each grant needs the email of a member of the team.', 'invalid', 'dashboard.bad_grants');
        return { email: r['email'].trim().toLowerCase(), canEdit: r['can_edit'] === true };
      });
    }
    await this.#s.db.transaction(async (tx) => {
      if (policy !== undefined) await tx.query('UPDATE dashboards SET edit_policy = $2, updated_at = now() WHERE id = $1', [d.id, policy]);
      if (!grants) return;
      const found = await tx.query<{ id: string; email: string }>(
        `SELECT u.id, u.email FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 AND u.email = ANY($2::text[])`,
        [this.#who.teamId, grants.map((g) => g.email)],
      );
      const byEmail = new Map(found.map((r) => [r.email, r.id]));
      const strangers = grants.filter((g) => !byEmail.has(g.email)).map((g) => g.email);
      if (strangers.length) {
        throw new UserError(`Not members of this team: ${strangers.join(', ')}.`, 'invalid', 'dashboard.grant_not_member', { p1: strangers.join(', ') });
      }
      await tx.query('DELETE FROM dashboard_access WHERE dashboard_id = $1', [d.id]);
      for (const g of grants) {
        const userId = byEmail.get(g.email)!;
        // The owner sees and edits it anyway.
        if (userId === d.owner_id) continue;
        await tx.query(
          'INSERT INTO dashboard_access (dashboard_id, user_id, can_edit, granted_by) VALUES ($1, $2, $3, $4) ON CONFLICT (dashboard_id, user_id) DO UPDATE SET can_edit = EXCLUDED.can_edit',
          [d.id, userId, g.canEdit, this.#who.userId],
        );
      }
    });
    return this.access(name);
  }

  /** The name of a dashboard of the team by its id, while the person asking can see it; null otherwise. */
  async nameIfVisible(id: string): Promise<string | null> {
    const rows = await this.#s.db.query<DashboardRow>(`${selectFor('$3')} WHERE d.team_id = $1 AND d.id = $2`, [this.#who.teamId, id, this.#who.userId]);
    const d = rows[0];
    return d && (this.canView(d, 'published') || this.canView(d, 'draft')) ? d.slug : null;
  }

  // ---- data -------------------------------------------------------------------

  /**
   * Resolves the filters from query values. Date range: <filter>=<preset>, or
   * custom with <filter>.from / <filter>.to. List: <filter>=<value>, repeated.
   */
  async resolveFilters(doc: DashboardDoc, values: FilterValues): Promise<Record<string, FilterState>> {
    // "Today" where the team works.
    const today = todayIn((await teamRegion(this.#s, this.#who.teamId)).timeZone);
    // Names come from the page and values from the address: only their own entries count, never Object's.
    const out: Record<string, FilterState> = Object.create(null);
    const own = (key: string) => (Object.hasOwn(values, key) ? values[key] : undefined);
    const first = (key: string) => {
      const v = own(key);
      return Array.isArray(v) ? v[0] : v;
    };
    for (const f of doc.filters ?? []) {
      if (f.type === 'list') {
        const v = own(f.name);
        out[f.name] = (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).filter((x) => typeof x === 'string' && x !== '').slice(0, 200);
        continue;
      }
      if (f.type === 'search') {
        // Nothing searched is '': the dataset's SQL reads it as "every row".
        const v = first(f.name);
        out[f.name] = typeof v === 'string' ? v.trim().slice(0, MAX_SEARCH) : '';
        continue;
      }
      // A page saved with "custom" as its default (no longer accepted) still opens, on the last 30 days.
      const fallback: DatePreset = f.default && f.default !== ('custom' as DatePreset) ? f.default : 'last_30_days';
      const requested = first(f.name);
      const preset: DatePreset = typeof requested === 'string' && (DATE_PRESETS as readonly string[]).includes(requested) ? (requested as DatePreset) : fallback;
      const from = first(`${f.name}.from`);
      const to = first(`${f.name}.to`);
      out[f.name] =
        preset === 'custom' && isIsoDate(from) && isIsoDate(to)
          ? resolveDateRange('custom', today, { from, to }, f.compare)
          : resolveDateRange(preset === 'custom' ? fallback : preset, today, undefined, f.compare);
    }
    return out;
  }

  /** Runs every data source of a dashboard version with the viewer's permissions. */
  /** Dataset parameters with their filter bindings replaced by the current selection. */
  #bind(params: Record<string, unknown> | undefined, filters: Record<string, FilterState>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [param, value] of Object.entries(params ?? {})) {
      const m = typeof value === 'string' ? PARAM_FILTER_REF.exec(value) : null;
      if (!m) {
        out[param] = value;
        continue;
      }
      const resolved = Object.hasOwn(filters, m[1]!) ? filters[m[1]!] : undefined;
      out[param] = typeof resolved === 'string' || Array.isArray(resolved) ? resolved : resolved?.[(m[2] ?? 'from') as (typeof DATE_RANGE_FIELDS)[number]];
    }
    return out;
  }

  async data(
    name: string,
    kind: VersionRef | undefined,
    values: FilterValues,
    signal?: AbortSignal,
    /**
     * only: these sources and no others; also: these besides the tab's (an alert's, wherever they are);
     * fixed: filters a signed view fixes (see #filtersOf).
     */
    options: { fresh?: boolean; tab?: string | undefined; only?: string[]; also?: string[]; fixed?: string[] } = {},
  ) {
    const { dashboard, pins } = await this.#load(name, kind);
    const { filters, run } = await this.#filtersOf(dashboard.doc, pins, values, signal, Boolean(options.fresh), options.fixed);
    // With tabs, only the data the active tab reads is loaded. Every installed component counts:
    // which attributes name a data source does not depend on the team.
    // The team's own components name data sources too.
    const everything = this.#s.plugins.components(this.#s.plugins.list().map((p) => p.name));
    for (const spec of await this.#own.specs('draft')) if (!everything.has(spec.tag)) everything.set(spec.tag, spec);
    const needed = options.only ? new Set(options.only) : sourcesForTab(dashboard.doc, options.tab, everything);
    if (needed) for (const source of options.also ?? []) needed.add(source);
    const entries = Object.entries(dashboard.doc.data ?? {}).filter(([source]) => !needed || needed.has(source));
    const results = await Promise.allSettled(entries.map(([source, entry]) => run(source, entry)));
    const data: Record<string, { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string }> = Object.create(null);
    // The page shows when its data is from: the oldest fetch among the sources, which may come from the cache.
    let loadedAt = Date.now();
    // A source whose rows are kept a minute or less (a live one) makes the page read its data again by itself.
    let refresh: number | null = null;
    entries.forEach(([source], i) => {
      const r = results[i]!;
      if (r.status === 'fulfilled') {
        data[source] = { columns: r.value.columns.map(({ name: n, type }) => ({ name: n, type })), rows: r.value.rows, truncated: r.value.truncated };
        loadedAt = Math.min(loadedAt, r.value.fetchedAt.getTime());
        const keep = r.value.keepSeconds;
        if (keep !== undefined && keep > 0 && keep <= LIVE_SECONDS) refresh = Math.max(MIN_REFRESH_SECONDS, Math.min(refresh ?? keep, keep));
      } else {
        const err = r.reason;
        data[source] = { error: err instanceof UserError ? err.message : 'The data could not be loaded.' };
        if (!(err instanceof UserError)) console.error('[dashboard data]', err);
      }
    });
    return {
      name,
      version: dashboard.version,
      filters,
      data,
      loaded_at: new Date(loadedAt).toISOString(),
      // Seconds after which the page reads its data again by itself; null when none of it is live.
      refresh_seconds: refresh,
    };
  }

  /**
   * The filters' values for a request, and a way to run the page's data
   * sources with them. A list filter whose choices follow other filters (the
   * cities of the chosen countries) keeps only what is among its choices now,
   * read in order from the first level down: a city left over from a country
   * no longer chosen would otherwise empty the page. A source read to check
   * choices is not read again with the same parameters. A value of a filter a
   * signed view fixes is never dropped: the view is refused instead, since a
   * list left empty would show every row.
   */
  async #filtersOf(doc: DashboardDoc, pins: DatasetPins | null, values: FilterValues, signal: AbortSignal | undefined, fresh: boolean, fixed: string[] = []) {
    const filters = await this.resolveFilters(doc, values);
    const runs = new Map<string, ReturnType<Workspace['datasetRows']>>();
    const run = (source: string, entry: NonNullable<DashboardDoc['data']>[string]) => {
      const params = this.#bind(entry.params, filters);
      const key = `${source}\n${JSON.stringify(params)}`;
      let pending = runs.get(key);
      if (!pending) {
        pending = this.#ws.datasetRows(entry.dataset, params, signal, { fresh, pin: pinOf(pins, entry.dataset), pins });
        // A failure is reported by whoever awaits it; this copy only keeps it from going unhandled.
        pending.catch(() => undefined);
        runs.set(key, pending);
      }
      return pending;
    };
    for (const f of dependentFilters(doc)) {
      const chosen = filters[f.name];
      const entry = ownEntry(doc.data, f.options.data);
      if (!Array.isArray(chosen) || !chosen.length || !entry) continue;
      const choices = await run(f.options.data, entry).catch(() => null);
      // Without all its choices (an error, rows cut off) the selection stays as it is.
      const col = choices ? choices.columns.findIndex((c) => c.name === f.options.column) : -1;
      if (!choices || choices.truncated || col < 0) continue;
      const allowed = new Set(choices.rows.map((r) => (r[col] === null || r[col] === undefined ? '' : String(r[col]))));
      const kept = chosen.filter((v) => allowed.has(v));
      if (kept.length < chosen.length && fixed.includes(f.name)) {
        throw new UserError(`The view fixes "${f.name}" to a value that is not among its choices now.`, 'forbidden', 'share.token_value', { p1: f.name });
      }
      filters[f.name] = kept;
    }
    return { filters, run };
  }

  /** The rows of one data source with the current filters, for downloads. */
  async sourceRows(name: string, kind: VersionRef | undefined, values: FilterValues, source: string, signal?: AbortSignal, fixed?: string[]) {
    const { dashboard, pins } = await this.#load(name, kind);
    const entry = ownEntry(dashboard.doc.data, source);
    if (!entry) throw new UserError(`This dashboard has no data source "${source}".`, 'not_found', 'dashboard.no_source', { p1: source });
    const { filters } = await this.#filtersOf(dashboard.doc, pins, values, signal, false, fixed);
    const result = await this.#ws.datasetRows(entry.dataset, this.#bind(entry.params, filters), signal, { pin: pinOf(pins, entry.dataset), pins });
    return { label: entry.label ?? source, ...result };
  }

  /**
   * A detail list: the rows behind a figure. The page may only set the inputs
   * the list declares; everything else comes from the filters. In a signed
   * view, no input may set a parameter a fixed filter fills.
   */
  async drill(
    name: string,
    kind: VersionRef | undefined,
    values: FilterValues,
    drillName: string,
    inputs: Record<string, string>,
    signal?: AbortSignal,
    options: { limit?: number; fixed?: string[] } = {},
  ) {
    const { dashboard, pins } = await this.#load(name, kind);
    const entry = ownEntry(dashboard.doc.drill, drillName);
    if (!entry) throw new UserError(`This dashboard has no detail list "${drillName}".`, 'not_found', 'dashboard.no_drill', { p1: drillName });
    const fixed = options.fixed ?? [];
    // The parameters whose value reads a fixed filter: {{filters.region}}, {{ filters.period.from }}, {{filters.region|…}}.
    const reads = (value: string, f: string) => {
      const compact = value.replace(/\s+/g, '');
      return [`{{filters.${f}}}`, `{{filters.${f}.`, `{{filters.${f}|`].some((p) => compact.includes(p));
    };
    const filled = new Set(
      Object.entries(entry.params ?? {})
        .filter(([, v]) => typeof v === 'string' && fixed.some((f) => reads(v, f)))
        .map(([k]) => k),
    );
    for (const key of Object.keys(inputs)) {
      if (!entry.inputs.includes(key)) {
        throw new UserError(`The detail list "${drillName}" cannot be filtered by "${key}". Its inputs: ${entry.inputs.join(', ') || 'none'}.`, 'invalid', 'dashboard.drill_input', { p1: drillName, p2: key, p3: entry.inputs.join(', ') || 'none' });
      }
      if (filled.has(key)) throw new UserError(`In this view, "${key}" of the detail list "${drillName}" is fixed.`, 'forbidden', 'share.token_input', { p1: drillName, p2: key });
    }
    const { filters } = await this.#filtersOf(dashboard.doc, pins, values, signal, false, fixed);
    // An input that fills a list parameter (Array(String)) holds its values one per line: what a page passes as an array.
    const defs = (await this.#ws.datasetInfo()).get(entry.dataset)?.parameters ?? [];
    const typed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(inputs)) {
      const def = defs.find((d) => d.name === key);
      typed[key] = def?.type.endsWith('[]') ? listInput(value, def.type) : value;
    }
    const params = { ...this.#bind(entry.params, filters), ...typed };
    const result = await this.#ws.datasetRows(entry.dataset, params, signal, { limit: options.limit ?? DRILL_ROW_LIMIT, pin: pinOf(pins, entry.dataset), pins });
    return { label: entry.label ?? drillName, headers: entry.headers ?? {}, ...result };
  }
}
