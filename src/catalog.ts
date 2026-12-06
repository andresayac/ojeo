import type { Db } from './db.js';
import type { DashboardDoc } from './dashboards/validate.js';
import { UserError } from './errors.js';
import type { ParamDef } from './params.js';
import { DATASET_NAME } from './workspace.js';

/**
 * The team's datasets as its leads review them: where each is used, who
 * changed it, and whether a lead certified it. A certified dataset is one
 * whose rules a lead checked; the assistant prefers it over new SQL.
 * Certifying is a person's decision, so it is only done here, never by AI.
 */

/** Dataset names a dashboard document reads, in its data sources and detail lists. */
export function datasetsOf(doc: Pick<DashboardDoc, 'data' | 'drill'>): Set<string> {
  const out = new Set<string>();
  for (const entry of Object.values(doc.data ?? {})) out.add(entry.dataset);
  for (const entry of Object.values(doc.drill ?? {})) out.add(entry.dataset);
  return out;
}

/** The pins of a published dashboard version, as rows: (dataset id, version). Expects dashboards d and dashboard_versions v. */
const PIN_ROWS = `jsonb_each(CASE WHEN v.version = d.published_version AND jsonb_typeof(v.dataset_pins) = 'object' THEN v.dataset_pins ELSE '{}'::jsonb END)`;

/**
 * Per dataset, the dashboards (latest draft or published version) that read
 * it, including the dataset versions published dashboards were published with.
 */
async function usage(db: Db, teamId: string): Promise<Map<string, { name: string; title: string }[]>> {
  // Only the parts that name datasets are read, not whole pages.
  const rows = await db.query<{ slug: string; title: string; doc: DashboardDoc; pinned: string[] | null }>(
    `SELECT d.slug, d.title, jsonb_build_object('data', v.doc->'data', 'drill', v.doc->'drill') AS doc,
            (SELECT array_agg(ds.name) FROM ${PIN_ROWS} p JOIN datasets ds ON ds.team_id = d.team_id AND ds.id::text = p.value->>'id') AS pinned
       FROM dashboards d
       JOIN dashboard_versions v ON v.dashboard_id = d.id AND (v.version = d.draft_version OR v.version = d.published_version)
      WHERE d.team_id = $1`,
    [teamId],
  );
  const out = new Map<string, { name: string; title: string }[]>();
  for (const r of rows) {
    for (const dataset of new Set([...datasetsOf(r.doc), ...(r.pinned ?? [])])) {
      const list = out.get(dataset) ?? [];
      if (!list.some((x) => x.name === r.slug)) list.push({ name: r.slug, title: r.title });
      out.set(dataset, list);
    }
  }
  return out;
}

/**
 * The dataset versions the team's published dashboards were published with,
 * with their query and connection: what deleting a connection or an imported
 * table must not break, even when the dataset's latest version reads
 * something else. Archived dashboards count: restoring one shows them again.
 */
export async function pinnedVersions(db: Db, teamId: string) {
  return db.query<{ name: string; version: number; sql: string; connection_id: string | null }>(
    `SELECT DISTINCT ds.name, dv.version, dv.sql, dv.connection_id
       FROM dashboards d
       JOIN dashboard_versions v ON v.dashboard_id = d.id AND v.version = d.published_version
       CROSS JOIN LATERAL ${PIN_ROWS} p
       JOIN datasets ds ON ds.team_id = d.team_id AND ds.id::text = p.value->>'id'
       JOIN dataset_versions dv ON dv.dataset_id = ds.id AND dv.version::text = p.value->>'version'
      WHERE d.team_id = $1
      ORDER BY ds.name, dv.version`,
    [teamId],
  );
}

export async function teamDatasets(db: Db, teamId: string) {
  const rows = await db.query<{
    name: string;
    description: string;
    connection: string;
    parameters: ParamDef[];
    columns: { name: string; type: string }[];
    version: number;
    updated_at: Date | string;
    updated_by: string | null;
    certified_at: Date | string | null;
    certified_by: string | null;
    cache_seconds: number | null;
    bases: string[];
    reads_apps: boolean;
  }>(
    `SELECT d.name, d.description, c.name AS connection, d.parameters, d.columns, d.version, d.updated_at,
            u.name AS updated_by, d.certified_at, cu.name AS certified_by, d.cache_seconds, d.bases,
            d.sql ~* '\\{\\{\\s*app\\s*:' AS reads_apps
       FROM datasets d
       JOIN connections c ON c.id = d.connection_id
       LEFT JOIN users u ON u.id = d.updated_by
       LEFT JOIN users cu ON cu.id = d.certified_by
      WHERE d.team_id = $1
      ORDER BY (d.certified_at IS NULL), d.name`,
    [teamId],
  );
  const used = await usage(db, teamId);
  return rows.map((r) => ({
    name: r.name,
    description: r.description,
    connection: r.connection,
    // It reads a tool of one of the team's applications: kept 30 seconds by default, so its dashboards stay live.
    reads_apps: r.reads_apps,
    parameters: r.parameters.length,
    columns: r.columns.length,
    used_by: (used.get(r.name) ?? []).sort((a, b) => a.title.localeCompare(b.title)),
    version: r.version,
    updated_at: new Date(r.updated_at).toISOString(),
    updated_by: r.updated_by,
    certified: r.certified_at !== null,
    certified_at: r.certified_at ? new Date(r.certified_at).toISOString() : null,
    certified_by: r.certified_by,
    // How long dashboards are served its results; null: the platform's default.
    cache_seconds: r.cache_seconds,
    // The datasets its query selects from ({{dataset:name}}), and those that select from it.
    based_on: r.bases,
    base_of: rows.filter((x) => x.bases.includes(r.name)).map((x) => x.name),
  }));
}

/** One dataset with its query, for a lead to review before certifying it. */
export async function teamDataset(db: Db, teamId: string, name: string) {
  const all = await teamDatasets(db, teamId);
  const summary = all.find((d) => d.name === name);
  const rows = await db.query<{ sql: string; parameters: ParamDef[]; columns: { name: string; type: string }[] }>(
    'SELECT sql, parameters, columns FROM datasets WHERE team_id = $1 AND name = $2',
    [teamId, name],
  );
  if (!summary || !rows[0]) throw new UserError(`There is no dataset "${name}" in this team.`, 'not_found', 'dataset.not_found', { p1: name });
  return { ...summary, sql: rows[0].sql, parameters: rows[0].parameters, columns: rows[0].columns };
}

/**
 * Dashboards (drafts, published versions and archived ones) that read a
 * dataset, or were published with one of its versions: it cannot go while they do.
 */
async function assertUnused(db: Db, teamId: string, name: string, doing: 'delete' | 'rename') {
  const exists = await db.query('SELECT 1 FROM datasets WHERE team_id = $1 AND name = $2', [teamId, name]);
  if (!exists.length) throw new UserError(`There is no dataset "${name}" in this team.`, 'not_found', 'dataset.not_found', { p1: name });
  // Datasets built on it would break: their latest query selects from it.
  const built = await db.query<{ name: string }>('SELECT name FROM datasets WHERE team_id = $1 AND $2 = ANY(bases) ORDER BY name', [teamId, name]);
  if (built.length) {
    const list = built.map((b) => b.name).join(', ');
    throw new UserError(
      `The datasets ${list} are built on "${name}". Change them first so they no longer select from it, or delete them.`,
      'invalid',
      doing === 'delete' ? 'dataset.is_base' : 'dataset.is_base_rename',
      { p1: name, p2: list },
    );
  }
  const users = (await usage(db, teamId)).get(name) ?? [];
  if (users.length) {
    const list = users.map((u) => u.title).join(', ');
    throw new UserError(
      `"${name}" is used by ${list}. Change those dashboards first, or archive and delete them.`,
      'invalid',
      doing === 'delete' ? 'dataset.in_use' : 'dataset.in_use_rename',
      { p1: name, p2: list },
    );
  }
}

/** Runs of a dataset its history shows: the latest ones. */
export const RUNS_SHOWN = 30;

/**
 * A dataset's history of runs, from the query log (as long as the
 * organization keeps it): how the last day went (runs, failures, the median
 * time) and its latest runs, each with who ran it, from where, how long it
 * took, how many rows came back and the error if it failed.
 */
export async function datasetRuns(db: Db, teamId: string, name: string) {
  const [d] = await db.query<{ id: string }>('SELECT id FROM datasets WHERE team_id = $1 AND name = $2', [teamId, name]);
  if (!d) throw new UserError(`There is no dataset "${name}" in this team.`, 'not_found', 'dataset.not_found', { p1: name });
  const [day] = await db.query<{ runs: number; failed: number; median: number | null }>(
    `SELECT count(*)::int AS runs, count(*) FILTER (WHERE error IS NOT NULL)::int AS failed,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS median
       FROM query_log WHERE dataset_id = $1 AND created_at > now() - interval '24 hours'`,
    [d.id],
  );
  const runs = await db.query<{ at: Date | string; by: string | null; source: string; duration_ms: number; rows: number | null; error: string | null }>(
    `SELECT q.created_at AS at, u.name AS by, q.source, q.duration_ms, q.row_count AS rows, q.error
       FROM query_log q LEFT JOIN users u ON u.id = q.user_id
      WHERE q.dataset_id = $1 ORDER BY q.created_at DESC LIMIT $2`,
    [d.id, RUNS_SHOWN],
  );
  return {
    day: { runs: day?.runs ?? 0, failed: day?.failed ?? 0, median_ms: day?.median === null || day?.median === undefined ? null : Math.round(Number(day.median)) },
    runs: runs.map((r) => ({ ...r, at: new Date(r.at).toISOString() })),
  };
}

/** Deletes a dataset no dashboard reads. Its past queries stay in the query log, without it. */
export async function deleteDataset(db: Db, teamId: string, name: string) {
  await assertUnused(db, teamId, name, 'delete');
  await db.transaction(async (tx) => {
    await tx.query('UPDATE query_log SET dataset_id = NULL WHERE dataset_id IN (SELECT id FROM datasets WHERE team_id = $1 AND name = $2)', [teamId, name]);
    await tx.query('DELETE FROM datasets WHERE team_id = $1 AND name = $2', [teamId, name]);
  });
}

/** Renames a dataset no dashboard reads (one that is read would break those dashboards). */
export async function renameDataset(db: Db, teamId: string, name: string, next: string) {
  if (!DATASET_NAME.test(next)) {
    throw new UserError(`Invalid dataset name "${next}". Use lowercase letters, digits and underscores, starting with a letter.`, 'invalid', 'dataset.invalid_name', { p1: next });
  }
  if (next === name) return;
  await assertUnused(db, teamId, name, 'rename');
  const taken = await db.query('SELECT 1 FROM datasets WHERE team_id = $1 AND name = $2', [teamId, next]);
  if (taken.length) throw new UserError(`There is already a dataset "${next}" in this team.`, 'invalid', 'dataset.name_taken', { p1: next });
  await db.query('UPDATE datasets SET name = $3, updated_at = now() WHERE team_id = $1 AND name = $2', [teamId, name, next]);
}

/** How long a dataset's results may be kept: not at all, a minute, five (the default), fifteen, an hour, six hours, a day. */
export const CACHE_CHOICES = [0, 10, 30, 60, 300, 900, 3600, 21600, 86400] as const;

/**
 * How long dashboards are served a dataset's results before its query runs
 * again: longer for heavy queries on data that changes slowly, nothing for
 * data that must always be live. Null goes back to the platform's default.
 */
export async function setDatasetCache(db: Db, teamId: string, name: string, seconds: unknown) {
  if (seconds !== null && !(CACHE_CHOICES as readonly unknown[]).includes(seconds)) {
    throw new UserError(`seconds must be one of ${CACHE_CHOICES.join(', ')}, or null for the default.`, 'invalid', 'dataset.bad_cache', { p1: CACHE_CHOICES.join(', ') });
  }
  const rows = await db.query('UPDATE datasets SET cache_seconds = $3 WHERE team_id = $1 AND name = $2 RETURNING name', [teamId, name, seconds]);
  if (!rows.length) throw new UserError(`There is no dataset "${name}" in this team.`, 'not_found', 'dataset.not_found', { p1: name });
}

/** Certifies a dataset as the person (a lead), or removes the certification (userId null). */
export async function setCertified(db: Db, teamId: string, name: string, userId: string | null) {
  const rows = await db.query(
    `UPDATE datasets SET certified_by = $3, certified_at = CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END
      WHERE team_id = $1 AND name = $2 RETURNING name`,
    [teamId, name, userId],
  );
  if (!rows.length) throw new UserError(`There is no dataset "${name}" in this team.`, 'not_found', 'dataset.not_found', { p1: name });
}
