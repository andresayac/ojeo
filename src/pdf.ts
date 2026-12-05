import { Hono } from 'hono';
import type { Browser, BrowserContext } from 'playwright-core';
import { staticRoutes } from './http/static.js';
import type { PluginRegistry } from './plugins.js';

/**
 * Dashboards as PDF files, made on the server for scheduled deliveries. A
 * headless Chromium opens the frame the web app draws dashboards in, gets the
 * page and its data (already read, as whoever scheduled the delivery) and
 * prints it, as the browser's own "Save as PDF" would.
 *
 * The browser reaches nothing. Every request it makes is answered here, in
 * this process, from the frame's own files (its script, the chart library,
 * plugins, fonts); anything else is refused. The frame's policy already
 * forbids the page any connection. The browser starts with the first PDF and
 * stops after a minute without one.
 */

type SourceData = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string };

export interface PdfPage {
  /** The page's HTML, as the frame draws it. */
  html: string;
  /** Plugins whose components the page may use. */
  plugins: string[];
  data: Record<string, SourceData>;
  filters: Record<string, unknown>;
  /** The tab drawn, when the page has tabs. */
  tab?: string | undefined;
  locale: string;
  currency: string;
  look?: unknown;
  /** Tokens of the design system it is drawn with; null or left out: the platform's look. */
  design?: unknown;
  /** Written above the page: its title, and lines such as the period and when the data is from. */
  heading: { title: string; lines: string[] };
  /** Small print at the foot of every sheet, before the page number. */
  footer: string;
  paper: 'a4' | 'letter';
}

export interface PdfRenderer {
  /** Whether a browser starts. Known after the first try; a failed one is tried again ten minutes later. */
  available(): Promise<boolean>;
  render(page: PdfPage): Promise<Buffer>;
  close(): Promise<void>;
}

/** Where the browser thinks the frame lives. The name never resolves: every request is answered here. */
const ORIGIN = 'http://render.invalid';
/** The frame's files: the only addresses the browser gets an answer for. */
const FRAME_FILES = /^\/(?:frame|static\/frame\/[\w.-]+|static\/vendor\/echarts\.min\.js|plugins\/[\w.-]+\/[\w./-]+|assets\/[\w.-]+\.woff2?)$/;
/** A page that takes longer (code in it that never ends) is given up, and the browser with it. */
const RENDER_TIMEOUT = 60_000;
const IDLE_MS = 60_000;
const AT_ONCE = 2;
const RECHECK_MS = 10 * 60_000;

/** Sheets are landscape, which suits dashboards: widths in millimetres. */
const PAPER = { a4: { format: 'A4', width: 297 }, letter: { format: 'Letter', width: 279.4 } } as const;
const MARGIN_MM = 10;
const PX_PER_MM = 96 / 25.4;

/** Countries that print on US Letter; the rest of the world uses A4. */
const LETTER = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'CR', 'GT', 'PA', 'DO', 'PR', 'SV', 'NI', 'HN']);

/** The paper of a locale's country: Letter in the Americas that use it, A4 elsewhere. */
export function paperFor(locale: string): 'a4' | 'letter' {
  try {
    const region = new Intl.Locale(locale).maximize().region;
    return region && LETTER.has(region) ? 'letter' : 'a4';
  } catch {
    return 'a4';
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The few browser objects the page functions below touch. They run in the
// browser, not here; the server is compiled without the DOM's types.
interface PageElement {
  textContent: string | null;
  className: string;
  style: { cssText: string };
  appendChild(child: PageElement): void;
}
declare const window: {
  __ptReady?: boolean;
  __ptDrawn?: { type: string; message?: unknown } | null;
  __ptFiles(asked: unknown): Promise<{ texts: string[]; css?: string }>;
  addEventListener(type: 'message', listener: (event: { source: unknown; data: unknown }) => void): void;
  postMessage(message: unknown, target: string): void;
};
declare const document: {
  title: string;
  fonts: { ready: Promise<unknown>; forEach(cb: (face: { load(): Promise<unknown> }) => void): void };
  body: PageElement & { firstChild: unknown; insertBefore(child: PageElement, before: unknown): void };
  createElement(tag: string): PageElement;
};
declare function requestAnimationFrame(cb: () => void): number;

/**
 * Runs in the page before its own scripts. The frame talks to its parent,
 * which here is the page itself: this answers it as the web app does (the
 * scripts' text, which the frame's policy allows by hash) and notes when it is
 * ready and when it drew the page.
 */
function listen() {
  window.addEventListener('message', (event) => {
    const d = event.data as { type?: unknown } | null;
    if (event.source !== window || !d || typeof d !== 'object') return;
    if (d.type === 'scripts-needed') {
      window.__ptFiles(d).then(
        (files) => window.postMessage({ type: 'scripts', texts: files.texts, css: files.css }, '*'),
        // Unanswered, the frame loads the same files by address after a moment.
        () => undefined,
      );
    } else if (d.type === 'ready') window.__ptReady = true;
    else if (d.type === 'rendered' || d.type === 'error') window.__ptDrawn = d as { type: string; message?: unknown };
  });
}

/** Loads every font the page declares, so text is measured and printed in it. */
function loadFonts() {
  const loading: Promise<unknown>[] = [];
  document.fonts.forEach((face) => loading.push(face.load().catch(() => null)));
  return Promise.all(loading);
}

function draw(payload: Record<string, unknown>) {
  window.__ptDrawn = null;
  window.postMessage({ type: 'render', ...payload }, '*');
}

/** The title and lines above the page, in the page's own colors and fonts. */
function writeHeading(heading: { title: string; lines: string[] }) {
  document.title = heading.title;
  const head = document.createElement('header');
  head.className = 'pt-pdf-head';
  head.style.cssText = 'padding: 2px 2px 12px; margin-bottom: 12px; border-bottom: 1px solid var(--line); color: var(--ink);';
  const title = document.createElement('h1');
  title.textContent = heading.title;
  title.style.cssText = 'margin: 0 0 4px; font-family: var(--display); font-size: 22px; line-height: 1.25; font-weight: 600;';
  head.appendChild(title);
  for (const line of heading.lines) {
    const p = document.createElement('p');
    p.textContent = line;
    p.style.cssText = 'margin: 0; font-size: 12px; color: var(--muted);';
    head.appendChild(p);
  }
  document.body.insertBefore(head, document.body.firstChild);
}

/** Waits for fonts and two frames, so charts that resize after the first drawing are done. */
function settle() {
  return document.fonts.ready.then(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** What the frame asks for: its scripts and stylesheet by address and version. Anything else is refused. */
function askedFiles(asked: unknown): { scripts: string[]; style: string | null } | null {
  if (!asked || typeof asked !== 'object') return null;
  const a = asked as { scripts?: unknown; style?: unknown };
  const address = (f: unknown) =>
    f && typeof f === 'object' && typeof (f as { src?: unknown }).src === 'string' && typeof (f as { v?: unknown }).v === 'string'
      ? `${(f as { src: string }).src}?v=${encodeURIComponent((f as { v: string }).v)}`
      : null;
  if (!Array.isArray(a.scripts) || a.scripts.length > 50) return null;
  const scripts = a.scripts.map(address);
  if (scripts.some((s) => s === null)) return null;
  return { scripts: scripts as string[], style: a.style ? address(a.style) : null };
}

export function createPdfRenderer(plugins: PluginRegistry, options: { executablePath?: string | undefined } = {}): PdfRenderer {
  // The frame's files, served by the same routes as the app's, without its pages or API.
  const files = new Hono();
  staticRoutes(files, plugins);

  async function serve(address: string): Promise<Response | null> {
    const url = new URL(address, ORIGIN);
    if (url.origin !== ORIGIN || !FRAME_FILES.test(url.pathname)) return null;
    const res = await files.fetch(new Request(url));
    return res.ok ? res : null;
  }

  async function text(address: string): Promise<string> {
    const res = await serve(address);
    if (!res) throw new Error(`No frame file at ${address}`);
    return res.text();
  }

  let browser: Promise<Browser> | null = null;
  let checked: { ok: boolean; at: number } | null = null;
  let idle: NodeJS.Timeout | null = null;
  let running = 0;
  const waiting: (() => void)[] = [];

  function start(): Promise<Browser> {
    if (browser) return browser;
    const launching = import('playwright-core').then(({ chromium }) =>
      chromium.launch({
        headless: true,
        timeout: 30_000,
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        // Nothing the page does reaches the network: no name lookups ahead of time, no WebRTC outside a proxy.
        args: ['--dns-prefetch-disable', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      }),
    );
    browser = launching;
    launching.then(
      (b) =>
        b.on('disconnected', () => {
          if (browser === launching) browser = null;
        }),
      (err: unknown) => {
        if (browser === launching) browser = null;
        checked = { ok: false, at: Date.now() };
        console.warn('[pdf] the browser did not start:', (err instanceof Error ? err.message : String(err)).split('\n')[0]);
      },
    );
    return launching;
  }

  function stop() {
    const b = browser;
    browser = null;
    void b?.then((x) => x.close()).catch(() => undefined);
  }

  function stopWhenIdle() {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      idle = null;
      if (!running) stop();
    }, IDLE_MS);
    idle.unref();
  }

  async function take() {
    if (idle) {
      clearTimeout(idle);
      idle = null;
    }
    if (running < AT_ONCE) {
      running++;
      return;
    }
    // The place is handed over by whoever leaves it, so nobody slips in between.
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  function leave() {
    const next = waiting.shift();
    if (next) return next();
    running--;
    if (!running) stopWhenIdle();
  }

  async function print(b: Browser, input: PdfPage, opened: (c: BrowserContext) => void): Promise<Buffer> {
    const paper = PAPER[input.paper];
    // The page is laid out at the width it prints at, so charts are drawn at their printed size.
    const width = Math.floor((paper.width - 2 * MARGIN_MM) * PX_PER_MM);
    const context = await b.newContext({
      viewport: { width, height: 800 },
      reducedMotion: 'reduce',
      colorScheme: 'light',
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: input.locale,
    });
    opened(context);
    context.setDefaultTimeout(RENDER_TIMEOUT);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const res = request.method() === 'GET' ? await serve(request.url()).catch(() => null) : null;
      if (!res) return route.abort('blockedbyclient');
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    await context.exposeBinding('__ptFiles', async (_source, asked: unknown) => {
      const wanted = askedFiles(asked);
      if (!wanted) throw new Error('Not files of the frame');
      return { texts: await Promise.all(wanted.scripts.map(text)), ...(wanted.style ? { css: await text(wanted.style) } : {}) };
    });
    await context.addInitScript(listen);
    const page = await context.newPage();
    // Drawn for paper from the start: the print colors, and nothing laid out again when printing.
    await page.emulateMedia({ media: 'print' });
    await page.goto(`${ORIGIN}/frame?plugins=${encodeURIComponent(input.plugins.join(','))}`);
    await page.waitForFunction(() => window.__ptReady === true);
    await page.evaluate(loadFonts);
    await page.evaluate(draw, {
      html: input.html,
      data: input.data,
      filters: input.filters,
      theme: 'light',
      locale: input.locale,
      currency: input.currency,
      ...(input.tab ? { tab: input.tab } : {}),
      ...(input.look ? { look: input.look } : {}),
      ...(input.design ? { design: input.design } : {}),
    });
    const drawn = await (await page.waitForFunction(() => window.__ptDrawn)).jsonValue();
    if (drawn && drawn.type === 'error') throw new Error(`The page could not be drawn: ${String(drawn.message ?? '')}`);
    await page.evaluate(writeHeading, input.heading);
    await page.evaluate(settle);
    return page.pdf({
      format: paper.format,
      landscape: true,
      printBackground: true,
      margin: { top: `${MARGIN_MM}mm`, right: `${MARGIN_MM}mm`, bottom: `${MARGIN_MM + 4}mm`, left: `${MARGIN_MM}mm` },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;margin:0 ${MARGIN_MM}mm;display:flex;justify-content:space-between;gap:16px;font-family:Arial,sans-serif;font-size:8px;color:#585e68;"><span>${esc(input.footer)}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
    });
  }

  return {
    async available() {
      if (checked && (checked.ok || Date.now() - checked.at < RECHECK_MS)) return checked.ok;
      try {
        await start();
        checked = { ok: true, at: Date.now() };
        if (!running) stopWhenIdle();
        return true;
      } catch {
        return false;
      }
    },

    async render(input) {
      await take();
      let context: BrowserContext | null = null;
      let timer: NodeJS.Timeout | undefined;
      try {
        const b = await start();
        checked = { ok: true, at: Date.now() };
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // A page stuck in its own code would hold the browser: it goes, and the next PDF starts another.
            stop();
            reject(new Error('The PDF took too long to make.'));
          }, RENDER_TIMEOUT);
        });
        return await Promise.race([print(b, input, (c) => (context = c)), timeout]);
      } finally {
        clearTimeout(timer);
        await (context as BrowserContext | null)?.close().catch(() => undefined);
        leave();
      }
    },

    async close() {
      if (idle) clearTimeout(idle);
      idle = null;
      const b = browser;
      browser = null;
      await b?.then((x) => x.close()).catch(() => undefined);
    },
  };
}
