import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
} from '@modelcontextprotocol/hono';
import { Hono } from 'hono';
import { authenticate, type Principal } from './auth.js';
import { apiRoutes, type ApiOptions } from './http/api.js';
import { staticRoutes } from './http/static.js';
import { buildMcpServer, SERVER_INFO, type McpServices } from './mcp.js';
import type { Mailer } from './mail.js';

export interface AppOptions {
  host: string;
  allowedHosts?: string[];
  locale: string;
  /** Sends invitations and recovery links. Without it, the web app shows links to copy. */
  mailer?: Mailer | undefined;
  /** Replaces the assistant's model client (tests). */
  ai?: ApiOptions['ai'];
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

/** HTTP entry point: the MCP endpoint (personal tokens), the web API (sessions), the web app and the dashboard frame. */
export function createApp(services: McpServices, options: AppOptions) {
  const app = new Hono();
  const local = ['127.0.0.1', 'localhost', '::1'].includes(options.host);
  // DNS rebinding protection for everything; browser Origin checks only for
  // the MCP endpoint (the dashboard frame fetches fonts with Origin: null).
  if (options.allowedHosts) {
    app.use('*', hostHeaderValidation(options.allowedHosts));
    app.use('/mcp', originValidation(options.allowedHosts));
  } else if (local) {
    app.use('*', localhostHostValidation());
    app.use('/mcp', localhostOriginValidation());
  }
  const mcp = createMcpHandler((ctx) => buildMcpServer(services, principalOf(ctx.authInfo)), {
    onerror: (err) => console.error('[mcp]', err.message),
  });

  app.get('/health', (c) => c.json({ ok: true, ...SERVER_INFO }));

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

  apiRoutes(app, services, { publicUrl: services.publicUrl, locale: options.locale, mailer: options.mailer, ai: options.ai });
  staticRoutes(app, services.plugins);

  return { app, close: () => mcp.close() };
}
