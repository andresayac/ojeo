/**
 * The scripts a dashboard frame runs: the chart library, the frame's own
 * script and the plugins. The frame cannot use the browser's cache (it has an
 * opaque origin), so it asks this page for them. Each one is fetched once per
 * version, through this page's cache, and kept for every frame that follows:
 * a dashboard, a shared link, each chart of an analysis.
 *
 * The frame's policy allows each script by the hash of its text, so what is
 * posted can only run if it is exactly the file the server named.
 */

const texts = new Map<string, Promise<string>>();

/** The only files a frame may ask for. */
const ALLOWED = /^\/(static\/vendor\/echarts\.min\.js|static\/frame\/frame\.js|plugins\/[a-z0-9][a-z0-9_-]*\/[\w-]+(\/[\w-]+)*\.m?js)$/;
const VERSION = /^[\w-]{1,32}$/;
const MAX_SCRIPTS = 20;

function scriptText(src: string, version: string): Promise<string> {
  const key = `${src}?v=${version}`;
  let hit = texts.get(key);
  if (!hit) {
    // The version in the address makes each one a file the browser keeps for good.
    hit = fetch(`${src}?v=${encodeURIComponent(version)}`, { credentials: 'same-origin' }).then((res) => {
      if (!res.ok) throw new Error(`${src}: ${res.status}`);
      return res.text();
    });
    hit.catch(() => texts.delete(key));
    texts.set(key, hit);
  }
  return hit;
}

/**
 * Answers a frame that asks for its scripts. True when the message was that
 * request (handled, or ignored because it named something else: the frame then
 * loads its scripts by address).
 */
export function answerScriptRequest(msg: unknown, frame: Window): boolean {
  if (!msg || typeof msg !== 'object' || (msg as { type?: unknown }).type !== 'scripts-needed') return false;
  const list = (msg as { scripts?: unknown }).scripts;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SCRIPTS) return true;
  const wanted: { src: string; v: string }[] = [];
  for (const item of list) {
    const src = (item as { src?: unknown } | null)?.src;
    const v = (item as { v?: unknown } | null)?.v;
    if (typeof src !== 'string' || typeof v !== 'string' || !ALLOWED.test(src) || src.includes('..') || !VERSION.test(v)) return true;
    wanted.push({ src, v });
  }
  Promise.all(wanted.map((w) => scriptText(w.src, w.v))).then(
    (all) => frame.postMessage({ type: 'scripts', texts: all }, '*'),
    // A script that could not be fetched: the frame loads them by address after a moment.
    () => undefined,
  );
  return true;
}
