import { randomUUID } from 'node:crypto';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { AppError, openApp, type AppEndpoint, type ListedTool } from './client.js';

/**
 * The team's other applications (MCP-2 to MCP-5): a lead registers an
 * application's MCP server, the platform reads the tools it offers, and the
 * lead decides about each one: read (the assistant may use it), sensitive (it
 * may, but what it returns stays in the conversation), action (it changes
 * something: the assistant proposes each call and the person confirms it) or
 * blocked. What the server declares is only a
 * suggestion, and a tool nobody decided about is not used. A decision holds
 * for the version of the tool it was made on.
 */

export const TOOL_CLASSES = ['read', 'sensitive', 'action', 'blocked'] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];
/** What the assistant may do with a tool now. */
export type ToolStatus = 'unclassified' | 'enabled' | 'changed' | 'blocked';

/** An application's name: short, as it goes into the names of its tools (app_<name>__<tool>). */
const NAME = /^[a-z][a-z0-9_]{0,23}$/;
/** Headers the transport sets itself, or that would change how the request travels. */
const RESERVED_HEADERS = new Set(['host', 'content-type', 'content-length', 'accept', 'connection', 'transfer-encoding', 'cookie', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']);
export const DEFAULT_TIMEOUT_S = 30;
export const MAX_TIMEOUT_S = 120;
export const DEFAULT_PER_TURN = 5;
export const DEFAULT_PER_DAY = 200;
/** Calls of a team shown in its administration. */
export const CALLS_SHOWN = 50;

export interface AppRow {
  id: string;
  team_id: string;
  name: string;
  description: string;
  url: string;
  header_name: string | null;
  secret: string | null;
  timeout_ms: number;
  checked_at: string | Date | null;
  /** Who the application sees asking: the team's key, or each person's own account (accounts.ts). */
  sign_in: 'team' | 'person' | 'person_or_team';
}

export interface AppToolRow {
  id: string;
  app_id: string;
  name: string;
  title: string | null;
  description: string;
  input_schema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
  hash: string;
  class: ToolClass | null;
  approved_hash: string | null;
  approved_at: string | Date | null;
  max_per_turn: number;
  max_per_day: number;
}

/** What the server's annotations suggest; the lead decides. Null when they say nothing either way. */
export function suggestion(annotations: Record<string, unknown> | null): ToolClass | null {
  if (annotations?.['readOnlyHint'] === true) return 'read';
  if (annotations?.['readOnlyHint'] === false || annotations?.['destructiveHint'] === true) return 'action';
  return null;
}

export function statusOf(t: Pick<AppToolRow, 'class' | 'hash' | 'approved_hash'>): ToolStatus {
  if (!t.class) return 'unclassified';
  if (t.approved_hash !== t.hash) return 'changed';
  return t.class === 'blocked' ? 'blocked' : 'enabled';
}

/** An application's address: http or https, with no user or password in it (they go in the header). */
export function appUrl(raw: string): string {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UserError('Give the address of the MCP server, starting with https://.', 'invalid', 'app.bad_url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UserError('Give the address of the MCP server, starting with https://.', 'invalid', 'app.bad_url');
  if (url.username || url.password) throw new UserError('Put the key in the header, not in the address.', 'invalid', 'app.url_credentials');
  return url.toString();
}

function headerName(raw: string): string {
  const name = raw.trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
    throw new UserError(`"${name}" cannot be the header: use one such as Authorization or X-API-Key.`, 'invalid', 'app.bad_header', { p1: name });
  }
  return name;
}

export function endpointOf(box: SecretBox, app: Pick<AppRow, 'url' | 'header_name' | 'secret' | 'timeout_ms'>): AppEndpoint {
  return {
    url: app.url,
    timeoutMs: app.timeout_ms,
    ...(app.header_name && app.secret ? { header: { name: app.header_name, value: box.open(app.secret) } } : {}),
  };
}

/** Why the server could not be used, in the person's language. */
export function unusable(err: AppError, timeoutMs: number): UserError {
  switch (err.failure) {
    case 'timeout':
      return new UserError(`The server did not answer within ${Math.round(timeoutMs / 1000)} s.`, 'invalid', 'app.timeout', { p1: Math.round(timeoutMs / 1000) });
    case 'unreachable':
      return new UserError(`The server could not be reached: ${err.message}`, 'invalid', 'app.unreachable', { p1: err.message });
    case 'rejected':
      return new UserError('The server refused the key: check the header and its value.', 'invalid', 'app.rejected');
    case 'account':
      return new UserError('The application asks for your own account: connect it in Security › Applications.', 'invalid', 'app.account');
    default:
      return new UserError(`The server did not answer as an MCP server does: ${err.message}`, 'invalid', 'app.failed', { p1: err.message });
  }
}

/** Connects and reads the tools; a server that cannot be used is a UserError saying why. */
export async function readTools(end: AppEndpoint): Promise<ListedTool[]> {
  try {
    const session = await openApp(end);
    try {
      return await session.tools();
    } finally {
      await session.close();
    }
  } catch (err) {
    if (err instanceof AppError) throw unusable(err, end.timeoutMs);
    throw err;
  }
}

/**
 * Brings the stored tools up to what the server offers now: new ones come in
 * undecided, changed ones keep the decision on their earlier version (so they
 * are off until a lead looks again), and ones it no longer offers go.
 */
export async function syncTools(db: Db, appId: string, listed: ListedTool[]): Promise<{ added: string[]; changed: string[]; removed: string[] }> {
  return db.transaction(async (tx) => {
    const stored = new Map((await tx.query<{ name: string; hash: string }>('SELECT name, hash FROM app_tools WHERE app_id = $1', [appId])).map((r) => [r.name, r.hash]));
    const added: string[] = [];
    const changed: string[] = [];
    for (const t of listed) {
      const before = stored.get(t.name);
      if (before === undefined) {
        added.push(t.name);
        await tx.query(
          `INSERT INTO app_tools (id, app_id, name, title, description, input_schema, annotations, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (app_id, name) DO NOTHING`,
          [randomUUID(), appId, t.name, t.title, t.description, JSON.stringify(t.input_schema), t.annotations ? JSON.stringify(t.annotations) : null, t.hash],
        );
      } else if (before !== t.hash) {
        changed.push(t.name);
        await tx.query('UPDATE app_tools SET title = $3, description = $4, input_schema = $5, annotations = $6, hash = $7 WHERE app_id = $1 AND name = $2', [
          appId,
          t.name,
          t.title,
          t.description,
          JSON.stringify(t.input_schema),
          t.annotations ? JSON.stringify(t.annotations) : null,
          t.hash,
        ]);
      }
    }
    const offered = new Set(listed.map((t) => t.name));
    const removed = [...stored.keys()].filter((n) => !offered.has(n));
    if (removed.length) await tx.query('DELETE FROM app_tools WHERE app_id = $1 AND name = ANY($2)', [appId, removed]);
    await tx.query('UPDATE apps SET checked_at = now() WHERE id = $1', [appId]);
    return { added, changed, removed };
  });
}

async function findApp(db: Db, teamId: string, name: string): Promise<AppRow> {
  const rows = await db.query<AppRow>('SELECT * FROM apps WHERE team_id = $1 AND name = $2', [teamId, name]);
  if (!rows[0]) throw new UserError(`The application "${name}" does not exist in this team.`, 'not_found', 'app.not_found', { p1: name });
  return rows[0];
}

function timeoutMs(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_S) {
    throw new UserError(`The time limit must be a whole number from 1 to ${MAX_TIMEOUT_S}.`, 'invalid', 'number.range', { p1: 'The time limit', p2: 1, p3: MAX_TIMEOUT_S });
  }
  return seconds * 1000;
}

export interface AppInput {
  teamId: string;
  by: string;
  name: string;
  description?: string | undefined;
  url: string;
  /** The header to send and its value; both, or neither. */
  header_name?: string | undefined;
  secret?: string | undefined;
  timeout_s?: number | undefined;
  /** Who the application sees asking: the team's key (default), or each person's own account. */
  sign_in?: string | undefined;
}

const SIGN_IN_VALUES = ['team', 'person', 'person_or_team'] as const;

function signInOf(value: string | undefined, fallback: AppRow['sign_in']): AppRow['sign_in'] {
  if (value === undefined) return fallback;
  if (!(SIGN_IN_VALUES as readonly string[]).includes(value)) {
    throw new UserError('Choose who the application sees asking: team, person or person_or_team.', 'invalid', 'app.bad_sign_in');
  }
  return value as AppRow['sign_in'];
}

/**
 * Registers an application, once its server answers with its tools. Returns
 * how many tools it offers. One used with each person's account and no key
 * of the team's is kept without its tools: a lead connects their account
 * (Security › Applications) and its tools are read with it.
 */
export async function createApp(db: Db, box: SecretBox, input: AppInput): Promise<{ tools: number; needs_account?: true }> {
  const name = input.name.trim();
  if (!NAME.test(name)) {
    throw new UserError('The name is lowercase letters, digits and _, starting with a letter, at most 24.', 'invalid', 'app.bad_name');
  }
  const url = appUrl(input.url);
  const header = input.header_name?.trim() ? headerName(input.header_name) : null;
  const secret = input.secret ?? '';
  if (header && !secret) throw new UserError('Give the value of the header.', 'invalid', 'app.secret_required');
  const timeout = timeoutMs(input.timeout_s) ?? DEFAULT_TIMEOUT_S * 1000;
  const signIn = signInOf(input.sign_in, 'team');
  if ((await db.query('SELECT 1 FROM apps WHERE team_id = $1 AND name = $2', [input.teamId, name])).length) {
    throw new UserError(`The team already has an application called "${name}".`, 'invalid', 'app.exists', { p1: name });
  }
  // Without a key of the team's, an application of personal accounts is read with a lead's account, once connected.
  const later = signIn !== 'team' && !header;
  const listed = later ? [] : await readTools({ url, timeoutMs: timeout, ...(header ? { header: { name: header, value: secret } } : {}) });
  const id = randomUUID();
  await db.query(
    `INSERT INTO apps (id, team_id, name, description, url, header_name, secret, timeout_ms, created_by, sign_in) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, input.teamId, name, (input.description ?? '').trim().slice(0, 500), url, header, header ? box.seal(secret) : null, timeout, input.by, signIn],
  );
  await syncTools(db, id, listed);
  return { tools: listed.length, ...(later ? { needs_account: true } : {}) };
}

/**
 * Changes an application. Its key is sent only to the address it was given
 * for: a new address needs the key again. The server must answer before the
 * change is kept; its tools are read again.
 */
export async function updateApp(
  db: Db,
  box: SecretBox,
  input: {
    teamId: string;
    name: string;
    description?: string | undefined;
    url?: string | undefined;
    header_name?: string | null | undefined;
    secret?: string | undefined;
    timeout_s?: number | undefined;
    sign_in?: string | undefined;
  },
): Promise<{ added: string[]; changed: string[]; removed: string[] }> {
  const app = await findApp(db, input.teamId, input.name);
  const url = input.url !== undefined ? appUrl(input.url) : app.url;
  const header = input.header_name === null || input.header_name?.trim() === '' ? null : input.header_name !== undefined ? headerName(input.header_name) : app.header_name;
  let secret: string | null = null;
  if (header) {
    if (input.secret) secret = input.secret;
    else if (app.secret && url === app.url) secret = box.open(app.secret);
    else if (app.secret) throw new UserError('Type the header’s value again: a key is only sent to the address it was given for.', 'invalid', 'app.secret_again');
    else throw new UserError('Give the value of the header.', 'invalid', 'app.secret_required');
  }
  const timeout = timeoutMs(input.timeout_s) ?? app.timeout_ms;
  const signIn = signInOf(input.sign_in, app.sign_in);
  // A new address forgets the accounts and the platform's registration there: they belonged to the old one.
  const moved = url !== app.url;
  // Without a key of the team's, an application of personal accounts keeps its tools until a lead's account reads them again.
  const listed = signIn !== 'team' && !header ? null : await readTools({ url, timeoutMs: timeout, ...(header && secret ? { header: { name: header, value: secret } } : {}) });
  await db.query(
    `UPDATE apps SET description = $2, url = $3, header_name = $4, secret = $5, timeout_ms = $6, sign_in = $7,
            oauth_client = CASE WHEN $8 THEN NULL ELSE oauth_client END, updated_at = now() WHERE id = $1`,
    [app.id, input.description !== undefined ? input.description.trim().slice(0, 500) : app.description, url, header, header && secret ? box.seal(secret) : null, timeout, signIn, moved],
  );
  if (moved) await db.query('DELETE FROM app_accounts WHERE app_id = $1', [app.id]);
  return listed ? syncTools(db, app.id, listed) : { added: [], changed: [], removed: [] };
}

export async function deleteApp(db: Db, teamId: string, name: string): Promise<void> {
  const app = await findApp(db, teamId, name);
  await db.query('DELETE FROM apps WHERE id = $1', [app.id]);
}

/**
 * Reads the server's tools again: what is new, what changed, what it no
 * longer offers. With the team's key, or through the endpoint given (a lead's
 * own account, for an application without one).
 */
export async function refreshApp(
  db: Db,
  box: SecretBox,
  teamId: string,
  name: string,
  endpoint?: (app: AppRow) => Promise<AppEndpoint>,
): Promise<{ added: string[]; changed: string[]; removed: string[] }> {
  const app = await findApp(db, teamId, name);
  const end = app.sign_in !== 'team' && !app.secret && endpoint ? await endpoint(app) : endpointOf(box, app);
  return syncTools(db, app.id, await readTools(end));
}

/** An application of the team by name: its row. */
export async function appNamed(db: Db, teamId: string, name: string): Promise<AppRow> {
  return findApp(db, teamId, name);
}

/** A lead's decision about one tool, for the version it has now, and its limits. */
export async function classifyTool(
  db: Db,
  input: { teamId: string; app: string; tool: string; class: string; by: string; max_per_turn?: number | undefined; max_per_day?: number | undefined },
): Promise<{ status: ToolStatus }> {
  if (!(TOOL_CLASSES as readonly string[]).includes(input.class)) {
    throw new UserError('Choose read, sensitive, action or blocked.', 'invalid', 'app.bad_class');
  }
  const limit = (n: number | undefined, label: string, max: number) => {
    if (n === undefined) return null;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new UserError(`${label} must be a whole number from 1 to ${max}.`, 'invalid', 'number.range', { p1: label, p2: 1, p3: max });
    return n;
  };
  const perTurn = limit(input.max_per_turn, 'Calls per question', 50);
  const perDay = limit(input.max_per_day, 'Calls per day', 100_000);
  const app = await findApp(db, input.teamId, input.app);
  const rows = await db.query<AppToolRow>(
    `UPDATE app_tools SET class = $3, approved_hash = hash, approved_by = $4, approved_at = now(),
            max_per_turn = COALESCE($5, max_per_turn), max_per_day = COALESCE($6, max_per_day)
      WHERE app_id = $1 AND name = $2 RETURNING *`,
    [app.id, input.tool, input.class, input.by, perTurn, perDay],
  );
  if (!rows[0]) throw new UserError(`The application "${input.app}" offers no tool "${input.tool}".`, 'not_found', 'app.no_tool', { p1: input.app, p2: input.tool });
  return { status: statusOf(rows[0]) };
}

/** Tools decided together at most. */
export const MAX_BULK_TOOLS = 200;

/** The same decision about several tools of an application, each for the version it has now; their limits stay. */
export async function classifyTools(db: Db, input: { teamId: string; app: string; tools: string[]; class: string; by: string }): Promise<{ decided: number }> {
  if (!(TOOL_CLASSES as readonly string[]).includes(input.class)) {
    throw new UserError('Choose read, sensitive, action or blocked.', 'invalid', 'app.bad_class');
  }
  const names = [...new Set(input.tools)];
  if (!names.length || names.length > MAX_BULK_TOOLS) {
    throw new UserError(`Choose from 1 to ${MAX_BULK_TOOLS} tools.`, 'invalid', 'app.bulk_count', { p1: MAX_BULK_TOOLS });
  }
  const app = await findApp(db, input.teamId, input.app);
  return db.transaction(async (tx) => {
    const rows = await tx.query<{ name: string }>(
      `UPDATE app_tools SET class = $3, approved_hash = hash, approved_by = $4, approved_at = now()
        WHERE app_id = $1 AND name = ANY($2) RETURNING name`,
      [app.id, names, input.class, input.by],
    );
    const missing = names.filter((n) => !rows.some((r) => r.name === n));
    // All or none: a name it does not offer (any more) undoes the rest.
    if (missing.length) throw new UserError(`The application "${input.app}" offers no tool "${missing[0]}".`, 'not_found', 'app.no_tool', { p1: input.app, p2: missing[0]! });
    return { decided: rows.length };
  });
}

export interface AppCallRow {
  at: string;
  app: string;
  tool: string;
  by: string | null;
  outcome: 'ok' | 'error' | 'timeout' | 'unreachable' | 'refused';
  error: string | null;
  duration_ms: number;
  bytes: number;
  /** Null for a sensitive tool's call: its arguments are not kept. */
  args: unknown;
  /** What made it: the assistant, an action a person confirmed, or a dataset (a dashboard). */
  source: 'assistant' | 'action' | 'dataset';
}

/** The team's applications, their tools and what was decided about each, and the latest calls. */
export async function listApps(db: Db, teamId: string) {
  const apps = await db.query<AppRow & { created_by_name: string | null; accounts: number }>(
    `SELECT a.*, u.name AS created_by_name, (SELECT count(*)::int FROM app_accounts c WHERE c.app_id = a.id) AS accounts
       FROM apps a LEFT JOIN users u ON u.id = a.created_by WHERE a.team_id = $1 ORDER BY a.name`,
    [teamId],
  );
  const tools = await db.query<AppToolRow & { approved_by_name: string | null; calls_24h: number; failed_24h: number }>(
    `SELECT t.*, u.name AS approved_by_name,
            (SELECT count(*)::int FROM app_calls c WHERE c.app_id = t.app_id AND c.tool = t.name AND c.created_at > now() - interval '1 day' AND c.outcome <> 'refused') AS calls_24h,
            (SELECT count(*)::int FROM app_calls c WHERE c.app_id = t.app_id AND c.tool = t.name AND c.created_at > now() - interval '1 day' AND c.outcome NOT IN ('ok', 'refused')) AS failed_24h
       FROM app_tools t JOIN apps a ON a.id = t.app_id LEFT JOIN users u ON u.id = t.approved_by
      WHERE a.team_id = $1 ORDER BY t.name`,
    [teamId],
  );
  const calls = await db.query<AppCallRow & { at: string | Date }>(
    `SELECT c.created_at AS at, c.app, c.tool, u.name AS by, c.outcome, c.error, c.duration_ms, c.bytes, c.args, c.source
       FROM app_calls c LEFT JOIN users u ON u.id = c.user_id
      WHERE c.team_id = $1 ORDER BY c.created_at DESC, c.id DESC LIMIT ${CALLS_SHOWN}`,
    [teamId],
  );
  return {
    apps: apps.map((a) => ({
      name: a.name,
      description: a.description,
      url: a.url,
      header_name: a.header_name,
      has_secret: a.secret !== null,
      timeout_s: Math.round(a.timeout_ms / 1000),
      sign_in: a.sign_in,
      // People of the team who connected their own account in it.
      accounts: a.accounts,
      checked_at: a.checked_at ? new Date(a.checked_at).toISOString() : null,
      created_by: a.created_by_name,
      tools: tools
        .filter((t) => t.app_id === a.id)
        .map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          input_schema: t.input_schema,
          class: t.class,
          status: statusOf(t),
          suggestion: suggestion(t.annotations),
          approved_by: t.approved_by_name,
          approved_at: t.approved_at ? new Date(t.approved_at).toISOString() : null,
          max_per_turn: t.max_per_turn,
          max_per_day: t.max_per_day,
          calls_24h: t.calls_24h,
          failed_24h: t.failed_24h,
        })),
    })),
    calls: calls.map((c) => ({ ...c, at: new Date(c.at).toISOString() })),
  };
}

/** Tools of the team's applications waiting for a lead: new ones and changed ones. */
export async function toolsWaiting(db: Db, teamId: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM app_tools t JOIN apps a ON a.id = t.app_id
      WHERE a.team_id = $1 AND (t.class IS NULL OR t.approved_hash IS DISTINCT FROM t.hash)`,
    [teamId],
  );
  return rows[0]?.n ?? 0;
}
