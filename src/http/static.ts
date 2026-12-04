import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';
import type { Context, Hono } from 'hono';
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

/** Text files are sent compressed when the browser accepts it; fonts and images already are. */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.svg', '.txt']);

/** What a plugin folder may serve: scripts, styles, data, fonts and images, never pages. */
const PLUGIN_FILES = new Set(['.js', '.mjs', '.css', '.json', '.map', '.svg', '.png', '.woff2', '.woff', '.txt']);

/**
 * Files served from disk are never documents of the app: opened on their own
 * (an SVG with a script, say) they run sandboxed, with nothing allowed.
 */
const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

function echartsFile(): string {
  try {
    const require = createRequire(import.meta.url);
    return join(dirname(require.resolve('echarts/package.json')), 'dist', 'echarts.min.js');
  } catch {
    return fileURLToPath(new URL('../../node_modules/echarts/dist/echarts.min.js', import.meta.url));
  }
}

interface Cached {
  mtimeMs: number;
  size: number;
  etag: string;
  raw: Buffer;
  br?: Promise<Buffer>;
  gzip?: Promise<Buffer>;
}

/**
 * Files read from disk, kept in memory with their compressed forms. A file
 * that changes on disk (a new build, a plugin being edited) is read again.
 */
const files = new Map<string, Cached>();

async function load(file: string): Promise<Cached | null> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const hit = files.get(file);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit;
  const raw = await readFile(file);
  const cached: Cached = { mtimeMs: info.mtimeMs, size: info.size, etag: `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`, raw };
  files.set(file, cached);
  return cached;
}

/** The encoding to send: brotli, then gzip, when the browser says it accepts them. */
function encodingFor(accept: string | undefined): 'br' | 'gzip' | null {
  const a = (accept ?? '').toLowerCase();
  if (/(^|,)\s*br\s*(;q=(1|0?\.\d*[1-9]))?\s*(,|$)/.test(a)) return 'br';
  if (/(^|,)\s*gzip\s*(;q=(1|0?\.\d*[1-9]))?\s*(,|$)/.test(a)) return 'gzip';
  return null;
}

/** Serves a file inside `root`; anything that escapes it is a 404. */
async function sendFile(c: Context, root: string, relative: string, headers: Record<string, string> = {}): Promise<Response | null> {
  const base = resolve(root);
  const file = resolve(base, relative);
  if (!file.startsWith(base + sep)) return null;
  const cached = await load(file);
  if (!cached) return null;
  const ext = extname(file);
  const common: Record<string, string> = {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    etag: cached.etag,
    ...headers,
  };
  if (COMPRESSIBLE.has(ext)) common['vary'] = 'accept-encoding';
  // The browser already has this version: nothing to send.
  const known = c.req.header('if-none-match');
  if (known && known.split(',').some((t) => t.trim() === cached.etag)) return new Response(null, { status: 304, headers: common });
  let body = cached.raw;
  const encoding = COMPRESSIBLE.has(ext) && cached.raw.length > 1024 ? encodingFor(c.req.header('accept-encoding')) : null;
  if (encoding === 'br') {
    cached.br ??= brotli(cached.raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9, [zlib.BROTLI_PARAM_SIZE_HINT]: cached.raw.length } });
    body = await cached.br;
  } else if (encoding === 'gzip') {
    cached.gzip ??= gzipAsync(cached.raw, { level: 9 });
    body = await cached.gzip;
  }
  if (encoding) common['content-encoding'] = encoding;
  return new Response(new Uint8Array(body.buffer, body.byteOffset, body.byteLength), { headers: common });
}

// Files the dashboard frame loads. The frame runs in an opaque origin, so
// fonts need CORS; none of these files carries anything private.
const PUBLIC_ASSET = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin', 'content-security-policy': FILE_CSP };

/** A file name with a content hash in it (Vite's name-HASH.ext): it never changes. */
const HASHED = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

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
    const res = await sendFile(c, join(WEB_DIR, 'assets'), c.req.path.slice('/assets/'.length), {
      ...PUBLIC_ASSET,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    return res ?? c.notFound();
  });

  app.get('/static/frame/*', async (c) => {
    const relative = c.req.path.slice('/static/frame/'.length);
    const res = await sendFile(c, join(WEB_DIR, 'frame'), relative, {
      ...PUBLIC_ASSET,
      // Fonts carry a hash in their name; frame.js and frame.css keep theirs and are checked each time.
      'cache-control': HASHED.test(relative) ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    return res ?? c.notFound();
  });

  app.get('/static/vendor/echarts.min.js', async (c) => {
    const res = await sendFile(c, dirname(echarts), 'echarts.min.js', { ...PUBLIC_ASSET, 'cache-control': 'public, max-age=86400' });
    return res ?? new Response('Not found', { status: 404 });
  });

  app.get('/plugins/:name/*', async (c) => {
    const name = c.req.param('name');
    const relative = c.req.path.slice(`/plugins/${name}/`.length);
    const plugin = plugins.get(name);
    const file = plugin ? plugins.file(name, relative) : undefined;
    if (!plugin || !file || !PLUGIN_FILES.has(extname(relative).toLowerCase())) return c.notFound();
    const res = await sendFile(c, plugin.dir, relative, { ...PUBLIC_ASSET, 'cache-control': 'no-cache' });
    return res ?? c.notFound();
  });

  /**
   * The document a dashboard is drawn in. It is always embedded with
   * sandbox="allow-scripts", so it runs in an opaque origin: no cookies, no
   * session, no network. The parent page sends it the page and its data.
   *
   * Scripts are allowed by address, not by a nonce: code running in the frame
   * (a plugin's) cannot add a script from anywhere else, which a nonce it can
   * read would let it do.
   */
  app.get('/frame', async (c) => {
    const requested = (c.req.query('plugins') ?? '').split(',').filter((n) => plugins.get(n));
    const names = [...new Set(['core', ...requested])].filter((n) => plugins.get(n));
    const origin = new URL(c.req.url).origin;
    const sources = [
      '/static/vendor/echarts.min.js',
      '/static/frame/frame.js',
      ...names.map((n) => `/plugins/${n}/${plugins.get(n)!.entry}`),
    ];
    const csp = [
      "default-src 'none'",
      `script-src ${sources.map((s) => origin + s).join(' ')}`,
      `style-src 'unsafe-inline' ${origin}`,
      `font-src ${origin}`,
      'img-src data: blob:',
      "connect-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      'sandbox allow-scripts',
    ].join('; ');
    const scripts = sources.map((src) => `<script src="${src}"></script>`).join('\n');
    const css = (await load(join(WEB_DIR, 'frame', 'frame.css'))) ? '<link rel="stylesheet" href="/static/frame/frame.css">' : '';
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
    // A file the app does not have (favicon.ico, robots.txt) is a 404, not the app's page.
    if (/\.[a-z0-9]{1,12}$/i.test(path.split('/').pop() ?? '')) return c.notFound();
    const res = await sendFile(c, WEB_DIR, 'index.html', {
      'content-security-policy': APP_CSP,
      'cache-control': 'no-cache',
      'referrer-policy': 'same-origin',
    });
    return res ?? c.text('The web app is not built yet. Run: npm run build:web', 503);
  });
}
