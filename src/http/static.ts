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
 * Where a frame's script of the team's own components comes from: the team's
 * (a draft's or a published page's), one version to preview it, or what a
 * share link or another team's share shows. The same list is in the web app.
 */
export const OWN_COMPONENTS =
  /^\/api\/(components\/own\/(draft|published|pt-x-[a-z][a-z0-9-]{1,40}\/\d{1,6})|shared\/[A-Za-z0-9_-]{8,100}\/components|team-shares\/[0-9a-f-]{36}\/components)\.js$/;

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

/** A body and its compressed forms, each made the first time it is asked for. */
interface Encodable {
  raw: Buffer;
  br?: Promise<Buffer>;
  gzip?: Promise<Buffer>;
}

function encoded(item: Encodable, encoding: 'br' | 'gzip'): Promise<Buffer> {
  if (encoding === 'br') {
    return (item.br ??= brotli(item.raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9, [zlib.BROTLI_PARAM_SIZE_HINT]: item.raw.length } }));
  }
  return (item.gzip ??= gzipAsync(item.raw, { level: 9 }));
}

const bytes = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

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
  const encoding = COMPRESSIBLE.has(ext) && cached.raw.length > 1024 ? encodingFor(c.req.header('accept-encoding')) : null;
  const body = encoding ? await encoded(cached, encoding) : cached.raw;
  if (encoding) common['content-encoding'] = encoding;
  return new Response(bytes(body), { headers: common });
}

/**
 * The frame's page, compressed, per distinct text. It is made on each request
 * but only changes with the plugins asked for and the hashes of the files it
 * names, so the same few pages come back again and again.
 */
const framePages = new Map<string, Encodable>();
const FRAME_PAGES_KEPT = 32;

async function sendFramePage(c: Context, html: string, headers: Record<string, string>): Promise<Response> {
  const common = { 'content-type': 'text/html; charset=utf-8', vary: 'accept-encoding', ...headers };
  const encoding = encodingFor(c.req.header('accept-encoding'));
  if (!encoding) return new Response(html, { headers: common });
  let page = framePages.get(html);
  if (!page) {
    // The oldest goes first: a new build or a plugin edited leaves old pages that nobody asks for again.
    if (framePages.size >= FRAME_PAGES_KEPT) framePages.delete(framePages.keys().next().value!);
    page = { raw: Buffer.from(html, 'utf8') };
    framePages.set(html, page);
  }
  return new Response(bytes(await encoded(page, encoding)), { headers: { ...common, 'content-encoding': encoding } });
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
 * The frame's first script. It asks the parent for what the frame needs: the
 * scripts' text, the stylesheet's text and the fonts most pages use (as
 * bytes). It adds the stylesheet without its font declarations, adds every
 * font itself (from the bytes it got, or by address for subsets few pages
 * need, which the browser then loads only when such characters appear), runs
 * the scripts in order, waits a moment for the fonts and says the frame is
 * ready. When nothing answers (a page of an older version of the app), it
 * loads everything by address, as the frame always did. Kept small and fixed:
 * the policy allows it by its hash.
 */
const BOOT = `(function () {
  var boot = JSON.parse(document.getElementById('pt-boot').textContent);
  var list = boot.scripts;
  var eager = boot.fonts.filter(function (f) { return f.eager; });
  var started = false;
  window.__ptBoot = true;
  function ready() { window.parent.postMessage({ type: 'ready' }, '*'); }
  function linkStyle() {
    if (!boot.style) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = boot.style.src;
    document.head.appendChild(l);
  }
  function addFonts(buffers) {
    var loading = [];
    var n = 0;
    for (var i = 0; i < boot.fonts.length; i++) {
      var f = boot.fonts[i];
      var bytes = f.eager && buffers ? buffers[n++] : null;
      try {
        var face = new FontFace(f.family, bytes || 'url(' + f.src + ')', { style: f.style, weight: f.weight, display: f.display, unicodeRange: f.unicodeRange });
        document.fonts.add(face);
        if (bytes) loading.push(face.load());
      } catch (err) {}
    }
    return loading;
  }
  function fromParent(d) {
    var loading = [];
    if (typeof d.css === 'string') {
      var st = document.createElement('style');
      st.textContent = d.css.replace(/@font-face\\s*\\{[^}]*\\}/g, '');
      document.head.appendChild(st);
      loading = addFonts(Array.isArray(d.fonts) && d.fonts.length === eager.length ? d.fonts : null);
    } else linkStyle();
    for (var i = 0; i < d.texts.length; i++) {
      var s = document.createElement('script');
      s.textContent = d.texts[i];
      document.head.appendChild(s);
    }
    var done = false;
    function once() { if (!done) { done = true; ready(); } }
    Promise.all(loading).then(once, once);
    setTimeout(once, 1000);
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
    fromParent(d);
  }
  window.addEventListener('message', onMessage);
  window.parent.postMessage({ type: 'scripts-needed', scripts: list, style: boot.style, fonts: eager.map(function (f) { return f.src; }) }, '*');
  setTimeout(function () {
    if (started) return;
    started = true;
    window.removeEventListener('message', onMessage);
    linkStyle();
    byAddress(0);
  }, 3000);
})();`;

interface FrameFont {
  src: string;
  family: string;
  style: string;
  weight: string;
  display: string;
  unicodeRange: string;
  /** Handed over as bytes by the parent: the subset that covers plain Latin text. */
  eager: boolean;
}

/** Font declarations of the frame's stylesheet, read once per build of it. */
const fontsOf = new Map<string, FrameFont[]>();

/**
 * The fonts the frame's stylesheet declares, each with the address of its
 * woff2 file. A file the app page also uses is named by its /assets/ address,
 * so the parent finds it in its own cache.
 */
async function frameFonts(css: Cached): Promise<FrameFont[]> {
  const hit = fontsOf.get(css.etag);
  if (hit) return hit;
  const fonts: FrameFont[] = [];
  for (const block of css.raw.toString('utf8').matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const props = new Map<string, string>();
    for (const part of block[1]!.split(';')) {
      const at = part.indexOf(':');
      if (at > 0) props.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
    }
    const file = /url\(\s*["']?\.\/([\w.-]+\.woff2)["']?\s*\)/.exec(props.get('src') ?? '')?.[1];
    const family = (props.get('font-family') ?? '').replace(/^["']|["']$/g, '');
    if (!file || !family) continue;
    const shared = await load(join(WEB_DIR, 'assets', file));
    const range = props.get('unicode-range') ?? 'U+0-10FFFF';
    fonts.push({
      src: shared ? `/assets/${file}` : `/static/frame/${file}`,
      family,
      style: props.get('font-style') ?? 'normal',
      weight: props.get('font-weight') ?? 'normal',
      display: props.get('font-display') ?? 'swap',
      unicodeRange: range,
      eager: /(^|,)\s*U\+(\?\?|0{0,4}-0{0,2}FF)\s*(,|$)/i.test(range),
    });
  }
  fontsOf.clear();
  fontsOf.set(css.etag, fonts);
  return fonts;
}
const BOOT_HASH = `sha256-${createHash('sha256').update(BOOT).digest('base64')}`;

/**
 * Share links embedded in other sites: the sites (origins) that may show a
 * link's page in a frame, by its token, and that may show the dashboard frame
 * inside it, by the link's start. Without these, nothing is embedded.
 */
export interface EmbedSites {
  ofLink(token: string): Promise<string[]>;
  ofPrefix(prefix: string): Promise<string[]>;
}

export function staticRoutes(app: Hono, plugins: PluginRegistry, embed?: EmbedSites) {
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
    // A plugin's server code (its connectors and formats) runs in the server only: browsers never get it.
    if (!plugin || !file || !PLUGIN_FILES.has(extname(relative).toLowerCase()) || plugins.isServerFile(name, relative)) return c.notFound();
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
   * plugin's) cannot add a script of its own. The stylesheet's text and the
   * fonts most pages need (their bytes) arrive the same way. When nothing
   * arrives (a page of an older version of the app), the frame loads the same
   * files by address.
   */
  app.get('/frame', async (c) => {
    const requested = (c.req.query('plugins') ?? '').split(',').filter((n) => plugins.get(n));
    // Inside an embedded link's page, the sites that show that page are this frame's ancestors too.
    const embeddedIn = embed && c.req.query('embed') ? await embed.ofPrefix(c.req.query('embed')!) : [];
    const names = [...new Set(['core', ...requested])].filter((n) => plugins.get(n)?.entry);
    const origin = new URL(c.req.url).origin;
    const files = [
      { src: '/static/vendor/echarts.min.js', file: echarts },
      { src: '/static/frame/frame.js', file: join(WEB_DIR, 'frame', 'frame.js') },
      ...names.map((n) => ({ src: `/plugins/${n}/${plugins.get(n)!.entry!}`, file: plugins.file(n, plugins.get(n)!.entry!) })),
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
    // The team's own components: one script the parent page fetches with its session (or a share's
    // key), named with the hash the server gave it. Only that exact text runs, after the plugins.
    const own = c.req.query('components');
    const ownHash = c.req.query('csha');
    if (own && ownHash && OWN_COMPONENTS.test(own) && /^[A-Za-z0-9_-]{43}=?$/.test(ownHash)) {
      const sha256 = ownHash.replace(/-/g, '+').replace(/_/g, '/').replace(/=?$/, '=');
      scripts.push({ src: own, v: ownHash.slice(0, 16), sha256 });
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
      `frame-ancestors 'self'${embeddedIn.map((site) => ` ${site}`).join('')}`,
      'sandbox allow-scripts',
    ].join('; ');
    // The stylesheet and its fonts come from the parent too (by address when it does not answer).
    const stylesheet = await load(join(WEB_DIR, 'frame', 'frame.css'));
    const boot = JSON.stringify({
      scripts: scripts.map(({ src, v }) => ({ src, v })),
      style: stylesheet ? { src: '/static/frame/frame.css', v: stylesheet.sha256.slice(0, 16).replace(/\+/g, '-').replace(/\//g, '_') } : null,
      fonts: stylesheet ? await frameFonts(stylesheet) : [],
    }).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard</title>
<script type="application/json" id="pt-boot">${boot}</script>
<script>${BOOT}</script>
</head>
<body></body>
</html>`;
    return sendFramePage(c, html, {
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
  });

  /**
   * A share link's page for other sites to show in a frame: the app, which
   * only those sites may frame. A link that does not work, or is not for
   * embedding, may be framed by none; the page then says what it says on its own.
   */
  if (embed) {
    app.get('/embed/:token', async (c) => {
      const sites = await embed.ofLink(c.req.param('token'));
      const headers = {
        'content-security-policy': APP_CSP.replace("frame-ancestors 'none'", `frame-ancestors ${sites.length ? sites.join(' ') : "'none'"}`),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      };
      return (await sendFile(c, WEB_DIR, 'index.html', headers)) ?? c.text('The web app is not built yet. Run: npm run build:web', 503, headers);
    });
  }

  /** The single-page app for every other GET that accepts HTML. */
  app.get('*', async (c, next) => {
    const path = c.req.path;
    if (path.startsWith('/api/') || path === '/mcp' || path === '/health' || path === '/scim' || path.startsWith('/scim/') || path.startsWith('/agent/')) return next();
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
