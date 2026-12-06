import { createHash } from 'node:crypto';
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type OAuthClientProvider,
  type Tool,
} from '@modelcontextprotocol/client';
// Not from mcp.ts: the workspace reads applications' tools, and mcp.ts is built on the workspace.
import { SERVER_INFO } from '../server-info.js';

/**
 * Talking to an application's MCP server: only remote servers, over
 * Streamable HTTP, with a header of the team's (an API key) when it needs one.
 * Nothing here runs a program on the platform's machine.
 */

export interface AppEndpoint {
  url: string;
  /** A header sent with every request, such as Authorization or X-API-Key. */
  header?: { name: string; value: string } | undefined;
  /** A person's own account in the application, signed in with its OAuth (accounts.ts). */
  account?: OAuthClientProvider | undefined;
  timeoutMs: number;
}

/** A person's account is needed and they have not connected one, or the application no longer takes it. */
export class AccountNeeded extends Error {
  override readonly name = 'AccountNeeded';
}

/** Tools read from a server at most; more are left out. */
export const MAX_TOOLS = 200;

/**
 * Why a server could not be used: it did not answer in time, could not be
 * reached, refused the key, answered wrongly, or wants the person's own
 * account, which they have not connected (or it expired).
 */
export type AppFailure = 'timeout' | 'unreachable' | 'rejected' | 'error' | 'account';

export class AppError extends Error {
  override readonly name = 'AppError';
  constructor(
    readonly failure: AppFailure,
    message: string,
  ) {
    super(message);
  }
}

/** A tool as the server describes it, and the fingerprint of that description. */
export interface ListedTool {
  name: string;
  title: string | null;
  description: string;
  input_schema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
  hash: string;
}

/** JSON with its keys in order, so the same description always gives the same fingerprint. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** What a tool is: its name, title, description, input and annotations. A change in any of them is a new version a lead must look at. */
export function toolHash(t: Pick<ListedTool, 'name' | 'title' | 'description' | 'input_schema' | 'annotations'>): string {
  return createHash('sha256')
    .update(stable({ name: t.name, title: t.title, description: t.description, input: t.input_schema, annotations: t.annotations }))
    .digest('hex');
}

export function listedTool(t: Tool): ListedTool {
  const base = {
    name: t.name,
    title: t.title ?? (t.annotations?.title as string | undefined) ?? null,
    description: t.description ?? '',
    input_schema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
    annotations: (t.annotations as Record<string, unknown> | undefined) ?? null,
  };
  return { ...base, hash: toolHash(base) };
}

/** An error of the client, as a reason the person and the assistant can read. */
export function appFailure(err: unknown, timeoutMs: number): AppError {
  if (err instanceof AppError) return err;
  for (let e: unknown = err, i = 0; i < 4 && e instanceof Error; i++, e = e.cause) {
    if (e instanceof AccountNeeded || e instanceof UnauthorizedError) return new AppError('account', 'it asks for the person’s own account, which they have not connected (or it is no longer valid): they connect it in Security › Applications.');
  }
  if (err instanceof SdkHttpError) {
    if (err.status === 401 || err.status === 403) return new AppError('rejected', `the server refused the key (HTTP ${err.status}).`);
    return new AppError('error', `the server answered HTTP ${err.status}${err.statusText ? ` ${err.statusText}` : ''}.`);
  }
  if (err instanceof SdkError) {
    if (err.code === SdkErrorCode.RequestTimeout) return new AppError('timeout', `it did not answer within ${Math.round(timeoutMs / 1000)} s.`);
    if (err.code === SdkErrorCode.ClientHttpAuthentication || err.code === SdkErrorCode.ClientHttpForbidden) return new AppError('rejected', 'the server refused the key.');
    if (err.code === SdkErrorCode.ConnectionClosed || err.code === SdkErrorCode.SendFailed || err.code === SdkErrorCode.EraNegotiationFailed) {
      return new AppError('unreachable', `it could not be reached (${causeOf(err)}).`);
    }
    return new AppError('error', err.message);
  }
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return new AppError('timeout', `it did not answer within ${Math.round(timeoutMs / 1000)} s.`);
  if (err instanceof TypeError || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|fetch failed|other side closed/i.test(String((err as Error)?.message ?? err))) {
    return new AppError('unreachable', `it could not be reached (${causeOf(err)}).`);
  }
  return new AppError('error', err instanceof Error ? err.message : String(err));
}

function causeOf(err: unknown): string {
  let e: unknown = err;
  for (let i = 0; i < 4 && e instanceof Error; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return code;
    e = e.cause;
  }
  return err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
}

/** An open session with a server. */
export interface AppSession {
  tools(): Promise<ListedTool[]>;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** Connects to a server; the time limit covers the handshake too. */
export async function openApp(end: AppEndpoint, signal?: AbortSignal): Promise<AppSession> {
  let url: URL;
  try {
    url = new URL(end.url);
  } catch {
    throw new AppError('error', 'the address is not a valid URL.');
  }
  const client = new Client({ name: `${SERVER_INFO.name}-apps`, version: SERVER_INFO.version }, { listMaxPages: 10 });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: end.header ? { [end.header.name]: end.header.value } : {} },
    // With a person's account, the transport sends its token and refreshes it when the application says it expired.
    ...(end.account ? { authProvider: end.account } : {}),
  });
  const options = { timeout: end.timeoutMs, ...(signal ? { signal } : {}) };
  try {
    await client.connect(transport, options);
  } catch (err) {
    await client.close().catch(() => undefined);
    throw appFailure(err, end.timeoutMs);
  }
  return {
    async tools() {
      try {
        const { tools } = await client.listTools(undefined, { ...options, cacheMode: 'bypass' });
        return tools.slice(0, MAX_TOOLS).map(listedTool);
      } catch (err) {
        throw appFailure(err, end.timeoutMs);
      }
    },
    async call(name, args, callSignal) {
      try {
        return await client.callTool({ name, arguments: args }, { timeout: end.timeoutMs, ...(callSignal ? { signal: callSignal } : {}) });
      } catch (err) {
        throw appFailure(err, end.timeoutMs);
      }
    },
    async close() {
      await client.close().catch(() => undefined);
    },
  };
}
