import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { issueToken, listTokens, revokeToken } from '../admin.js';
import { Dashboards, type PlatformServices, type VersionKind, type Visibility } from '../dashboards/service.js';
import { isUserError } from '../errors.js';
import { readSession, SESSION_COOKIE, signIn, signOut, switchTeam, type Session } from '../sessions.js';

/** JSON API used by the web app. Every call is scoped to the session's active team. */

export interface ApiOptions {
  publicUrl: string;
  locale: string;
}

type Ctx = Context<{ Variables: { parsedBody?: unknown; session?: Session } }>;

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const parsed = c.get('parsedBody');
  if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  try {
    const value: unknown = await c.req.json();
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function fail(c: Ctx, err: unknown) {
  if (isUserError(err)) {
    return c.json({ error: err.message }, err.kind === 'not_found' ? 404 : err.kind === 'forbidden' ? 403 : 400);
  }
  console.error('[api]', err);
  return c.json({ error: 'Unexpected server error.' }, 500);
}

export function apiRoutes(root: Hono, services: PlatformServices, options: ApiOptions) {
  const app = root as unknown as Hono<{ Variables: { parsedBody?: unknown; session?: Session } }>;
  const db = services.db;
  const secure = options.publicUrl.startsWith('https://');
  const allowedOrigins = new Set([new URL(options.publicUrl).origin]);

  // Cross-site requests cannot change anything: state-changing calls must come from our own pages.
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      const own = new URL(c.req.url).origin;
      if (!origin || (origin !== own && !allowedOrigins.has(origin))) {
        return c.json({ error: 'Cross-site request refused.' }, 403);
      }
    }
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? await readSession(db, token) : null;
    if (session) c.set('session', session);
    await next();
  });

  const needSession = (c: Ctx): Session | null => c.get('session') ?? null;

  app.post('/api/auth/login', async (c) => {
    const b = await body(c);
    const email = typeof b['email'] === 'string' ? b['email'] : '';
    const password = typeof b['password'] === 'string' ? b['password'] : '';
    const result = email && password ? await signIn(db, email, password) : null;
    if (!result) return c.json({ error: 'Wrong email or password.' }, 401);
    setCookie(c, SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      path: '/',
      expires: result.expires,
    });
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await signOut(db, token);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/api/me', (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    return c.json({
      user: { name: s.name, email: s.email },
      teams: s.teams.map(({ ref, name, organization, role }) => ({ id: ref, name, organization, role })),
      active_team: s.principal ? `${s.principal.organizationSlug}/${s.principal.teamSlug}` : null,
      locale: options.locale,
      mcp_url: `${options.publicUrl}/mcp`,
    });
  });

  app.post('/api/me/team', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    const team = (await body(c))['team'];
    if (typeof team !== 'string' || !(await switchTeam(db, s, team))) return c.json({ error: 'You are not a member of that team.' }, 400);
    return c.json({ ok: true });
  });

  /** Everything below needs a session with an active team. */
  const withTeam = (c: Ctx) => {
    const s = needSession(c);
    if (!s) return { error: c.json({ error: 'Not signed in.' }, 401) };
    if (!s.principal) return { error: c.json({ error: 'You are not a member of any team yet.' }, 403) };
    return { session: s, dashboards: new Dashboards(services, s.principal) };
  };

  app.get('/api/dashboards', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const scope = c.req.query('scope');
    try {
      return c.json(
        await ctx.dashboards.list({
          scope: scope === 'mine' || scope === 'team' || scope === 'shared' ? scope : 'all',
          ...(c.req.query('q') ? { query: c.req.query('q')! } : {}),
          ...(c.req.query('area') ? { area: c.req.query('area')! } : {}),
        }),
      );
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/dashboards/:name', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const v = c.req.query('version');
    try {
      const dashboard = await ctx.dashboards.get(c.req.param('name'), v === 'draft' || v === 'published' ? v : undefined);
      return c.json({ ...dashboard, frame_plugins: await ctx.dashboards.pluginScripts(), locale: options.locale });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/dashboards/:name/data', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const v = c.req.query('version') as VersionKind | undefined;
    const { version: _version, fresh, ...values } = c.req.queries();
    try {
      return c.json(
        await ctx.dashboards.data(c.req.param('name'), v === 'draft' || v === 'published' ? v : undefined, values, c.req.raw.signal, {
          fresh: fresh?.[0] === '1',
        }),
      );
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/dashboards/:name/publish', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const visibility = (await body(c))['visibility'];
    if (visibility !== 'private' && visibility !== 'team') return c.json({ error: 'visibility must be private or team.' }, 400);
    try {
      return c.json(await ctx.dashboards.publish(c.req.param('name'), visibility as Visibility));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/tokens', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const p = ctx.session.principal!;
    const tokens = await listTokens(db, { userId: p.userId, teamId: p.teamId });
    return c.json({
      tokens: tokens.map((t) => ({
        prefix: t.prefix,
        name: t.name,
        created_at: new Date(t.created_at).toISOString(),
        last_used_at: t.last_used_at ? new Date(t.last_used_at).toISOString() : null,
      })),
    });
  });

  app.post('/api/tokens', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const p = ctx.session.principal!;
    const name = (await body(c))['name'];
    const t = await issueToken(db, { userId: p.userId, teamId: p.teamId, name: typeof name === 'string' ? name : undefined });
    return c.json({ token: t.token, prefix: t.prefix, mcp_url: `${options.publicUrl}/mcp` });
  });

  app.delete('/api/tokens/:prefix', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      await revokeToken(db, c.req.param('prefix'), { userId: ctx.session.principal!.userId });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });
}
