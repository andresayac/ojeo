import type { Hono } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import { issueToken, listTokens, revokeToken } from '../admin.js';
import {
  acceptInvitation,
  adminScope,
  allowResetRequest,
  createPasswordReset,
  readInvitation,
  readPasswordReset,
  resetPassword,
} from '../access.js';
import { Dashboards, type PlatformServices, type VersionKind, type Visibility } from '../dashboards/service.js';
import { resetMail, trySend, type Mailer } from '../mail.js';
import { openSession, readSession, SESSION_COOKIE, signIn, signOut, switchTeam, type Session } from '../sessions.js';
import { adminRoutes } from './admin-api.js';
import { body, fail, setSessionCookie, str, type ApiApp, type Ctx } from './common.js';

/** JSON API used by the web app. Every call is scoped to the session's active team. */

export interface ApiOptions {
  publicUrl: string;
  locale: string;
  mailer?: Mailer | undefined;
}

export function apiRoutes(root: Hono, services: PlatformServices, options: ApiOptions) {
  const app = root as unknown as ApiApp;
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
    setSessionCookie(c, result, secure);
    return c.json({ ok: true });
  });

  /** Public: whether this installation sends email, so the sign-in page offers recovery. */
  app.get('/api/auth/options', (c) => c.json({ mail: Boolean(options.mailer) }));

  /** Always answers the same, so it does not reveal who has an account. */
  app.post('/api/auth/forgot', async (c) => {
    const email = (str(await body(c), 'email') ?? '').trim().toLowerCase();
    if (!options.mailer) return c.json({ ok: true, mail: false });
    if (email && allowResetRequest(email)) {
      // Not awaited: the answer takes the same time whether or not the person exists.
      void (async () => {
        try {
          const reset = await createPasswordReset(db, email);
          if (reset) {
            await trySend(options.mailer, resetMail({ to: reset.email, url: `${options.publicUrl}/reset/${reset.token}`, expiresAt: reset.expiresAt }));
          }
        } catch (err) {
          console.error('[auth] password reset', err);
        }
      })();
    }
    return c.json({ ok: true, mail: true });
  });

  app.get('/api/auth/reset/:token', async (c) => {
    const found = await readPasswordReset(db, c.req.param('token'));
    if (!found) return c.json({ error: 'This link does not work anymore. Ask for a new one.' }, 404);
    return c.json({ email: found.email });
  });

  app.post('/api/auth/reset', async (c) => {
    const b = await body(c);
    try {
      const done = await resetPassword(db, str(b, 'token') ?? '', str(b, 'password') ?? '');
      return c.json({ ok: true, email: done.email });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/invitations/:token', async (c) => {
    const inv = await readInvitation(db, c.req.param('token'));
    if (!inv) return c.json({ error: 'This invitation does not exist or was withdrawn.' }, 404);
    const s = c.get('session');
    return c.json({
      email: inv.email,
      kind: inv.kind,
      role: inv.role,
      team: inv.team,
      organization: inv.organization,
      invited_by: inv.invitedBy,
      expires_at: inv.expiresAt,
      status: inv.status,
      account_exists: inv.accountExists,
      signed_in_as: s?.email ?? null,
    });
  });

  app.post('/api/invitations/:token/accept', async (c) => {
    const s = c.get('session');
    const b = await body(c);
    try {
      if (s) {
        await acceptInvitation(db, c.req.param('token'), { userId: s.userId, email: s.email });
        return c.json({ ok: true });
      }
      const done = await acceptInvitation(db, c.req.param('token'), { name: str(b, 'name') ?? '', password: str(b, 'password') ?? '' });
      setSessionCookie(c, await openSession(db, done.userId), secure);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await signOut(db, token);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/api/me', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    const scope = await adminScope(db, s.userId);
    return c.json({
      admin: {
        installation: scope.installation,
        organizations: scope.organizations.map((o) => ({ id: o.slug, name: o.name })),
        teams: scope.teams.map((t) => ({ id: t.ref, name: t.name, organization: t.organization })),
      },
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

  adminRoutes(app, services, { publicUrl: options.publicUrl, mailer: options.mailer });
}
