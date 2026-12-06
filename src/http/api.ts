import type { Hono } from 'hono';
import { audit } from '../audit.js';
import { accountsOf, disconnect, endpointFor, finishSignIn, SIGN_IN_CALLBACK, startSignIn } from '../apps/accounts.js';
import { appNamed, refreshApp } from '../apps/apps.js';
import { isUserError, UserError } from '../errors.js';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createOrganization, createTeam, issueToken, listTokens, revokeToken } from '../admin.js';
import {
  acceptInvitation,
  addOrganizationAdmin,
  adminScope,
  canManageOrganization,
  canManageTeam,
  isInstallationAdmin,
  allowResetRequest,
  createPasswordReset,
  readInvitation,
  readPasswordReset,
  resetPassword,
} from '../access.js';
import { Dashboards, type FilterValues, type VersionRef, type Visibility } from '../dashboards/service.js';
import { DashboardComments, type CommentNotice } from '../dashboards/comments.js';
import { commentMail } from '../dashboards/comment-mail.js';
import { TeamShares } from '../dashboards/team-shares.js';
import { layoutOf } from '../dashboards/layout.js';
import { bundleOf, TeamComponents } from '../team-components.js';
import { teamDesignChoices } from '../design-systems.js';
import type { Principal } from '../auth.js';
import { Schedules } from '../schedules/service.js';
import { Investigations } from '../investigations/service.js';
import { resetMail, trySend, type Mailer } from '../mail.js';
import { openSession, readSession, SESSION_COOKIE, signIn, signOut, switchTeam, type Session } from '../sessions.js';
import { hashToken } from '../crypto.js';
import { confirmSetup, enrollTicket, finishEnrollment, finishWithCode, issueTicket, newRecovery, secondStep, startSetup, turnOff, twoFactorStatus } from '../two-factor.js';
import { addressKey, clientAddress, Limiter } from '../limiter.js';
import { finishSso, passwordAllowed, SSO_BROWSER_COOKIE, SSO_CALLBACK_PATH, SSO_STATE_MINUTES, ssoOption, startSso } from '../sso.js';
import type { checkApiKey } from '../ai/agent.js';
import type { checkOpenAiKey } from '../ai/openai-compatible.js';
import type { McpServices } from '../mcp.js';
import type { PageRenderer } from '../render.js';
import { adminRoutes } from './admin-api.js';
import { chatRoutes, type ChatApiOptions } from './chat-api.js';
import { filesRoutes } from './files-api.js';
import { body, fail, setSessionCookie, str, type ApiApp, type Ctx } from './common.js';
import { dataFileName, toCsv } from './csv.js';
import { pluginKinds } from '../connectors/kinds.js';
import { numberNodes } from '../dashboards/nodes.js';
import { approveBundle, readPage, type PageFile } from '../pages.js';
import { savePage } from '../page-upload.js';
import { pageView } from './pages.js';
import { filterDependencies, type DashboardDoc } from '../dashboards/validate.js';
import {
  countShareUse,
  createShareLink,
  embedFilters,
  isUnlocked,
  listShareLinks,
  openShareLink,
  revokeShareLink,
  shareLinksEnabled,
  unlockShareLink,
  type OpenedLink,
} from '../shares.js';
import { TouchEditSchema } from '../dashboards/touch.js';

/** Routes that do not act on the active team, so a window showing another team may call them. */
const TEAM_FREE_PATH = /^\/api\/(auth|shared|me|invitations|setup|admin)(\/|$)/;

/** A frame's script of the team's own components; none when the team has none. Never cached: approvals change it. */
function script(c: Ctx, code: string | null): Response {
  if (code === null) return c.json({ error: 'This team has no components of its own.' }, 404);
  return new Response(code, {
    headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  });
}

/** Single sign-ons started from one address in 15 minutes: each keeps a state for ten minutes. */
const SSO_STARTS = new Limiter('sso-start', 30, 15 * 60_000);

/** JSON API used by the web app. Every call is scoped to the session's active team. */

export interface ApiOptions {
  publicUrl: string;
  locale: string;
  mailer?: Mailer | undefined;
  /** Prints dashboards as PDF for scheduled deliveries. */
  pdf?: PageRenderer | undefined;
  /** The assistant's model client and key check; tests replace them. */
  ai?: (ChatApiOptions & { checkKey?: typeof checkApiKey | undefined; checkOpenAiKey?: typeof checkOpenAiKey | undefined }) | undefined;
  /** Reverse proxies in front of the platform (TRUST_PROXY): where a visitor's address is read. */
  trustProxy?: number | undefined;
}

/** The address of the connection, as @hono/node-server hands it over. */
function socketAddress(env: unknown): string | undefined {
  type Bindings = { incoming?: { socket?: { remoteAddress?: string } } };
  const e = env as (Bindings & { server?: Bindings }) | undefined;
  return (e?.incoming ?? e?.server?.incoming)?.socket?.remoteAddress;
}

/** A page's files as an upload sends them: each with its path and its bytes in base64, or one zip in base64. */
function uploadedPage(b: Record<string, unknown>): { files?: PageFile[]; zip?: Buffer } {
  if (typeof b['zip'] === 'string') return { zip: Buffer.from(b['zip'], 'base64') };
  if (Array.isArray(b['files'])) {
    return {
      files: b['files'].flatMap((f) => {
        const r = f && typeof f === 'object' ? (f as Record<string, unknown>) : {};
        return typeof r['path'] === 'string' && typeof r['data'] === 'string' ? [{ path: r['path'], content: Buffer.from(r['data'], 'base64') }] : [];
      }),
    };
  }
  throw new UserError('Send the page: its files, or a zip.', 'invalid', 'page.nothing');
}

export function apiRoutes(root: Hono, services: McpServices, options: ApiOptions) {
  const app = root as unknown as ApiApp;
  const db = services.db;
  const secure = options.publicUrl.startsWith('https://');
  const allowedOrigins = new Set([new URL(options.publicUrl).origin]);
  const trustProxy = options.trustProxy ?? 0;
  let proxyHinted = false;
  /** Where a request comes from, for the brakes on guessing. Undefined when the server cannot tell. */
  const addressOf = (c: Ctx): string | undefined => {
    const forwarded = c.req.header('x-forwarded-for');
    if (forwarded && !trustProxy && !proxyHinted) {
      proxyHinted = true;
      console.warn(
        '[api] A request came with X-Forwarded-For while TRUST_PROXY is 0. If the platform runs behind a reverse proxy, set TRUST_PROXY to the number of proxies: until then every visitor counts as the proxy for the brakes on guessing. Without a proxy, leave it at 0.',
      );
    }
    return clientAddress(socketAddress(c.env), forwarded, trustProxy);
  };

  // Cross-site requests cannot change anything: state-changing calls must come from our own pages.
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      const own = new URL(c.req.url).origin;
      if (!origin || (origin !== own && !allowedOrigins.has(origin))) {
        return c.json({ error: 'Cross-site request refused.' }, 403);
      }
      // A body that says it is JSON and is not is refused, instead of being read as
      // empty: a cut-off request must not turn settings off or clear them.
      if ((c.req.header('content-type') ?? '').includes('application/json')) {
        const text = await c.req.text();
        if (text.trim()) {
          try {
            JSON.parse(text);
          } catch {
            return c.json({ error: 'The request body is not valid JSON.', code: 'request.bad_json' }, 400);
          }
        }
      }
    }
    const token = getCookie(c, SESSION_COOKIE);
    const session = token && token.length <= 100 ? await readSession(db, token) : null;
    if (session) c.set('session', session);
    // The active team lives on the session, shared by every window of the browser.
    // A window that still shows another team says which one it means; it is told
    // instead of acting on a team it is not showing.
    const shown = c.req.header('x-team');
    if (shown && session && !TEAM_FREE_PATH.test(c.req.path)) {
      const active = session.principal ? `${session.principal.organizationSlug}/${session.principal.teamSlug}` : '';
      if (shown !== active) {
        return c.json({ error: 'Your active team changed in another window. The page reloads with that team.', code: 'team.changed' }, 409);
      }
    }
    await next();
  });

  const needSession = (c: Ctx): Session | null => c.get('session') ?? null;

  app.post('/api/auth/login', async (c) => {
    const b = await body(c);
    const email = typeof b['email'] === 'string' ? b['email'] : '';
    const password = typeof b['password'] === 'string' ? b['password'] : '';
    try {
      // A right password still does not open a session where the person's organization signs in only with its provider.
      const onlySso = async (userId: string, address: string) => {
        if (!(await passwordAllowed(db, userId, address))) {
          throw new UserError('Your organization signs in with single sign-on: use its button instead of a password.', 'forbidden', 'auth.sso_required');
        }
      };
      const result = email && password ? await signIn(db, email, password, addressOf(c), onlySso) : null;
      if (!result) return c.json({ error: 'Wrong email or password.' }, 401);
      // The password was right; a code (or setting it up) comes next, with this ticket.
      if ('twoFactor' in result) return c.json({ two_factor: result.twoFactor, ticket: result.ticket });
      setSessionCookie(c, result, secure);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---- two-step sign-in: the code after the password, or setting it up when the organization requires it ----

  const ticketOf = (b: Record<string, unknown>) => (typeof b['ticket'] === 'string' ? b['ticket'] : '');
  const codeOf = (b: Record<string, unknown>) => (typeof b['code'] === 'string' ? b['code'] : '');

  app.post('/api/auth/two-factor', async (c) => {
    const b = await body(c);
    try {
      const done = await finishWithCode(db, services.pool.box, ticketOf(b), codeOf(b));
      setSessionCookie(c, await openSession(db, done.userId), secure);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/auth/two-factor/setup', async (c) => {
    try {
      return c.json(await enrollTicket(db, services.pool.box, ticketOf(await body(c))));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The first code turns it on and finishes the sign-in; the recovery codes come in this answer only. */
  app.post('/api/auth/two-factor/setup/confirm', async (c) => {
    const b = await body(c);
    try {
      const done = await finishEnrollment(db, services.pool.box, ticketOf(b), codeOf(b));
      setSessionCookie(c, await openSession(db, done.userId), secure);
      return c.json({ recovery_codes: done.recovery_codes });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Public: whether this installation sends email, so the sign-in page offers recovery, and its single sign-on. */
  app.get('/api/auth/options', async (c) => {
    try {
      return c.json({ mail: Boolean(options.mailer), locale: options.locale, sso: await ssoOption(db) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * Starts a single sign-on: the address of the organization's provider, for
   * the page to go to, and a cookie that ties the sign-in to this browser.
   * With an email, the provider of its domain.
   */
  app.post('/api/auth/sso/start', async (c) => {
    try {
      const from = addressOf(c);
      if (!(await SSO_STARTS.take(db, from ? (addressKey(from) ?? 'unknown') : 'unknown'))) {
        return c.json({ error: 'Too many sign-ins started from here. Wait a few minutes.', code: 'sso.too_many' }, 429);
      }
      const email = str(await body(c), 'email');
      const started = await startSso(db, { email, publicUrl: options.publicUrl });
      setCookie(c, SSO_BROWSER_COOKIE, started.browser, { httpOnly: true, sameSite: 'Lax', secure, path: '/api/auth/sso', maxAge: SSO_STATE_MINUTES * 60 });
      return c.json({ url: started.url });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * Where the provider sends people back. A good sign-in opens a session and
   * goes home; anything else goes back to the sign-in page, which says why
   * (by the error's code), so nothing of the provider's answer is shown raw.
   */
  app.get(SSO_CALLBACK_PATH, async (c) => {
    const back = (code: string) => c.redirect(`/login?sso=${encodeURIComponent(code)}`, 303);
    const browser = getCookie(c, SSO_BROWSER_COOKIE) ?? '';
    deleteCookie(c, SSO_BROWSER_COOKIE, { path: '/api/auth/sso', secure });
    c.header('referrer-policy', 'no-referrer');
    c.header('cache-control', 'no-store');
    // The person said no, or the provider could not sign them in.
    if (c.req.query('error')) return back(c.req.query('error') === 'access_denied' ? 'sso.denied' : 'sso.provider_error');
    try {
      const done = await finishSso(db, services.pool.box, {
        state: c.req.query('state') ?? '',
        code: c.req.query('code') ?? '',
        browser,
        publicUrl: options.publicUrl,
      });
      setSessionCookie(c, await openSession(db, done.userId), secure);
      return c.redirect('/', 303);
    } catch (err) {
      if (isUserError(err)) return back(err.code ?? 'sso.failed');
      console.error('[sso]', err);
      return back('sso.failed');
    }
  });

  /** Always answers the same, so it does not reveal who has an account. */
  app.post('/api/auth/forgot', async (c) => {
    const email = (str(await body(c), 'email') ?? '').trim().toLowerCase();
    if (!options.mailer) return c.json({ ok: true, mail: false });
    let allowed: boolean;
    try {
      // The brakes do not depend on whether the person exists, so waiting for them reveals nothing.
      allowed = Boolean(email) && (await allowResetRequest(db, email, addressOf(c)));
    } catch (err) {
      return fail(c, err);
    }
    if (allowed) {
      // Not awaited: the answer takes the same time whether or not the person exists.
      void (async () => {
        try {
          const reset = await createPasswordReset(db, email);
          if (reset) {
            await trySend(
              options.mailer,
              resetMail(
                { to: reset.email, url: `${options.publicUrl}/reset/${reset.token}`, expiresAt: reset.expiresAt },
                { locale: options.locale, timeZone: services.timeZone },
              ),
            );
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
      // Joining an organization that requires two-step sign-in: setting it up comes before the first session.
      const step = await secondStep(db, done.userId);
      if (step !== 'none') return c.json({ two_factor: step, ticket: await issueTicket(db, done.userId, step) });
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

  /**
   * First run: an installation admin who belongs to no team yet creates the
   * organization and its first team in one step, as their admin and lead, and
   * starts working in that team.
   */
  app.post('/api/setup', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      if (!(await isInstallationAdmin(db, s.userId))) {
        throw new UserError('Only an installation admin sets up the first organization.', 'forbidden', 'setup.not_admin');
      }
      if (s.teams.length) throw new UserError('You already work in a team.', 'invalid', 'setup.done');
      const b = await body(c);
      // All of it or nothing: a refused team name must not leave an organization behind.
      const { org, team, organizationId, teamId } = await db.transaction(async (tx) => {
        const org = await createOrganization(tx, { name: str(b, 'organization') ?? '' });
        await addOrganizationAdmin(tx, { organization: org.slug, email: s.email });
        const team = await createTeam(tx, { organization: org.slug, name: str(b, 'team') ?? '' });
        await tx.query('INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)', [team.id, s.userId, 'lead']);
        await tx.query('UPDATE sessions SET active_team_id = $2 WHERE id = $1', [s.sessionId, team.id]);
        await tx.query('UPDATE users SET last_team_id = $2 WHERE id = $1', [s.userId, team.id]);
        return { org, team, organizationId: org.id, teamId: team.id };
      });
      await audit(db, { organizationId, teamId, actorId: s.userId, action: 'setup', target: `${org.slug}/${team.slug}`, details: { organization: org.name, team: team.name } });
      return c.json({ organization: org.slug, team: `${org.slug}/${team.slug}` });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** What is left before the active team can make its first dashboard, and who can do each step. */
  app.get('/api/getting-started', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const who = ctx.session.principal!;
      const [connections, ai, dashboards] = await Promise.all([
        db.query<{ n: number }>('SELECT count(*)::int AS n FROM connections WHERE team_id = $1', [who.teamId]),
        db.query<{ n: number }>('SELECT count(*)::int AS n FROM organization_ai WHERE organization_id = $1', [who.organizationId]),
        db.query<{ n: number }>('SELECT count(*)::int AS n FROM dashboards WHERE team_id = $1', [who.teamId]),
      ]);
      return c.json({
        team: `${who.organizationSlug}/${who.teamSlug}`,
        organization: who.organizationSlug,
        connection: connections[0]!.n > 0,
        ai: ai[0]!.n > 0,
        dashboard: dashboards[0]!.n > 0,
        can_connect: await canManageTeam(db, who.userId, who.teamId),
        can_set_ai: await canManageOrganization(db, who.userId, who.organizationId),
        can_import: Boolean(services.files) && who.role !== 'viewer',
      });
    } catch (err) {
      return fail(c, err);
    }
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
      // Formats plugins add to download data in, besides CSV, and kinds of database for the connection form.
      data_formats: dataFormats(),
      connection_kinds: pluginKinds().map((k) => ({ kind: k.kind, title: k.title, description: k.description, schemes: k.schemes, example: k.example, credentials: k.credentials })),
    });
  });

  // ---- the person's own accounts in the team's applications (MCP-10) ----

  const accountServices = () => ({ db, box: services.pool.box, publicUrl: options.publicUrl });

  /** The team's applications that use each person's account, and whether this person connected theirs. */
  app.get('/api/me/apps', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const p = ctx.session.principal!;
    return c.json({ apps: await accountsOf(db, p.teamId, p.userId) });
  });

  /** Starts signing in to an application as oneself: where to send the browser. */
  app.post('/api/me/apps/:name/sign-in', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const p = ctx.session.principal!;
    try {
      const row = await appNamed(db, p.teamId, c.req.param('name'));
      return c.json(await startSignIn(accountServices(), row, p.userId));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/me/apps/:name', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const p = ctx.session.principal!;
    try {
      const row = await appNamed(db, p.teamId, c.req.param('name'));
      await disconnect(db, row.id, p.userId);
      await audit(db, { organizationId: p.organizationId, teamId: p.teamId, actorId: p.userId, action: 'app.account_disconnect', target: row.name });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * The application sends the person back here with a code: their account is
   * kept, and they land on their applications. A lead who connects one whose
   * tools were never read (no key of the team's) has them read with it.
   */
  app.get(SIGN_IN_CALLBACK, async (c) => {
    const s = needSession(c);
    if (!s) return c.redirect('/login');
    const q = c.req.query();
    const back = (params: Record<string, string>) => c.redirect(`/security?${new URLSearchParams(params).toString()}#apps`);
    if (q['error']) return back({ app_error: String(q['error_description'] ?? q['error']).slice(0, 200) });
    try {
      const row = await finishSignIn(accountServices(), { state: q['state'] ?? '', code: q['code'] ?? '', userId: s.userId });
      const p = s.principal;
      if (p && p.teamId === row.team_id) {
        await audit(db, { organizationId: p.organizationId, teamId: p.teamId, actorId: p.userId, action: 'app.account_connect', target: row.name });
        const tools = await db.query('SELECT 1 FROM app_tools WHERE app_id = $1 LIMIT 1', [row.id]);
        if (p.role === 'lead' && !tools.length) {
          await refreshApp(db, services.pool.box, p.teamId, row.name, (r) => endpointFor(accountServices(), r, p.userId)).catch((err: unknown) =>
            console.error('[apps] reading tools with a lead account', err instanceof Error ? err.message : err),
          );
        }
      }
      return back({ app: row.name });
    } catch (err) {
      return back({ app_error: err instanceof Error ? err.message.slice(0, 200) : 'The sign-in did not work.' });
    }
  });

  // ---- the person's own two-step sign-in ----

  /** Recorded in the activity log of the organization the person is working in. */
  const twoFactorAudit = async (s: Session, action: string) => {
    if (s.principal) await audit(db, { organizationId: s.principal.organizationId, teamId: s.principal.teamId, actorId: s.userId, action, target: s.email });
  };

  app.get('/api/me/two-factor', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      return c.json(await twoFactorStatus(db, s.userId));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/me/two-factor/setup', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      return c.json(await startSetup(db, services.pool.box, s.userId, s.email));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Turns it on with a code; the person's other sessions close, so every browser signs in with a code from now on. */
  app.post('/api/me/two-factor/confirm', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      const done = await confirmSetup(db, services.pool.box, s.userId, codeOf(await body(c)));
      await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [s.userId, hashToken(getCookie(c, SESSION_COOKIE) ?? '')]);
      await twoFactorAudit(s, 'two_factor.on');
      return c.json(done);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/me/two-factor/recovery', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      const done = await newRecovery(db, services.pool.box, s.userId, codeOf(await body(c)));
      await twoFactorAudit(s, 'two_factor.recovery');
      return c.json(done);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/me/two-factor/off', async (c) => {
    const s = needSession(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      await turnOff(db, services.pool.box, s.userId, codeOf(await body(c)));
      await twoFactorAudit(s, 'two_factor.off');
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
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

  // ---------------------------------------------------------------- comments

  /** Threads of comments still open on a dashboard (the caller already checked it may see it). */
  const openComments = async (teamId: string, slug: string) => {
    const [r] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM dashboard_comments c JOIN dashboards d ON d.id = c.dashboard_id
        WHERE d.team_id = $1 AND d.slug = $2 AND c.thread_id IS NULL AND c.resolved_at IS NULL AND c.deleted_at IS NULL`,
      [teamId, slug],
    );
    return r?.n ?? 0;
  };

  /** Emails about a comment: to the people mentioned, and to those who wrote in its thread before. */
  const tellAbout = async (slug: string, title: string, author: string, block: string, body: string, threadId: string, notices: CommentNotice[]) => {
    for (const n of notices) {
      await trySend(
        options.mailer,
        commentMail({
          to: n.to,
          why: n.why,
          author,
          dashboard: title,
          block,
          body,
          url: `${options.publicUrl.replace(/\/+$/, '')}/d/${encodeURIComponent(slug)}?comments=${threadId}`,
          language: options.locale,
        }),
      );
    }
  };

  const commentsOf = (c: Ctx) => {
    const ctx = withTeam(c);
    if (ctx.error) return { error: ctx.error };
    return { who: ctx.session.principal!, comments: new DashboardComments(services, ctx.session.principal!), dashboards: ctx.dashboards };
  };

  /** The threads of comments on a dashboard's blocks, and the people a comment may mention. */
  app.get('/api/dashboards/:name/comments', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      const name = c.req.param('name');
      const list = await ctx.comments.list(name);
      const people = (await ctx.comments.people(name)).map(({ id, name: n }) => ({ id, name: n, me: id === ctx.who.userId }));
      return c.json({ ...list, people });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A new thread on a block. */
  app.post('/api/dashboards/:name/comments', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      const name = c.req.param('name');
      const b = await body(c);
      const { thread, notices } = await ctx.comments.start(name, { block: b['block'], body: b['body'], mentions: b['mentions'] });
      const title = (await ctx.dashboards.get(name)).doc.title;
      await tellAbout(name, title, ctx.who.userName, thread.block, thread.comments[0]!.body ?? '', thread.id, notices);
      return c.json({ thread });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/dashboards/:name/comments/:thread/replies', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      const name = c.req.param('name');
      const b = await body(c);
      const { thread, notices } = await ctx.comments.reply(name, c.req.param('thread'), { body: b['body'], mentions: b['mentions'] });
      const title = (await ctx.dashboards.get(name)).doc.title;
      await tellAbout(name, title, ctx.who.userName, thread.block, thread.comments.at(-1)!.body ?? '', thread.id, notices);
      return c.json({ thread });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.patch('/api/dashboards/:name/comments/:comment', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      const b = await body(c);
      return c.json({ thread: await ctx.comments.edit(c.req.param('name'), c.req.param('comment'), { body: b['body'], mentions: b['mentions'] }) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/dashboards/:name/comments/:comment', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await ctx.comments.remove(c.req.param('name'), c.req.param('comment')));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put('/api/dashboards/:name/comments/:thread/resolved', async (c) => {
    const ctx = commentsOf(c);
    if (ctx.error) return ctx.error;
    try {
      const on = (await body(c))['resolved'] === true;
      return c.json({ thread: await ctx.comments.resolve(c.req.param('name'), c.req.param('thread'), on) });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The team's areas, to file a dashboard under. */
  app.get('/api/areas', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json({ areas: await ctx.dashboards.areas() });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Archive, restore, delete for good, duplicate and move: each is recorded in the audit log. */
  const housekeeping = (
    path: string,
    method: 'post' | 'put' | 'delete',
    action: string,
    run: (ctx: { dashboards: Dashboards }, name: string, b: Record<string, unknown>) => Promise<{ name: string } & Record<string, unknown>>,
    details: (result: Record<string, unknown>, name: string) => Record<string, unknown> = () => ({}),
  ) => {
    app[method](path, async (c) => {
      const ctx = withTeam(c);
      if (ctx.error) return ctx.error;
      try {
        const name = c.req.param('name') ?? '';
        const result = await run(ctx, name, method === 'delete' ? {} : await body(c));
        const who = ctx.session.principal!;
        await audit(db, { organizationId: who.organizationId, teamId: who.teamId, actorId: who.userId, action, target: result.name, details: details(result, name) });
        return c.json(result);
      } catch (err) {
        return fail(c, err);
      }
    });
  };
  housekeeping('/api/dashboards/:name/archive', 'post', 'dashboard.archive', (ctx, name) => ctx.dashboards.archive(name), (r) => ({ title: r['title'] }));
  housekeeping('/api/dashboards/:name/restore', 'post', 'dashboard.restore', (ctx, name) => ctx.dashboards.restore(name), (r) => ({ title: r['title'] }));
  housekeeping('/api/dashboards/:name', 'delete', 'dashboard.delete', (ctx, name) => ctx.dashboards.remove(name), (r) => ({ title: r['title'] }));
  // Offered as a template of the team, with what it is good for; or no longer.
  housekeeping(
    '/api/dashboards/:name/template',
    'put',
    'dashboard.template',
    (ctx, name, b) => ctx.dashboards.setTemplate(name, typeof b['note'] === 'string' ? b['note'] : ''),
    (r) => ({ title: r['title'], note: r['note'] }),
  );
  housekeeping('/api/dashboards/:name/template', 'delete', 'dashboard.untemplate', (ctx, name) => ctx.dashboards.setTemplate(name, null), (r) => ({ title: r['title'] }));

  /** The template gallery: the team's own and those other teams share with it, each with the shape of its page. */
  app.get('/api/templates', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const shares = new TeamShares(services, ctx.session.principal!);
      const shared = [];
      for (const r of (await shares.received()).filter((s) => s.mode === 'template')) {
        const tpl = await shares.template(r.id).catch(() => null);
        if (!tpl) continue;
        shared.push({
          id: r.id,
          title: tpl.title,
          team: r.team,
          shared_by: r.shared_by,
          shared_at: r.shared_at,
          description: tpl.doc.description ?? null,
          layout: layoutOf(tpl.doc.html, tpl.doc.tabs),
        });
      }
      return c.json({ team: await ctx.dashboards.templates(), shared });
    } catch (err) {
      return fail(c, err);
    }
  });
  housekeeping(
    '/api/dashboards/:name/duplicate',
    'post',
    'dashboard.duplicate',
    (ctx, name, b) => ctx.dashboards.duplicate(name, { name: str(b, 'name')?.trim() || undefined, copyLabel: str(b, 'copy_label') ?? 'copy' }),
    (r) => ({ from: r['from'] }),
  );
  housekeeping(
    '/api/dashboards/:name/area',
    'put',
    'dashboard.move',
    (ctx, name, b) => ctx.dashboards.move(name, typeof b['area'] === 'string' && b['area'] ? b['area'] : null),
    (r) => ({ area: r['area'] }),
  );

  app.get('/api/dashboards', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const scope = c.req.query('scope');
    try {
      return c.json(
        await ctx.dashboards.list({
          scope: scope === 'mine' || scope === 'team' || scope === 'shared' || scope === 'archived' ? scope : 'all',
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
    try {
      const dashboard = await ctx.dashboards.get(c.req.param('name'), versionOf(c.req.query('version')));
      const region = await ctx.dashboards.regionOf(dashboard.doc);
      return c.json({
        ...dashboard,
        // The page as the frame draws it: every element numbered, so a selection can name it.
        frame_html: numberNodes(dashboard.doc.html),
        frame_plugins: await ctx.dashboards.pluginScripts(),
        filter_deps: followedFilters(dashboard.doc),
        // Numbers, dates and money as the team reads them.
        locale: region.locale,
        currency: region.currency,
        // Colors, type and styles: the design system its look names, else the team's; null for the platform's look.
        design: await ctx.dashboards.designOf(dashboard.doc),
        // The team's own components, as this version draws them: the frame's script, by its address and hash.
        frame_components: await ctx.dashboards.ownComponents(dashboard.version.kind, '/api/components/own/{mode}.js'),
        // Threads of comments on its blocks still open.
        open_comments: await openComments(ctx.session.principal!.teamId, c.req.param('name')),
        // A page made outside the platform: where its files are, and for editors what they are.
        page: await pageView(db, services.pool.box, dashboard.doc, {
          teamId: ctx.session.principal!.teamId,
          ...(dashboard.can_edit || ctx.session.principal!.role === 'lead' ? { detail: { lead: ctx.session.principal!.role === 'lead' } } : {}),
        }),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * A page made outside the platform, uploaded: its files (base64), or a zip.
   * It becomes a draft of a new dashboard, or of the one named, which keeps
   * what it had unless the page's manifest says otherwise.
   */
  app.post('/api/pages', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const b = await body(c);
      const page = readPage(uploadedPage(b));
      const saved = await savePage(
        db,
        ctx.dashboards,
        ctx.session.principal!,
        page,
        {
          name: str(b, 'name'),
          title: str(b, 'title'),
          area: str(b, 'area'),
          ...(typeof b['base_version'] === 'number' ? { baseVersion: b['base_version'] } : {}),
        },
        'web',
      );
      return c.json(saved, saved.status === 'created' ? 201 : 200);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A team lead allows the page a dashboard draws: it may then reach the sites it names and open links. */
  app.post('/api/dashboards/:name/page/allow', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    const name = c.req.param('name');
    try {
      const bundle = str(await body(c), 'bundle') ?? '';
      // Only page files this dashboard draws, in a version the lead can see.
      const drawn = new Set<string>();
      for (const ref of ['draft', 'published'] as const) {
        try {
          const d = await ctx.dashboards.get(name, ref);
          if (d.doc.page) drawn.add(d.doc.page.bundle);
        } catch (err) {
          if (!(err instanceof UserError)) throw err;
        }
      }
      if (!drawn.has(bundle)) throw new UserError(`"${name}" does not draw these page files.`, 'not_found', 'page.not_found');
      const info = await approveBundle(db, who, bundle);
      await audit(db, { organizationId: who.organizationId, teamId: who.teamId, actorId: who.userId, action: 'page.allow', target: name, details: { sites: info.sites, files: info.files } });
      return c.json({ allowed: true, sites: info.sites });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * The list filters whose choices follow another list or search filter, and
   * which ones: changing one of those clears the choices that follow it, in
   * the page (a period that changes keeps them; the server leaves out any
   * that are no longer choices).
   */
  const followedFilters = (doc: DashboardDoc): Record<string, string[]> => {
    const kinds = new Map((doc.filters ?? []).map((f) => [f.name, f.type]));
    const out: Record<string, string[]> = {};
    for (const [name, parents] of filterDependencies(doc)) {
      const followed = parents.filter((p) => kinds.get(p) === 'list' || kinds.get(p) === 'search');
      if (followed.length) out[name] = followed;
    }
    return out;
  };

  /** draft, published, or an earlier version by number. */
  const versionOf = (v: string | undefined): VersionRef | undefined =>
    v === 'draft' || v === 'published' ? v : v && /^\d{1,6}$/.test(v) ? Number(v) : undefined;

  /** Splits a data request's query: filter values, detail-list inputs (in.NAME) and options. */
  const dataQuery = (c: Ctx) => {
    const { version, fresh, tab, ...rest } = c.req.queries();
    const values: Record<string, string[]> = {};
    const inputs: Record<string, string> = {};
    for (const [key, list] of Object.entries(rest)) {
      if (key.startsWith('in.')) inputs[key.slice(3)] = list[0] ?? '';
      else values[key] = list;
    }
    return {
      kind: versionOf(version?.[0]),
      fresh: fresh?.[0] === '1',
      tab: tab?.[0],
      values,
      inputs,
    };
  };

  /**
   * Rows as a file to download: CSV, or the format a plugin adds that the
   * request names (?format=xlsx). The name is made of its parts and the day.
   */
  /** Formats plugins add, as the web app offers them next to CSV. */
  const dataFormats = () => (services.serverPlugins?.formats ?? []).map(({ id, title, extension }) => ({ id, title, extension }));

  const dataResponse = async (
    c: Ctx,
    o: { name: string[]; title: string; columns: { name: string; type?: string }[]; rows: unknown[][]; truncated: boolean; locale?: string | undefined },
  ) => {
    const id = c.req.query('format') || 'csv';
    const locale = o.locale ?? options.locale;
    const day = new Date().toISOString().slice(0, 10);
    const common = { 'cache-control': 'no-store', ...(o.truncated ? { 'x-truncated': '1' } : {}) };
    if (id === 'csv') {
      return c.body(toCsv(o.columns, o.rows, locale), 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${dataFileName('csv', ...o.name, day)}"`,
        ...common,
      });
    }
    const format = services.serverPlugins?.format(id);
    if (!format) throw new UserError(`There is no format "${id}". Formats: csv${(services.serverPlugins?.formats ?? []).map((f) => `, ${f.id}`).join('')}.`, 'invalid', 'format.unknown', { p1: id });
    const bytes = await services.serverPlugins!.write(id, { title: o.title, columns: o.columns, rows: o.rows, locale });
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': format.contentType,
      'content-disposition': `attachment; filename="${dataFileName(format.extension, ...o.name, day)}"`,
      ...common,
    });
  };

  app.get('/api/dashboards/:name/data', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const q = dataQuery(c);
    try {
      return c.json(await ctx.dashboards.data(c.req.param('name'), q.kind, q.values, c.req.raw.signal, { fresh: q.fresh, tab: q.tab }));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** One data source as CSV, with the current filters. */
  app.get('/api/dashboards/:name/csv/:source', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const q = dataQuery(c);
    try {
      const name = c.req.param('name');
      const r = await ctx.dashboards.sourceRows(name, q.kind, q.values, c.req.param('source'), c.req.raw.signal);
      const { locale } = await ctx.dashboards.regionOf({});
      return await dataResponse(c, { name: [name, r.label], title: r.label, columns: r.columns, rows: r.rows, truncated: r.truncated, locale });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The rows behind a figure (a detail list), as JSON or CSV. */
  app.get('/api/dashboards/:name/drill/:drill', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const q = dataQuery(c);
    try {
      const r = await ctx.dashboards.drill(c.req.param('name'), q.kind, q.values, c.req.param('drill'), q.inputs, c.req.raw.signal);
      return c.json({
        label: r.label,
        columns: r.columns.map(({ name, type }) => ({ name, type, title: r.headers[name] ?? name })),
        rows: r.rows,
        truncated: r.truncated,
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/dashboards/:name/drill/:drill/csv', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const q = dataQuery(c);
    try {
      const name = c.req.param('name');
      const r = await ctx.dashboards.drill(name, q.kind, q.values, c.req.param('drill'), q.inputs, c.req.raw.signal, { limit: 5_000 });
      const columns = r.columns.map((col) => ({ name: r.headers[col.name] ?? col.name, type: col.type }));
      const { locale } = await ctx.dashboards.regionOf({});
      return await dataResponse(c, { name: [name, r.label], title: r.label, columns, rows: r.rows, truncated: r.truncated, locale });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The versions of a dashboard and what each changed. */
  // ---------------------------------------------------------- share links

  /** Links of a dashboard, for those who can edit it; whether its organization allows them. */
  app.get('/api/dashboards/:name/links', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const d = await ctx.dashboards.forSharing(c.req.param('name'));
      const who = ctx.session.principal!;
      return c.json({
        enabled: await shareLinksEnabled(db, who.organizationId),
        links: await listShareLinks(db, d.id),
        url_base: `${options.publicUrl}/s/`,
        embed_base: `${options.publicUrl}/embed/`,
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A new link; its full address is only in this answer. */
  app.post('/api/dashboards/:name/links', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const d = await ctx.dashboards.forSharing(c.req.param('name'));
      const who = ctx.session.principal!;
      const b = await body(c);
      // Only a number counts: null, "" or false would read as 0, "until revoked".
      const days = typeof b['expires_days'] === 'number' ? b['expires_days'] : Number.NaN;
      // Embedded in other sites: which ones, and whether each view needs a token their server signs.
      const e = b['embed'];
      const embed =
        e && typeof e === 'object' && !Array.isArray(e)
          ? (() => {
              const { sites, signed } = e as { sites?: unknown; signed?: unknown };
              return { sites: Array.isArray(sites) && sites.every((x) => typeof x === 'string') ? (sites as string[]) : [], signed: signed === true };
            })()
          : undefined;
      const link = await createShareLink(
        db,
        who,
        d.id,
        {
          expiresDays: Number.isInteger(days) ? days : -1,
          password: str(b, 'password'),
          label: str(b, 'label'),
          embed,
        },
        services.pool.box,
      );
      await audit(db, {
        organizationId: who.organizationId,
        teamId: who.teamId,
        actorId: who.userId,
        action: 'share.create',
        target: d.name,
        details: {
          link: link.prefix,
          expires_days: days,
          password: Boolean(str(b, 'password')?.trim()),
          label: str(b, 'label') ?? '',
          // The sites that may show it, named: the team's data goes to their pages.
          ...(link.embed_sites.length ? { embed_sites: link.embed_sites, signed: Boolean(link.secret) } : {}),
        },
      });
      return c.json({ ...link, url: `${options.publicUrl}/s/${link.token}`, ...(link.embed_sites.length ? { embed_url: `${options.publicUrl}/embed/${link.token}` } : {}) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/dashboards/:name/links/:prefix', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const d = await ctx.dashboards.forSharing(c.req.param('name'));
      const who = ctx.session.principal!;
      await revokeShareLink(db, d.id, c.req.param('prefix'));
      await audit(db, { organizationId: who.organizationId, teamId: who.teamId, actorId: who.userId, action: 'share.revoke', target: d.name, details: { link: c.req.param('prefix') } });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * What someone who opens a link reaches: the published version and its data,
   * nothing else. Queries run as the person who created the link.
   */
  /**
   * Errors for someone outside the team: what the platform says about the link
   * itself, and nothing about the team's servers (addresses, databases, queries).
   */
  const UNAVAILABLE = 'These figures cannot be loaded right now. Try again later.';
  const sharedFail = (c: Ctx, err: unknown) => {
    if (err instanceof UserError && err.code && /^(share|team_share|dashboard)\./.test(err.code)) return fail(c, err);
    if (!(err instanceof UserError)) console.error('[shared]', err);
    return c.json({ error: UNAVAILABLE, code: 'share.unavailable' }, 503);
  };

  const shared = async (c: Ctx): Promise<{ opened: OpenedLink; dashboards: Dashboards; fixed?: FilterValues } | Response> => {
    try {
      const opened = await openShareLink(db, c.req.param('token') ?? '');
      const key = c.req.header('x-share-key') ?? c.req.query('key');
      let fixed: FilterValues | undefined;
      if (opened.link.embed_secret) {
        // A signed link opens only with a token the site's server signed for this view: its address alone shows nothing.
        const f = await embedFilters(services.pool.box, opened.link, key);
        if (!f) {
          return c.json(
            { error: 'This view opens only inside the site that shows it, with a token that has not expired. Reload that page.', code: 'share.token_needed', needs_token: true },
            401,
          );
        }
        fixed = f;
      } else if (!(await isUnlocked(db, opened.link, key))) {
        return c.json({ error: 'This link has a password.', code: 'share.password_needed', needs_password: true }, 401);
      }
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      return { opened, dashboards: new Dashboards(services, opened.who), ...(fixed ? { fixed } : {}) };
    } catch (err) {
      return fail(c, err);
    }
  };

  /**
   * A dashboard shared read-only: by link (anyone holding it) or with another
   * team (its members, signed in). What it reaches is the same: the published
   * version, its data, its downloads and detail lists, read as whoever shared it.
   */
  interface SharedPage {
    slug: string;
    dashboards: Dashboards;
    /** The team it comes from. */
    team: string;
    /** Counts a visit (links only). */
    opened?: () => Promise<void>;
    /** Filters a signed view's token fixes. */
    fixed?: FilterValues;
    /** A share link's start: the sites it may be embedded in may show its page's files too. */
    link?: string;
  }

  /**
   * What a signed view fixes: each filter its token names (a date range may
   * come with its dates, name.from and name.to), which must be the
   * dashboard's, and the data sources that list the choices of a fixed list
   * filter, which the view does not give out (they would list everyone's).
   */
  const fixedIn = (doc: DashboardDoc, fixed: FilterValues | undefined) => {
    if (!fixed) return null;
    const names = new Set<string>();
    for (const key of Object.keys(fixed)) {
      const [name, part, ...rest] = key.split('.');
      const f = (doc.filters ?? []).find((x) => x.name === name);
      if (!f || rest.length || (part !== undefined && (f.type !== 'date_range' || (part !== 'from' && part !== 'to')))) {
        throw new UserError(`The view's token fixes "${key}", which is not a filter of this dashboard.`, 'invalid', 'share.token_filter', { p1: key });
      }
      names.add(name!);
    }
    const hidden = new Set((doc.filters ?? []).flatMap((f) => (f.type === 'list' && names.has(f.name) ? [f.options.data] : [])));
    return { names: [...names], hidden };
  };

  /** The viewer's filters with the fixed ones over them: what the viewer sent for a fixed filter (and its dates) does not count. */
  const withFixed = (values: Record<string, string[]>, fixed: FilterValues | undefined): FilterValues => {
    if (!fixed) return values;
    const out: FilterValues = { ...values };
    for (const key of Object.keys(fixed)) {
      const name = key.split('.')[0]!;
      for (const k of [name, `${name}.from`, `${name}.to`]) delete out[k];
    }
    return { ...out, ...fixed };
  };

  /** The fixed filters of a shared page, read from its published version; null when nothing is fixed. */
  const fixedOf = async (s: SharedPage) => (s.fixed ? fixedIn((await s.dashboards.get(s.slug, 'published')).doc, s.fixed) : null);

  const sharedRoutes = (prefix: string, resolve: (c: Ctx) => Promise<SharedPage | Response>) => {
    app.get(prefix, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      try {
        const d = await s.dashboards.get(s.slug, 'published');
        const fixed = fixedIn(d.doc, s.fixed);
        const region = await s.dashboards.regionOf(d.doc);
        await s.opened?.();
        const doc = d.doc;
        return c.json({
          title: doc.title,
          description: doc.description ?? '',
          version: { number: d.version.number, saved_at: d.version.saved_at },
          team: s.team,
          // Only what drawing and filtering need: not which datasets or parameters are behind it.
          doc: {
            title: doc.title,
            ...(doc.description ? { description: doc.description } : {}),
            ...(doc.filters ? { filters: doc.filters } : {}),
            ...(doc.tabs ? { tabs: doc.tabs } : {}),
            ...(doc.look ? { look: doc.look } : {}),
            data: Object.fromEntries(Object.entries(doc.data ?? {}).map(([k, v]) => [k, { label: v.label ?? k }])),
            drill: Object.fromEntries(Object.entries(doc.drill ?? {}).map(([k, v]) => [k, { label: v.label ?? k, inputs: v.inputs }])),
            html: doc.html,
          },
          frame_html: numberNodes(doc.html),
          frame_plugins: await s.dashboards.pluginScripts(),
          filter_deps: followedFilters(doc),
          locale: region.locale,
          currency: region.currency,
          // Drawn as its own team draws it.
          design: await s.dashboards.designOf(doc),
          // Its team's own components, approved versions only: fetched from this share's own address.
          frame_components: await s.dashboards.ownComponents('published', `${c.req.path}/components.js`),
          // Filters the view's token fixes: the page does not offer them.
          ...(fixed ? { fixed: fixed.names } : {}),
          // A page made outside the platform: where its files are, for this view only.
          page: await pageView(db, services.pool.box, doc, { link: s.link }),
          data_formats: dataFormats(),
        });
      } catch (err) {
        return sharedFail(c, err);
      }
    });

    app.get(`${prefix}/components.js`, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      try {
        return script(c, await s.dashboards.ownComponentsCode('published'));
      } catch (err) {
        return sharedFail(c, err);
      }
    });

    app.get(`${prefix}/data`, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      const q = dataQuery(c);
      try {
        const fixed = await fixedOf(s);
        const result = await s.dashboards.data(s.slug, 'published', withFixed(q.values, s.fixed), c.req.raw.signal, { tab: q.tab, ...(fixed ? { fixed: fixed.names } : {}) });
        for (const [source, value] of Object.entries(result.data)) if ('error' in value) result.data[source] = { error: UNAVAILABLE };
        for (const source of fixed?.hidden ?? []) if (Object.hasOwn(result.data, source)) result.data[source] = { columns: [], rows: [], truncated: false };
        return c.json(result);
      } catch (err) {
        return sharedFail(c, err);
      }
    });

    app.get(`${prefix}/csv/:source`, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      const q = dataQuery(c);
      try {
        const fixed = await fixedOf(s);
        const source = c.req.param('source');
        if (fixed?.hidden.has(source)) throw new UserError(`This dashboard has no data source "${source}".`, 'not_found', 'dashboard.no_source', { p1: source });
        const r = await s.dashboards.sourceRows(s.slug, 'published', withFixed(q.values, s.fixed), source, c.req.raw.signal, fixed?.names);
        const { locale } = await s.dashboards.regionOf({});
        return await dataResponse(c, { name: [s.slug, r.label], title: r.label, columns: r.columns, rows: r.rows, truncated: r.truncated, locale });
      } catch (err) {
        return sharedFail(c, err);
      }
    });

    app.get(`${prefix}/drill/:drill`, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      const q = dataQuery(c);
      try {
        const fixed = await fixedOf(s);
        const r = await s.dashboards.drill(s.slug, 'published', withFixed(q.values, s.fixed), c.req.param('drill'), q.inputs, c.req.raw.signal, {
          ...(fixed ? { fixed: fixed.names } : {}),
        });
        return c.json({
          label: r.label,
          columns: r.columns.map(({ name, type }) => ({ name, type, title: r.headers[name] ?? name })),
          rows: r.rows,
          truncated: r.truncated,
        });
      } catch (err) {
        return sharedFail(c, err);
      }
    });

    app.get(`${prefix}/drill/:drill/csv`, async (c) => {
      const s = await resolve(c);
      if (s instanceof Response) return s;
      const q = dataQuery(c);
      try {
        const fixed = await fixedOf(s);
        const r = await s.dashboards.drill(s.slug, 'published', withFixed(q.values, s.fixed), c.req.param('drill'), q.inputs, c.req.raw.signal, {
          limit: 5_000,
          ...(fixed ? { fixed: fixed.names } : {}),
        });
        const columns = r.columns.map((col) => ({ name: r.headers[col.name] ?? col.name, type: col.type }));
        const { locale } = await s.dashboards.regionOf({});
        return await dataResponse(c, { name: [s.slug, r.label], title: r.label, columns, rows: r.rows, truncated: r.truncated, locale });
      } catch (err) {
        return sharedFail(c, err);
      }
    });
  };

  sharedRoutes('/api/shared/:token', async (c) => {
    const s = await shared(c);
    if (s instanceof Response) return s;
    return {
      slug: s.opened.slug,
      dashboards: s.dashboards,
      team: s.opened.who.teamName,
      opened: () => countShareUse(db, s.opened.link.id),
      link: s.opened.link.prefix,
      ...(s.fixed ? { fixed: s.fixed } : {}),
    };
  });

  app.post('/api/shared/:token/unlock', async (c) => {
    try {
      const opened = await openShareLink(db, c.req.param('token') ?? '');
      const key = await unlockShareLink(db, opened.link, str(await body(c), 'password') ?? '', addressOf(c));
      return c.json({ key });
    } catch (err) {
      return sharedFail(c, err);
    }
  });

  // ---- other teams: a dashboard shared with its data, or as a template ----

  /** What other teams share with the team the person is working in. */
  app.get('/api/team-shares', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json({ shares: await new TeamShares(services, ctx.session.principal!).received() });
    } catch (err) {
      return fail(c, err);
    }
  });

  // A dashboard another team shared with its data, for the members of the team it was shared with.
  sharedRoutes('/api/team-shares/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const opened = await new TeamShares(services, ctx.session.principal!).open(c.req.param('id') ?? '');
      c.header('cache-control', 'no-store');
      return opened;
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/dashboards/:name/teams', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await new TeamShares(services, ctx.session.principal!).forDashboard(c.req.param('name')));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/dashboards/:name/teams', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const b = await body(c);
      return c.json(await new TeamShares(services, ctx.session.principal!).share(c.req.param('name'), { team: b['team'], mode: b['mode'] }));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/dashboards/:name/teams/:org/:team', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await new TeamShares(services, ctx.session.principal!).unshare(c.req.param('name'), `${c.req.param('org')}/${c.req.param('team')}`));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/dashboards/:name/versions', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await ctx.dashboards.history(c.req.param('name')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Where a data source comes from: its dataset, parameters and query. */
  app.get('/api/dashboards/:name/sources/:source', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await ctx.dashboards.sourceInfo(c.req.param('name'), versionOf(c.req.query('version')), c.req.param('source')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The design systems this team's dashboards can be drawn with, and the team's default. */
  app.get('/api/design-systems', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await teamDesignChoices(services.db, ctx.session.principal!.teamId));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A frame's script with the team's own components: as drafts draw them, or as published pages do. */
  app.get('/api/components/own/:file', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const mode = c.req.param('file') === 'draft.js' ? 'draft' : c.req.param('file') === 'published.js' ? 'published' : null;
    if (!mode) return c.notFound();
    try {
      return script(c, await ctx.dashboards.ownComponentsCode(mode));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** One version of a component of the team, alone: what its review shows drawn. */
  app.get('/api/components/own/:tag/:file', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const version = /^(\d{1,6})\.js$/.exec(c.req.param('file'))?.[1];
    if (!version) return c.notFound();
    try {
      const one = await new TeamComponents(db, ctx.session.principal!.teamId).version(c.req.param('tag'), Number(version));
      return script(c, bundleOf([one])?.code ?? null);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** The components this team's dashboards can use, with their attributes: the controls to set them by hand. */
  app.get('/api/components', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json({
        components: (await ctx.dashboards.components()).map((spec) => ({ tag: spec.tag, title: spec.title, description: spec.description, attributes: spec.attributes })),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A change made by touching the draft: a text, a block's place or width, a copy, a removal, a component's attributes. */
  app.post('/api/dashboards/:name/edit', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const b = await body(c);
    const edit = TouchEditSchema.safeParse(b['edit']);
    const base = b['base_version'];
    if (!edit.success || typeof base !== 'number' || !Number.isInteger(base)) return c.json({ error: 'Send an edit and the draft version it applies to.' }, 400);
    const label = str(b, 'copy_label')?.trim().slice(0, 20) || 'copy';
    try {
      const saved = await ctx.dashboards.touch(c.req.param('name'), edit.data, base, label);
      return c.json({ version: saved.version });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Saves an earlier version as the new draft: undo and redo. */
  app.post('/api/dashboards/:name/revert', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const b = await body(c);
    const version = b['version'];
    const base = b['base_version'];
    if (typeof version !== 'number' || !Number.isInteger(version) || (base !== undefined && (typeof base !== 'number' || !Number.isInteger(base)))) {
      return c.json({ error: 'Send the version to go back to.' }, 400);
    }
    try {
      const saved = await ctx.dashboards.revert(c.req.param('name'), version, base as number | undefined);
      return c.json({ version: saved.version });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/dashboards/:name/publish', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const b = await body(c);
    const visibility = b['visibility'];
    // The draft version the person reviewed: a newer draft is not published in its place.
    const version = b['version'];
    if (visibility !== 'private' && visibility !== 'area' && visibility !== 'team') return c.json({ error: 'visibility must be private, area or team.' }, 400);
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return c.json({ error: 'Send the draft version you reviewed.' }, 400);
    }
    try {
      const done = await ctx.dashboards.publish(c.req.param('name'), visibility as Visibility, version);
      const who = ctx.session.principal!;
      await audit(db, {
        organizationId: who.organizationId,
        teamId: who.teamId,
        actorId: who.userId,
        action: 'dashboard.publish',
        target: done.name,
        details: { visibility: done.visibility, version: done.version },
      });
      return c.json(done);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Who sees and edits a dashboard, for its owner and the team's leads. */
  app.get('/api/dashboards/:name/access', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await ctx.dashboards.access(c.req.param('name')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Changes who edits it and who is granted access; recorded in the activity log. */
  app.put('/api/dashboards/:name/access', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const b = await body(c);
    try {
      const done = await ctx.dashboards.setAccess(c.req.param('name'), {
        ...(b['edit_policy'] !== undefined ? { editPolicy: b['edit_policy'] } : {}),
        ...(b['grants'] !== undefined ? { grants: b['grants'] } : {}),
      });
      const who = ctx.session.principal!;
      await audit(db, {
        organizationId: who.organizationId,
        teamId: who.teamId,
        actorId: who.userId,
        action: 'dashboard.access',
        target: done.name,
        details: {
          edit_policy: done.edit_policy,
          granted: done.members.filter((m) => m.grant).map((m) => `${m.email}:${m.grant}`),
        },
      });
      return c.json(done);
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---- scheduled delivery by email ----------------------------------------

  const schedulesOf = (who: Principal) => new Schedules(services, who, options.mailer, options.pdf);
  /** What a delivery says in the activity log: when it goes, to how many, with which filters. */
  const scheduleDetails = (s: {
    frequency: string;
    weekday: number | null;
    month_day: number | null;
    hour: number;
    filters: unknown;
    recipients: unknown[];
    outside: { email: string }[];
    attach_pdf: boolean;
    attach_csv: boolean;
    data_format: string;
    paused: boolean;
    condition: unknown;
  }) => ({
    frequency: s.frequency,
    ...(s.weekday ? { weekday: s.weekday } : {}),
    ...(s.month_day ? { month_day: s.month_day } : {}),
    hour: s.hour,
    filters: s.filters,
    recipients: s.recipients.length,
    // Addresses outside the team are named: the team's data goes to them.
    ...(s.outside.length ? { outside: s.outside.map((o) => o.email) } : {}),
    // Files with the team's data that leave the platform by email.
    ...(s.attach_pdf || s.attach_csv ? { attachments: [...(s.attach_pdf ? ['pdf'] : []), ...(s.attach_csv ? [s.data_format] : [])] } : {}),
    paused: s.paused,
    // An alert: what it checks.
    ...(s.condition ? { condition: s.condition } : {}),
  });
  const scheduleAudit = async (who: Principal, action: string, target: string, details: Record<string, unknown>) =>
    audit(db, { organizationId: who.organizationId, teamId: who.teamId, actorId: who.userId, action, target, details });

  app.get('/api/dashboards/:name/schedules', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await schedulesOf(ctx.session.principal!).forDashboard(c.req.param('name')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** While an alert is being set: the columns it may read, and its condition checked against the data now. */
  app.post('/api/dashboards/:name/schedules/check', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await schedulesOf(ctx.session.principal!).check(c.req.param('name'), await body(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/dashboards/:name/schedules', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const created = await schedulesOf(who).create(c.req.param('name'), await body(c));
      await scheduleAudit(who, 'schedule.create', created.dashboard, scheduleDetails(created));
      return c.json(created, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put('/api/schedules/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const changed = await schedulesOf(who).update(c.req.param('id'), await body(c));
      await scheduleAudit(who, 'schedule.update', changed.dashboard, scheduleDetails(changed));
      return c.json(changed);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/schedules/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const removed = await schedulesOf(who).remove(c.req.param('id'));
      await scheduleAudit(who, 'schedule.delete', removed.dashboard, {});
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---- scheduled investigations: a question for the analysis assistant, asked again on a schedule ----

  const investigationsOf = (who: Principal) => new Investigations(services, who, options.mailer);
  /** What an investigation says in the activity log: what it asks, when, to how many, and when it sends. */
  const investigationDetails = (i: { question: string; alert_when: string | null; frequency: string; weekday: number | null; month_day: number | null; hour: number; recipients: unknown[]; paused: boolean }) => ({
    question: i.question.slice(0, 200),
    ...(i.alert_when ? { alert_when: i.alert_when } : {}),
    frequency: i.frequency,
    ...(i.weekday ? { weekday: i.weekday } : {}),
    ...(i.month_day ? { month_day: i.month_day } : {}),
    hour: i.hour,
    recipients: i.recipients.length,
    paused: i.paused,
  });

  app.get('/api/investigations', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await investigationsOf(ctx.session.principal!).list());
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/investigations', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const created = await investigationsOf(who).create(await body(c));
      await scheduleAudit(who, 'investigation.create', created.question.slice(0, 120), investigationDetails(created));
      return c.json(created, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put('/api/investigations/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const changed = await investigationsOf(who).update(c.req.param('id'), await body(c));
      await scheduleAudit(who, 'investigation.update', changed.question.slice(0, 120), investigationDetails(changed));
      return c.json(changed);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/investigations/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    const who = ctx.session.principal!;
    try {
      const removed = await investigationsOf(who).remove(c.req.param('id'));
      await scheduleAudit(who, 'investigation.delete', removed.question.slice(0, 120), {});
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Runs it at the next check, within a minute, as at its time. */
  app.post('/api/investigations/:id/run', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await investigationsOf(ctx.session.principal!).runNow(c.req.param('id')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Sends a delivery now, to the person asking only. */
  app.post('/api/schedules/:id/test', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      return c.json(await schedulesOf(ctx.session.principal!).test(c.req.param('id')));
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
    await audit(db, { organizationId: p.organizationId, teamId: p.teamId, actorId: p.userId, action: 'token.create', target: t.prefix });
    return c.json({ token: t.token, prefix: t.prefix, mcp_url: `${options.publicUrl}/mcp` });
  });

  app.delete('/api/tokens/:prefix', async (c) => {
    const ctx = withTeam(c);
    if (ctx.error) return ctx.error;
    try {
      const p = ctx.session.principal!;
      await revokeToken(db, c.req.param('prefix'), { userId: p.userId });
      await audit(db, { organizationId: p.organizationId, teamId: p.teamId, actorId: p.userId, action: 'token.revoke', target: c.req.param('prefix') });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  adminRoutes(app, services, {
    publicUrl: options.publicUrl,
    locale: options.locale,
    mailer: options.mailer,
    checkAiKey: options.ai?.checkKey,
    checkOpenAiKey: options.ai?.checkOpenAiKey,
    model: options.ai?.model,
  });
  chatRoutes(app, services, options.ai);
  filesRoutes(app, services);
}
