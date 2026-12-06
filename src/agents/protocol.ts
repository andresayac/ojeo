import { UserError } from '../errors.js';
import type { ConnectionSettings } from '../connectors/types.js';

/**
 * What the platform and a database agent say to each other (FUE-11). The
 * agent runs in the network of a database the platform cannot reach, and
 * only ever calls out: it asks for work (a long poll), runs each job with
 * the platform's own connector for that kind of database, and sends back the
 * answer. A job is one operation of a connector, with the connection's
 * settings and credential, so area users and checks work as on a direct
 * connection.
 */

/** Where agents reach the platform. */
export const AGENT_PATH = '/agent/v1';
/** How long the platform holds a request for work before answering that there is none. */
export const POLL_HOLD_MS = 25_000;
/** An agent that has not asked for work for this long is taken as not connected. */
export const ONLINE_MS = 45_000;
/** Jobs handed to an agent in one answer, at most. */
export const MAX_BATCH = 16;
/** The kinds of database an agent reaches: the platform's own. */
export const AGENT_KINDS = ['clickhouse', 'postgres', 'mysql'] as const;

export type AgentOp = 'listDatabases' | 'listTables' | 'describeTable' | 'sampleRows' | 'query';

export interface AgentJob {
  op: AgentOp;
  kind: string;
  settings: ConnectionSettings;
  password: string;
  /** The operation's arguments, as the connector takes them (without a signal). */
  args: unknown[];
}

/** An error as it crosses the wire: enough to tell the person what went wrong, as on a direct connection. */
export interface WireError {
  message: string;
  name?: string;
  /** A database's or the network's code (ECONNREFUSED, 28P01, ER_ACCESS_DENIED_ERROR…). */
  code?: string | number;
  statusCode?: number;
  /** A UserError of the connector: its kind, code and values. */
  user?: { kind: 'invalid' | 'forbidden' | 'not_found'; code?: string; params?: Record<string, string | number> };
}

export type AgentAnswer = { ok: true; value: unknown } | { ok: false; error: WireError };

export function toWire(err: unknown): WireError {
  if (err instanceof UserError) {
    return {
      message: err.message,
      name: 'UserError',
      user: { kind: err.kind, ...(err.code ? { code: err.code } : {}), ...(err.params ? { params: err.params } : {}) },
    };
  }
  const e = err as { message?: unknown; name?: unknown; code?: unknown; statusCode?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return {
    message: typeof e?.message === 'string' ? e.message.slice(0, 2_000) : String(err).slice(0, 2_000),
    ...(typeof e?.name === 'string' ? { name: e.name } : {}),
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(typeof e?.statusCode === 'number' ? { statusCode: e.statusCode } : {}),
  };
}

/** The error the agent sent, as the connector would have thrown it here. */
export function fromWire(w: WireError): Error {
  if (w.user) return new UserError(w.message, w.user.kind, w.user.code, w.user.params);
  const err = new Error(w.message) as Error & { code?: string | number; statusCode?: number };
  if (w.name) err.name = w.name;
  if (w.code !== undefined) err.code = w.code;
  if (w.statusCode !== undefined) err.statusCode = w.statusCode;
  return err;
}

/** JSON of an answer: values a database driver may give (big integers, dates) as text. */
export function answerJson(answer: AgentAnswer): string {
  return JSON.stringify(answer, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
}
