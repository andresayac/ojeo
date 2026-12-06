import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
} from '@modelcontextprotocol/hono';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { MAX_UPLOAD_BYTES } from './files.js';
import { MAX_IMPORT_BYTES } from './imports.js';
import { MAX_GUIDE_IMPORT_BYTES } from './guides.js';
import { MAX_PAGE_UPLOAD_BYTES } from './pages.js';
import { pageFileRoutes } from './http/pages.js';
import { authenticate, type Principal } from './auth.js';
import { apiRoutes, type ApiOptions } from './http/api.js';
import { staticRoutes } from './http/static.js';
import { embedSitesByPrefix, embedSitesOf } from './shares.js';
import { unsubscribeRoutes } from './http/unsubscribe.js';
import { scimRoutes } from './http/scim.js';
import { agentRoutes } from './http/agent.js';
import { buildMcpServer, SERVER_INFO, type McpServices } from './mcp.js';
import type { Mailer } from './mail.js';
import type { PageRenderer } from './render.js';
import { metrics, partOf, renderMetrics, statusClass } from './metrics.js';
import { timingSafeEqual } from 'node:crypto';

export interface AppOptions {
  host: string;
  allowedHosts?: string[];
  locale: string;
  /** Sends invitations and recovery links. Without it, the web app shows links to copy. */
  mailer?: Mailer | undefined;
  /** Prints dashboards as PDF for scheduled deliveries. Without it, deliveries carry no PDF. */
  pdf?: PageRenderer | undefined;
  /** Replaces the assistant's model client (tests). */
  ai?: ApiOptions['ai'];
  /** Reverse proxies in front of the platform (TRUST_PROXY). */
  trustProxy?: number | undefined;
  /** The token a scraper sends to read /metrics (METRICS_TOKEN). Without it, /metrics does not answer. */
  metricsToken?: string | undefined;
}

function bearer(header: string | undefined): string | undefined {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return m?.[1];
}

function principalOf(auth: AuthInfo | undefined): Principal {
  const principal = auth?.extra?.['principal'] as Principal | undefined;
  if (!principal) throw new Error('MCP request without an authenticated principal');
  return principal;
}

export const MCP_BODY_LIMIT = 8 * 1024 * 1024;
export const API_BODY_LIMIT = 1024 * 1024;
/** Where the web app uploads a file for the assistant, or a picture whose style a design system imitates. */
const UPLOAD_PATH = /^\/api\/chat\/[^/]+\/files$|^\/api\/admin\/orgs\/[^/]+\/design-systems\/from-image$/;
/** Where a file is imported as a table. */
const IMPORT_PATH = /^\/api\/files$/;
/** Where a team lead imports a skill folder as a guide. */
const GUIDE_IMPORT_PATH = /^\/api\/admin\/teams\/[^/]+\/[^/]+\/guides\/import$/;
/** Where a page made outside the platform is uploaded: its files as base64 in JSON. */
const PAGE_UPLOAD_PATH = /^\/api\/pages$/;

/** HTTP entry point: the MCP endpoint (personal tokens), the web API (sessions), the web app and the dashboard frame. */
export function createApp(input: McpServices, options: AppOptions) {
  // Teams that set no number and date format of their own read them as the installation does.
  const services: McpServices = { ...input, locale: input.locale ?? options.locale };
  const app = new Hono();
  const local = ['127.0.0.1', 'localhost', '::1'].includes(options.host);
  // Every answer is counted by part of the platform and status class; its time too, except event streams,
  // which stay open while the assistant works.
  app.use('*', async (c, next) => {
    const started = performance.now();
    await next();
    const part = partOf(c.req.path);
    metrics.httpRequests.inc({ part, status: statusClass(c.res.status) });
    if (!(c.res.headers.get('content-type') ?? '').startsWith('text/event-stream')) metrics.httpSeconds.observe({ part }, (performance.now() - started) / 1000);
  });
  // DNS rebinding protection for everything; browser Origin checks only for
  // the MCP endpoint (the dashboard frame fetches fonts with Origin: null).
  if (options.allowedHosts) {
    app.use('*', hostHeaderValidation(options.allowedHosts));
    app.use('/mcp', originValidation(options.allowedHosts));
  } else if (local) {
    app.use('*', localhostHostValidation());
    app.use('/mcp', localhostOriginValidation());
  }
  // Bodies are read whole into memory: a cap keeps one request from exhausting it.
  // MCP carries whole dashboard documents; the web API only small inputs.
  const tooLarge = (max: string) => (c: Context) =>
    c.json({ error: `The request is too large (at most ${max}).`, code: 'request.too_large', params: { p1: max } }, 413);
  app.use('/mcp', bodyLimit({ maxSize: MCP_BODY_LIMIT, onError: tooLarge('8 MB') }));
  // A file for the assistant (a report to rebuild) is larger than other bodies of the web API.
  const uploadLimit = bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError: tooLarge('10 MB') });
  const apiLimit = bodyLimit({ maxSize: API_BODY_LIMIT, onError: tooLarge('1 MB') });
  // A file imported as a table can be larger still.
  const importLimit = bodyLimit({ maxSize: MAX_IMPORT_BYTES, onError: tooLarge('25 MB') });
  // A skill folder comes as JSON text: up to a guide's 4,000,000 characters.
  const guideImportLimit = bodyLimit({ maxSize: MAX_GUIDE_IMPORT_BYTES, onError: tooLarge('8 MB') });
  // A page's files come as base64 in JSON: 10 MB of files, and room around them.
  const pageUploadLimit = bodyLimit({ maxSize: MAX_PAGE_UPLOAD_BYTES, onError: tooLarge('10 MB') });
  app.use('/api/*', (c, next) => {
    if (c.req.method !== 'POST') return apiLimit(c, next);
    if (UPLOAD_PATH.test(c.req.path)) return uploadLimit(c, next);
    if (IMPORT_PATH.test(c.req.path)) return importLimit(c, next);
    if (GUIDE_IMPORT_PATH.test(c.req.path)) return guideImportLimit(c, next);
    if (PAGE_UPLOAD_PATH.test(c.req.path)) return pageUploadLimit(c, next);
    return apiLimit(c, next);
  });
  // Answers of the web API are compressed (data and CSV downloads shrink several
  // times); the assistant's event stream is left alone so it keeps flowing.
  app.use('/api/*', compress({ contentTypeFilter: /^(application\/json|text\/csv)/ }));
  const mcp = createMcpHandler((ctx) => buildMcpServer(services, principalOf(ctx.authInfo)), {
    onerror: (err) => console.error('[mcp]', err.message),
  });

  // Healthy means the platform's own database answers too, within two seconds.
  app.get('/health', async (c) => {
    const db = await Promise.race([
      services.db.query('SELECT 1').then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000).unref()),
    ]);
    return c.json({ ok: db, database: db, ...SERVER_INFO }, db ? 200 : 503);
  });

  // What the server counts, for a scraper with the metrics token; without one set, as if it did not exist.
  app.get('/metrics', async (c) => {
    const expected = options.metricsToken;
    const given = bearer(c.req.header('authorization'));
    if (!expected) return c.notFound();
    const same = given !== undefined && given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!same) return c.text('Unauthorized', 401, { 'WWW-Authenticate': 'Bearer realm="metrics"' });
    const count = async (sql: string) =>
      Promise.race([
        services.db.query<{ n: number }>(sql).then(
          (r) => r[0]?.n ?? 0,
          () => -1,
        ),
        new Promise<number>((resolve) => setTimeout(() => resolve(-1), 2_000).unref()),
      ]);
    const sessions = await count('SELECT count(*)::int AS n FROM sessions WHERE expires_at > now()');
    const turns = await count(`SELECT count(*)::int AS n FROM running_turns WHERE heartbeat_at > now() - interval '2 minutes'`);
    const body = renderMetrics([
      { name: 'platform_info', help: 'The platform and its version.', value: 1, labels: { version: SERVER_INFO.version } },
      { name: 'platform_database_up', help: "1 when the platform's own database answered within two seconds.", value: sessions >= 0 ? 1 : 0 },
      { name: 'platform_sessions_active', help: 'Web sessions open now.', value: Math.max(sessions, 0) },
      { name: 'platform_assistant_turns_running', help: 'Answers of the assistant being written now, on every process.', value: Math.max(turns, 0) },
      { name: 'process_uptime_seconds', help: 'Seconds since this process started.', value: Math.round(process.uptime()) },
      { name: 'process_resident_memory_bytes', help: 'Memory this process holds.', value: process.memoryUsage().rss },
    ]);
    return c.body(body, 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
  });

  app.all('/mcp', async (c) => {
    const token = bearer(c.req.header('authorization'));
    const principal = token ? await authenticate(services.db, token) : null;
    if (!token || !principal) {
      return c.json(
        { error: 'invalid_token', error_description: 'Missing, revoked or unknown personal token.' },
        401,
        { 'WWW-Authenticate': 'Bearer realm="dashboard-platform"' },
      );
    }
    const authInfo: AuthInfo = { token, clientId: principal.userId, scopes: [principal.role], extra: { principal } };
    return mcp.fetch(c.req.raw, { authInfo });
  });

  apiRoutes(app, services, { publicUrl: services.publicUrl, locale: options.locale, mailer: options.mailer, pdf: options.pdf, ai: options.ai, trustProxy: options.trustProxy });
  // The link in delivery emails to stop receiving them: no session, its own page.
  unsubscribeRoutes(app, services);
  // Organizations' directories (SCIM 2.0), each with its organization's token.
  scimRoutes(app, services.db, services.publicUrl);
  // Database agents in other networks, each with its own token, asking for the queries they run.
  agentRoutes(app, services.db, services.pool.relay);
  // Share links embedded in other sites: the sites their pages, and the frames in them, may be shown in.
  // Files of pages made outside the platform, each in a sandbox of its own (before the web app's catch-all).
  pageFileRoutes(app, services.db, services.pool.box);
  staticRoutes(app, services.plugins, {
    ofLink: (token) => embedSitesOf(services.db, token),
    ofPrefix: (prefix) => embedSitesByPrefix(services.db, prefix),
  });

  return { app, close: () => mcp.close() };
}
