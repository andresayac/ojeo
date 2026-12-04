import type { Context, Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { isUserError } from '../errors.js';
import { SESSION_COOKIE, type Session } from '../sessions.js';

/** Pieces shared by the web API modules. */

export type Vars = { Variables: { parsedBody?: unknown; session?: Session } };
export type Ctx = Context<Vars>;
export type ApiApp = Hono<Vars>;

export async function body(c: Ctx): Promise<Record<string, unknown>> {
  const parsed = c.get('parsedBody');
  if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  try {
    const value: unknown = await c.req.json();
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function str(b: Record<string, unknown>, key: string): string | undefined {
  const v = b[key];
  return typeof v === 'string' ? v : undefined;
}

export function fail(c: Ctx, err: unknown) {
  if (isUserError(err)) {
    return c.json(
      { error: err.message, ...(err.code ? { code: err.code, params: err.params ?? {} } : {}) },
      err.kind === 'not_found' ? 404 : err.kind === 'forbidden' ? 403 : 400,
    );
  }
  console.error('[api]', err);
  return c.json({ error: 'Unexpected server error.' }, 500);
}

export function setSessionCookie(c: Ctx, session: { token: string; expires: Date }, secure: boolean) {
  setCookie(c, SESSION_COOKIE, session.token, { httpOnly: true, sameSite: 'Lax', secure, path: '/', expires: session.expires });
}
