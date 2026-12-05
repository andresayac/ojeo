/**
 * What a dashboard frame needs to start: the chart library, the frame's own
 * script, the plugins, the frame's stylesheet and the fonts most pages use.
 * The frame cannot use the browser's cache (it has an opaque origin), so it
 * asks this page for them. Each one is fetched once per version, through this
 * page's cache, and kept for every frame that follows: a dashboard, a shared
 * link, each chart of an analysis. Fonts the app itself uses come from the
 * same files, so most are already here.
 *
 * The frame's policy allows each script by the hash of its text, so what is
 * posted can only run if it is exactly the file the server named.
 */

const texts = new Map<string, Promise<string>>();
const bytes = new Map<string, Promise<ArrayBuffer>>();

/** The only files a frame may ask for. */
const SCRIPT = /^\/(static\/vendor\/echarts\.min\.js|static\/frame\/frame\.js|plugins\/[a-z0-9][a-z0-9_-]*\/[\w-]+(\/[\w-]+)*\.m?js)$/;
/** The team's own components (src/http/static.ts names the same addresses): fetched with this page's session or a share's key. */
const OWN_COMPONENTS =
  /^\/api\/(components\/own\/(draft|published|pt-x-[a-z][a-z0-9-]{1,40}\/\d{1,6})|shared\/[A-Za-z0-9_-]{8,100}\/components|team-shares\/[0-9a-f-]{36}\/components)\.js$/;
const STYLE = /^\/static\/frame\/frame\.css$/;
const FONT = /^\/(assets|static\/frame)\/[\w-]+\.woff2$/;
const VERSION = /^[\w-]{1,32}$/;
const MAX_FILES = 20;

function fetched<T>(cache: Map<string, Promise<T>>, address: string, read: (res: Response) => Promise<T>): Promise<T> {
  let hit = cache.get(address);
  if (!hit) {
    hit = fetch(address, { credentials: 'same-origin' }).then((res) => {
      if (!res.ok) throw new Error(`${address}: ${res.status}`);
      return read(res);
    });
    hit.catch(() => cache.delete(address));
    cache.set(address, hit);
  }
  return hit;
}

// The version in the address makes each one a file the browser keeps for good.
const versioned = (src: string, v: string) => `${src}?v=${encodeURIComponent(v)}`;

function isVersioned(item: unknown, pattern: RegExp): item is { src: string; v: string } {
  const src = (item as { src?: unknown } | null)?.src;
  const v = (item as { v?: unknown } | null)?.v;
  return typeof src === 'string' && typeof v === 'string' && pattern.test(src) && !src.includes('..') && VERSION.test(v);
}

/**
 * Answers a frame that asks for what it needs. True when the message was that
 * request (handled, or ignored because it named something else: the frame then
 * loads everything by address after a moment).
 */
export function answerScriptRequest(msg: unknown, frame: Window): boolean {
  if (!msg || typeof msg !== 'object' || (msg as { type?: unknown }).type !== 'scripts-needed') return false;
  const { scripts, style, fonts } = msg as { scripts?: unknown; style?: unknown; fonts?: unknown };
  if (!Array.isArray(scripts) || scripts.length === 0 || scripts.length > MAX_FILES || !scripts.every((s) => isVersioned(s, SCRIPT) || isVersioned(s, OWN_COMPONENTS))) return true;
  // A frame of an older server asks for scripts only.
  const css = style === undefined || style === null ? null : isVersioned(style, STYLE) ? style : undefined;
  const faces = fonts === undefined ? [] : Array.isArray(fonts) && fonts.length <= MAX_FILES && fonts.every((f) => typeof f === 'string' && FONT.test(f)) ? (fonts as string[]) : undefined;
  if (css === undefined || faces === undefined) return true;
  Promise.all([
    Promise.all(scripts.map((s) => fetched(texts, versioned(s.src, s.v), (res) => res.text()))),
    css ? fetched(texts, versioned(css.src, css.v), (res) => res.text()) : Promise.resolve(null),
    // Font files carry a hash in their names: the address alone is their version.
    Promise.all(faces.map((src) => fetched(bytes, src, (res) => res.arrayBuffer()))),
  ]).then(
    ([all, text, buffers]) => frame.postMessage({ type: 'scripts', texts: all, ...(text !== null ? { css: text, fonts: buffers } : {}) }, '*'),
    // Something could not be fetched: the frame loads everything by address after a moment.
    () => undefined,
  );
  return true;
}
