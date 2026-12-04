import { createHash } from 'node:crypto';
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
  /** For scripts: the hash a Content-Security-Policy names it by (of its text, without a byte order mark). */
  sha256: string;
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
  const text = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  const cached: Cached = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    etag: `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`,
    raw,
    sha256: createHash('sha256').update(text).digest('base64'),
  };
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

/** Cache rule for a file whose address names its version (?v=…): it never changes, so it is kept for good. */
const versioned = (c: Context, otherwise: string) => (c.req.query('v') ? 'public, max-age=31536000, immutable' : otherwise);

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

/**
 * The frame's first script: it asks the parent for the scripts' text and runs
 * them in order, or loads them by address when no text comes, then says the
 * frame is ready. Kept small and fixed: the policy allows it by its hash.
 */
const BOOT = `(function () {
  var list = JSON.parse(document.getElementById('pt-scripts').textContent);
  var started = false;
  window.__ptBoot = true;
  function ready() { window.parent.postMessage({ type: 'ready' }, '*'); }
  function fromText(texts) {
    for (var i = 0; i < texts.length; i++) {
      var s = document.createElement('script');
      s.textContent = texts[i];
      document.head.appendChild(s);
    }
    ready();
  }
  function byAddress(i) {
    if (i >= list.length) return ready();
    var s = document.createElement('script');
    s.src = list[i].src;
    s.onload = s.onerror = function () { byAddress(i + 1); };
    document.head.appendChild(s);
  }
  function onMessage(e) {
    var d = e.data;
    if (e.source !== window.parent || !d || d.type !== 'scripts' || started) return;
    if (!Array.isArray(d.texts) || d.texts.length !== list.length) return;
    started = true;
    window.removeEventListener('message', onMessage);
    fromText(d.texts);
  }
  window.addEventListener('message', onMessage);
  window.parent.postMessage({ type: 'scripts-needed', scripts: list }, '*');
  setTimeout(function () {
    if (started) return;
    started = true;
    window.removeEventListener('message', onMessage);
    byAddress(0);
  }, 3000);
})();`;
const BOOT_HASH = `sha256-${createHash('sha256').update(BOOT).digest('base64')}`;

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
      'cache-control': HASHED.test(relative) ? 'public, max-age=31536000, immutable' : versioned(c, 'no-cache'),
    });
    return res ?? c.notFound();
  });

  app.get('/static/vendor/echarts.min.js', async (c) => {
    const res = await sendFile(c, dirname(echarts), 'echarts.min.js', { ...PUBLIC_ASSET, 'cache-control': versioned(c, 'public, max-age=86400') });
    return res ?? new Response('Not found', { status: 404 });
  });

  app.get('/plugins/:name/*', async (c) => {
    const name = c.req.param('name');
    const relative = c.req.path.slice(`/plugins/${name}/`.length);
    const plugin = plugins.get(name);
    const file = plugin ? plugins.file(name, relative) : undefined;
    if (!plugin || !file || !PLUGIN_FILES.has(extname(relative).toLowerCase())) return c.notFound();
    const res = await sendFile(c, plugin.dir, relative, { ...PUBLIC_ASSET, 'cache-control': versioned(c, 'no-cache') });
    return res ?? c.notFound();
  });

  /**
   * The document a dashboard is drawn in. It is always embedded with
   * sandbox="allow-scripts", so it runs in an opaque origin: no cookies, no
   * session, no network. The parent page sends it the page and its data.
   *
   * Its scripts (the chart library, the frame's script, the plugins) come from
   * the parent page too: a frame with an opaque origin cannot use the browser's
   * cache, so loading them by address downloaded about a megabyte on every
   * view. The parent fetches each script once, from its own cache, and posts
   * the text; the frame runs it. The policy allows each script by the hash of
   * its text, so only these exact files run, and code in the frame (a
   * plugin's) cannot add a script of its own. When no text arrives (a page of
   * an older version of the app), the frame loads the same files by address.
   */
  app.get('/frame', async (c) => {
    const requested = (c.req.query('plugins') ?? '').split(',').filter((n) => plugins.get(n));
    const names = [...new Set(['core', ...requested])].filter((n) => plugins.get(n));
    const origin = new URL(c.req.url).origin;
    const files = [
      { src: '/static/vendor/echarts.min.js', file: echarts },
      { src: '/static/frame/frame.js', file: join(WEB_DIR, 'frame', 'frame.js') },
      ...names.map((n) => ({ src: `/plugins/${n}/${plugins.get(n)!.entry}`, file: plugins.file(n, plugins.get(n)!.entry) })),
    ];
    const scripts: { src: string; v: string; sha256: string | null }[] = [];
    for (const f of files) {
      const cached = f.file ? await load(f.file) : null;
      // The version in the address is the hash itself, made safe for a URL. A file
      // that is missing (an app not built yet) stays listed, so the error is visible.
      scripts.push(
        cached
          ? { src: f.src, v: cached.sha256.slice(0, 16).replace(/\+/g, '-').replace(/\//g, '_'), sha256: cached.sha256 }
          : { src: f.src, v: 'missing', sha256: null },
      );
    }
    const csp = [
      "default-src 'none'",
      `script-src '${BOOT_HASH}' ${scripts.flatMap((x) => (x.sha256 ? [`'sha256-${x.sha256}'`] : [])).join(' ')} ${scripts.map((x) => origin + x.src).join(' ')}`,
      `style-src 'unsafe-inline' ${origin}`,
      `font-src ${origin}`,
      'img-src data: blob:',
      "connect-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      'sandbox allow-scripts',
    ].join('; ');
    const list = JSON.stringify(scripts.map(({ src, v }) => ({ src, v }))).replace(/</g, '\\u003c');
    const css = (await load(join(WEB_DIR, 'frame', 'frame.css'))) ? '<link rel="stylesheet" href="/static/frame/frame.css">' : '';
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard</title>
${css}
<script type="application/json" id="pt-scripts">${list}</script>
<script>${BOOT}</script>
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
