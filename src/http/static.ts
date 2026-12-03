import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import type { PluginRegistry } from '../plugins.js';

/** Built web app (Vite output). */
export const WEB_DIR = fileURLToPath(new URL('../../dist/web', import.meta.url));

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

function echartsFile(): string {
  try {
    const require = createRequire(import.meta.url);
    return join(dirname(require.resolve('echarts/package.json')), 'dist', 'echarts.min.js');
  } catch {
    return fileURLToPath(new URL('../../node_modules/echarts/dist/echarts.min.js', import.meta.url));
  }
}

/** Serves a file inside `root`; anything that escapes it is a 404. */
async function sendFile(root: string, relative: string, headers: Record<string, string> = {}): Promise<Response | null> {
  const base = resolve(root);
  const file = resolve(base, relative);
  if (!file.startsWith(base + sep)) return null;
  try {
    if (!(await stat(file)).isFile()) return null;
  } catch {
    return null;
  }
  return new Response(await readFile(file), {
    headers: {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

// Files the dashboard frame loads. The frame runs in an opaque origin, so
// fonts need CORS; none of these files carries anything private.
const PUBLIC_ASSET = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function staticRoutes(app: Hono, plugins: PluginRegistry) {
  const echarts = echartsFile();

  app.get('/assets/*', async (c) => {
    const res = await sendFile(join(WEB_DIR, 'assets'), c.req.path.slice('/assets/'.length), {
      ...PUBLIC_ASSET,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    return res ?? c.notFound();
  });

  app.get('/static/frame/*', async (c) => {
    const res = await sendFile(join(WEB_DIR, 'frame'), c.req.path.slice('/static/frame/'.length), {
      ...PUBLIC_ASSET,
      'cache-control': 'no-cache',
    });
    return res ?? c.notFound();
  });

  app.get('/static/vendor/echarts.min.js', async () => {
    const res = await sendFile(dirname(echarts), 'echarts.min.js', { ...PUBLIC_ASSET, 'cache-control': 'public, max-age=86400' });
    return res ?? new Response('Not found', { status: 404 });
  });

  app.get('/plugins/:name/*', async (c) => {
    const name = c.req.param('name');
    const relative = c.req.path.slice(`/plugins/${name}/`.length);
    const plugin = plugins.get(name);
    const file = plugin ? plugins.file(name, relative) : undefined;
    if (!plugin || !file) return c.notFound();
    const res = await sendFile(plugin.dir, relative, { ...PUBLIC_ASSET, 'cache-control': 'no-cache' });
    return res ?? c.notFound();
  });

  /**
   * The document a dashboard is drawn in. It is always embedded with
   * sandbox="allow-scripts", so it runs in an opaque origin: no cookies, no
   * session, no network. The parent page sends it the page and its data.
   */
  app.get('/frame', async (c) => {
    const requested = (c.req.query('plugins') ?? '').split(',').filter((n) => plugins.get(n));
    const names = [...new Set(['core', ...requested])].filter((n) => plugins.get(n));
    const nonce = randomBytes(16).toString('base64');
    const origin = new URL(c.req.url).origin;
    const csp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'unsafe-inline' ${origin}`,
      `font-src ${origin}`,
      'img-src data: blob:',
      "connect-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      'sandbox allow-scripts',
    ].join('; ');
    const scripts = [
      '/static/vendor/echarts.min.js',
      '/static/frame/frame.js',
      ...names.map((n) => `/plugins/${n}/${plugins.get(n)!.entry}`),
    ]
      .map((src) => `<script nonce="${nonce}" src="${src}"></script>`)
      .join('\n');
    const css = existsSync(join(WEB_DIR, 'frame', 'frame.css')) ? '<link rel="stylesheet" href="/static/frame/frame.css">' : '';
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard</title>
${css}
${scripts}
</head>
<body></body>
</html>`;
    return c.html(html, 200, {
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
  });

  /** The single-page app for every other GET that accepts HTML. */
  app.get('*', async (c, next) => {
    const path = c.req.path;
    if (path.startsWith('/api/') || path === '/mcp' || path === '/health') return next();
    const index = join(WEB_DIR, 'index.html');
    if (!existsSync(index)) {
      return c.text('The web app is not built yet. Run: npm run build:web', 503);
    }
    const res = await sendFile(WEB_DIR, 'index.html', {
      'content-security-policy': APP_CSP,
      'cache-control': 'no-cache',
      'referrer-policy': 'same-origin',
    });
    return res ?? c.notFound();
  });
}
