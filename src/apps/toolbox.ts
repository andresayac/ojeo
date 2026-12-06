import { randomUUID } from 'node:crypto';
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Principal } from '../auth.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { EVIDENCE_ROWS, type EvidenceData } from '../ai/analysis.js';
import { syncTools, type AppRow, type ToolClass } from './apps.js';
import { endpointFor } from './accounts.js';
import { actionView, asData, callsToday, logCall, outcomeOf, readResult, silenceOf, type ActionRow, type ActionView, type CallOutcome } from './calls.js';
import { appFailure, openApp, type AppSession } from './client.js';
import type { AppCatalogEntry } from './search.js';

/**
 * The tools of the team's applications, as the assistant sees them (MCP-4 to
 * MCP-7, MCP-9): only the ones a lead enabled, in the version they enabled;
 * each call within its limits and logged; what comes back marked as data,
 * never instructions; an application that does not answer is said to be so,
 * quickly, so the assistant goes on without it. An action tool never runs
 * when the assistant calls it: the call is proposed to the person, who
 * confirms it (actions.ts).
 */

/** Tool names the assistant sees: app_<application>__<tool>. */
export const APP_PREFIX = 'app_';
/** Text kept as evidence when an answer is not a table. */
const EVIDENCE_TEXT_CHARS = 20_000;
const TOOL_NAME_MAX = 64;
const DESCRIPTION_MAX = 1_500;

export interface AppToolOutput {
  text: string;
  isError: boolean;
  /** What the answer can cite, in an analysis: none for a sensitive tool. */
  evidence?: EvidenceData;
  /** An action proposed to the person, waiting for them. */
  action?: ActionView;
}

export interface AppTools {
  tools: BetaTool[];
  /** The applications and the names of their tools, for the short list the model sees when the tools are searched for. */
  catalog: AppCatalogEntry[];
  has(name: string): boolean;
  /** useId: the model's id of the call, which a proposed action keeps to show beside it. */
  call(name: string, input: unknown, signal?: AbortSignal, useId?: string): Promise<AppToolOutput>;
  close(): Promise<void>;
}

interface Offered {
  exposed: string;
  app_id: string;
  app: string;
  app_row: Pick<AppRow, 'id' | 'name' | 'url' | 'header_name' | 'secret' | 'timeout_ms' | 'sign_in'>;
  name: string;
  title: string | null;
  hash: string;
  class: Extract<ToolClass, 'read' | 'sensitive' | 'action'>;
  max_per_turn: number;
  max_per_day: number;
}

export const NO_APPS: AppTools = { tools: [], catalog: [], has: () => false, call: async () => ({ text: 'No application tools here.', isError: true }), close: async () => undefined };

/** A tool's name as the model may call it: letters, digits, _ and -, at most 64. */
export function exposedName(app: string, tool: string): string {
  return `${APP_PREFIX}${app}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, TOOL_NAME_MAX);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function cell(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') {
    const s = JSON.stringify(v);
    return s.length > 500 ? `${s.slice(0, 500)}…` : s;
  }
  return v;
}

/** A list of records (or one record, or an object holding one list of records) as a table, of at most `limit` rows. */
export function tableOf(value: unknown, limit = EVIDENCE_ROWS): EvidenceData | null {
  let list: unknown = value;
  if (isRecord(value)) {
    const lists = Object.values(value).filter((v) => Array.isArray(v) && v.length > 0 && v.every(isRecord));
    if (lists.length === 1) list = lists[0];
    else if (Object.values(value).every((v) => v === null || typeof v !== 'object')) list = [value];
    else return null;
  }
  if (!Array.isArray(list) || !list.length || !list.every(isRecord)) return null;
  const records = list as Record<string, unknown>[];
  const names: string[] = [];
  for (const r of records.slice(0, 50)) for (const k of Object.keys(r)) if (!names.includes(k) && names.length < 40) names.push(k);
  const rows = records.slice(0, limit).map((r) => names.map((n) => cell(r[n])));
  const columns = names.map((name, i) => {
    const values = rows.map((r) => r[i]).filter((v) => v !== null);
    const type = values.length && values.every((v) => typeof v === 'number') ? 'Float64' : values.length && values.every((v) => typeof v === 'boolean') ? 'Bool' : 'String';
    return { name, type };
  });
  return { columns, rows, truncated: records.length > limit };
}

/** What an answer of an application can be cited as: a table when it is records, else its text. */
export function appEvidence(structured: unknown, text: string): EvidenceData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const table = tableOf(structured) ?? tableOf(parsed);
  if (table) return table;
  return { columns: [{ name: 'text', type: 'String' }], rows: [[text.slice(0, EVIDENCE_TEXT_CHARS)]], truncated: text.length > EVIDENCE_TEXT_CHARS };
}

export interface AppToolsContext {
  conversationId: string;
  /** The turn the calls belong to, kept with a proposed action. */
  turn?: number;
  /** Sensitive tools too: not when nobody is there (a run on a schedule) or in a conversation the team reads. */
  sensitive: boolean;
  /** Action tools too, proposed to the person: only in the chat, for an editor or a lead who is there. */
  actions?: boolean;
}

/** Opens the applications' tools for one person's turn. */
export async function openAppTools(services: { db: Db; pool: { box: SecretBox }; publicUrl?: string | undefined }, who: Principal, ctx: AppToolsContext): Promise<AppTools> {
  const { db } = services;
  const rows = await db.query<Omit<Offered, 'exposed' | 'app_row'> & { app_description: string } & Offered['app_row'] & { description: string; input_schema: Record<string, unknown> }>(
    `SELECT a.id AS app_id, a.name AS app, a.description AS app_description, a.url, a.header_name, a.secret, a.timeout_ms, a.sign_in,
            t.name, t.title, t.description, t.input_schema, t.hash, t.class, t.max_per_turn, t.max_per_day
       FROM apps a JOIN app_tools t ON t.app_id = a.id
      WHERE a.team_id = $1 AND t.class IN ('read', 'sensitive', 'action') AND t.approved_hash = t.hash
      ORDER BY a.name, t.name`,
    [who.teamId],
  );
  const offered = new Map<string, Offered>();
  const tools: BetaTool[] = [];
  const catalog: AppCatalogEntry[] = [];
  for (const r of rows) {
    if (r.class === 'sensitive' && !ctx.sensitive) continue;
    if (r.class === 'action' && !ctx.actions) continue;
    const exposed = exposedName(r.app, r.name);
    const schema = r.input_schema;
    // The API takes an object as a tool's input; a tool asking for anything else is left out.
    if (offered.has(exposed) || (schema['type'] !== undefined && schema['type'] !== 'object')) continue;
    offered.set(exposed, {
      exposed,
      app_id: r.app_id,
      app: r.app,
      app_row: { id: r.app_id, name: r.app, url: r.url, header_name: r.header_name, secret: r.secret, timeout_ms: r.timeout_ms, sign_in: r.sign_in },
      name: r.name,
      title: r.title,
      hash: r.hash,
      class: r.class,
      max_per_turn: r.max_per_turn,
      max_per_day: r.max_per_day,
    });
    const about = [
      r.class === 'action'
        ? `An action in the team's application "${r.app}"${r.app_description ? ` (${r.app_description})` : ''}: it changes something there, so it does not run when you call it. The person sees the call with its arguments and confirms or rejects it; you learn the outcome with their next message. Call it once, with every argument filled in, then tell the person what it will do and stop.`
        : `From the team's application "${r.app}"${r.app_description ? ` (${r.app_description})` : ''}, read only.`,
      r.class === 'sensitive' ? 'Sensitive: what it returns stays in this conversation and is never copied into anything shared.' : '',
      r.title ?? '',
      r.description,
    ]
      .filter(Boolean)
      .join(' ');
    tools.push({
      name: exposed,
      description: about.length > DESCRIPTION_MAX ? `${about.slice(0, DESCRIPTION_MAX)}…` : about,
      input_schema: { ...schema, type: 'object' } as BetaTool['input_schema'],
    });
    // Rows come ordered by application, so each one's tools follow each other.
    const entry = catalog.at(-1);
    if (entry?.app === r.app) entry.tools.push(r.name);
    else catalog.push({ app: r.app, description: r.app_description, tools: [r.name] });
  }
  if (!offered.size) return NO_APPS;

  /** One session per application for the turn, opened on its first call; its tools are checked against the approved versions. */
  const sessions = new Map<string, Promise<{ session: AppSession; hashes: Map<string, string> }>>();
  const perTurn = new Map<string, number>();

  const sessionOf = (t: Offered) => {
    let s = sessions.get(t.app_id);
    if (!s) {
      s = (async () => {
        // The person's own account where the application asks for it (accounts.ts).
        const session = await openApp(await endpointFor({ db, box: services.pool.box, publicUrl: services.publicUrl ?? '' }, t.app_row, who.userId));
        try {
          const listed = await session.tools();
          // What changed is recorded at once: the lead sees it waiting, and it is not offered again.
          await syncTools(db, t.app_id, listed);
          return { session, hashes: new Map(listed.map((l) => [l.name, l.hash])) };
        } catch (err) {
          await session.close();
          throw err;
        }
      })();
      sessions.set(t.app_id, s);
      // A failed opening is tried again on the next call, unless the application is taken as silent.
      s.catch(() => sessions.delete(t.app_id));
    }
    return s;
  };

  const log = (t: Offered, outcome: CallOutcome, details: { ms?: number; error?: string; bytes?: number; args: unknown }) =>
    logCall(db, {
      teamId: who.teamId,
      appId: t.app_id,
      app: t.app,
      tool: t.name,
      userId: who.userId,
      conversationId: ctx.conversationId,
      outcome,
      ...details,
      args: t.class === 'sensitive' ? null : details.args,
    });

  /** The assistant asked for an action: it waits for the person, who sees exactly these arguments. */
  const propose = async (t: Offered, args: Record<string, unknown>, useId: string): Promise<AppToolOutput> => {
    const rows = await db.query<ActionRow>(
      `INSERT INTO app_actions (id, conversation_id, turn, tool_use_id, team_id, app_id, app, tool, title, tool_hash, args)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [randomUUID(), ctx.conversationId, ctx.turn ?? 0, useId, who.teamId, t.app_id, t.app, t.name, t.title, t.hash, JSON.stringify(args)],
    );
    const action = actionView(rows[0]!);
    return {
      text: `Proposed to the person, waiting for them: ${t.exposed} has NOT run. They see the call with its arguments and confirm or reject it; you learn the outcome with their next message. Tell them in one or two sentences what it will do, and do not call it again for the same thing.`,
      isError: false,
      action,
    };
  };

  return {
    tools,
    catalog,
    has: (name) => offered.has(name),
    async call(name, input, signal, useId) {
      const t = offered.get(name);
      if (!t) return { text: `${name} is not available.`, isError: true };
      const args = isRecord(input) ? input : {};
      const refuse = async (text: string) => {
        await log(t, 'refused', { error: text, args });
        return { text, isError: true };
      };
      const without = 'Go on without it, and say in your answer what you could not verify because of it.';
      const used = perTurn.get(name) ?? 0;
      if (used >= t.max_per_turn) return refuse(`${name} was already used ${used} times for this question, which is its limit. Go on with what you have.`);
      perTurn.set(name, used + 1);
      if (t.class === 'action') return propose(t, args, useId ?? '');
      const today = await callsToday(db, t.app_id, t.name);
      if (today >= t.max_per_day) return refuse(`${name} reached the ${t.max_per_day} calls a day the team allows it. ${without}`);
      const silence = silenceOf(t.app_id);
      const left = silence.left();
      if (left > 0) {
        const text = `The application "${t.app}" did not answer a moment ago; the platform tries it again in ${left} s. ${without}`;
        await log(t, 'unreachable', { error: text, args });
        return { text, isError: true };
      }
      const started = performance.now();
      try {
        const { session, hashes } = await sessionOf(t);
        const now = hashes.get(t.name);
        if (now === undefined) return refuse(`The application "${t.app}" no longer offers ${t.name}. ${without}`);
        if (now !== t.hash) return refuse(`${name} changed since a team lead enabled it, so it is off until they look at it again. ${without}`);
        const result = await session.call(t.name, args, signal);
        silence.answered();
        const ms = Math.round(performance.now() - started);
        const { text, structured } = readResult(result);
        const bytes = Buffer.byteLength(text);
        const sensitive = t.class === 'sensitive';
        const wrapped = asData(t.app, t.name, text, { sensitive });
        // What a sensitive tool sent back, even an error, may hold personal data: the conversation stays its owner's.
        if (sensitive) await db.query('UPDATE conversations SET sensitive_at = COALESCE(sensitive_at, now()) WHERE id = $1', [ctx.conversationId]);
        if (result.isError) {
          await log(t, 'error', { ms, error: sensitive ? 'The tool answered with an error.' : text, bytes, args });
          return { text: `The application "${t.app}" answered with an error.\n${wrapped}`, isError: true };
        }
        await log(t, 'ok', { ms, bytes, args });
        if (sensitive) return { text: wrapped, isError: false };
        return { text: wrapped, isError: false, evidence: appEvidence(structured, text) };
      } catch (err) {
        const ms = Math.round(performance.now() - started);
        if (signal?.aborted) {
          await log(t, 'error', { ms, error: 'Stopped.', args });
          throw err;
        }
        const failure = appFailure(err, t.app_row.timeout_ms);
        if (failure.failure === 'timeout' || failure.failure === 'unreachable') silence.missed();
        await log(t, outcomeOf(failure), { ms, error: failure.message, args });
        return { text: `The application "${t.app}" could not be used: ${failure.message} ${without}`, isError: true };
      }
    },
    async close() {
      await Promise.allSettled(
        [...sessions.values()].map(async (s) => {
          const open = await s.catch(() => null);
          await open?.session.close();
        }),
      );
    },
  };
}
