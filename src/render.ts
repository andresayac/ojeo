import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { staticRoutes } from './http/static.js';
import { BRIDGE_FILE, PAGE_BRIDGE, pageFileType, withBridge } from './pages.js';
import type { PluginRegistry } from './plugins.js';

/**
 * Dashboards drawn on the server by a headless Chromium: printed as PDF files
 * for scheduled deliveries, and pictured for the assistant, which looks at
 * a dashboard to see how it really looks. The browser opens the frame the
 * web app draws dashboards in and gets the page and its data, already read
 * as whoever asked.
 *
 * The browser reaches nothing. Every request it makes is answered here, in
 * this process, from the frame's own files (its script, the chart library,
 * plugins, fonts); anything else is refused. The frame's policy already
 * forbids the page any connection. The browser starts with the first page
 * and stops after a minute without one.
 */

type SourceData = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string };

/** A page to draw: what the frame gets from the web app. */
export interface DrawnPage {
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
  /** The script of the team's own components the page uses (a bundle of their code); left out: none. */
  components?: string | null | undefined;
  /**
   * A page made outside the platform, drawn instead of html: its files and the
   * one opened first. It is drawn closed, as on the web before a lead allows
   * it: its own files only.
   */
  page?: { entry: string; files: { path: string; content: Buffer }[] } | null | undefined;
}

export interface PdfPage extends DrawnPage {
  /** Written above the page: its title, and lines such as the period and when the data is from. */
  heading: { title: string; lines: string[] };
  /** Small print at the foot of every sheet, before the page number. */
  footer: string;
  paper: 'a4' | 'letter';
}

export const SHOT_DEVICES = ['desktop', 'phone'] as const;
export type ShotDevice = (typeof SHOT_DEVICES)[number];

export interface ShotPage extends DrawnPage {
  theme: 'light' | 'dark';
  device: ShotDevice;
  /** Only this block, by its data-block. */
  block?: string | undefined;
}

/** What the drawing found wrong, by block. */
export interface ShotProblems {
  /** Components that could not draw, with what they said. */
  errors: { block: string; message: string }[];
  /** Blocks with content wider than their box: it scrolls sideways or is cut. */
  overflow: string[];
  /** Blocks with a component that had no data to show. */
  empty: string[];
}

export interface Shot {
  /** JPEG pictures, top to bottom, each at most one screen tall. */
  images: Buffer[];
  /** Width and height of what was pictured, in CSS pixels (the whole page or the block). */
  width: number;
  height: number;
  /** Pixels from the top that the pictures cover; less than height when the page is taller than they can show. */
  shown: number;
  /** Where each picture starts and ends, in CSS pixels from the top of what was pictured. */
  tiles: { from: number; to: number }[];
  /** Device pixels per CSS pixel: 2 on a phone. */
  scale: number;
  problems: ShotProblems;
}

export interface PageRenderer {
  /** Whether a browser starts. Known after the first try; a failed one is tried again ten minutes later. */
  available(): Promise<boolean>;
  pdf(page: PdfPage): Promise<Buffer>;
  screenshot(page: ShotPage): Promise<Shot>;
  close(): Promise<void>;
}

/** Where the browser thinks the frame lives. The name never resolves: every request is answered here. */
const ORIGIN = 'http://render.invalid';
/** The frame's files: the only addresses the browser gets an answer for. */
const FRAME_FILES = /^\/(?:frame|static\/frame\/[\w.-]+|static\/vendor\/echarts\.min\.js|plugins\/[\w.-]+\/[\w./-]+|assets\/[\w.-]+\.woff2?)$/;
/** Where the frame asks for the team's own components; answered here from the page's input. */
const OWN_SRC = '/api/components/own/draft.js';
/** A page that takes longer (code in it that never ends) is given up, and the browser with it. */
const RENDER_TIMEOUT = 60_000;
const IDLE_MS = 60_000;
const AT_ONCE = 2;
/** After a page made outside the platform says it has its data, the time its own code gets to draw. */
const PAGE_SETTLE_MS = 800;
const RECHECK_MS = 10 * 60_000;

/** Sheets are landscape, which suits dashboards: widths in millimetres. */
const PAPER = { a4: { format: 'A4', width: 297 }, letter: { format: 'Letter', width: 279.4 } } as const;
const MARGIN_MM = 10;
const PX_PER_MM = 96 / 25.4;

/**
 * Screens a picture is taken on, in CSS pixels, and the height of each
 * picture. Each one stays under what the model reads without shrinking it
 * (about 1.15 million pixels, 1,568 on the long side), so text stays legible.
 */
const DEVICES: Record<ShotDevice, { width: number; height: number; scale: number; tile: number }> = {
  desktop: { width: 1280, height: 900, scale: 1, tile: 880 },
  phone: { width: 390, height: 844, scale: 2, tile: 700 },
};
/** Pictures of one page at most: a taller page is shown from its top, and the answer says how much is left. */
export const MAX_SHOTS = 4;
/** Room around a block pictured alone. */
const BLOCK_MARGIN = 8;
const JPEG_QUALITY = 80;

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
  style: { cssText: string; overflow: string };
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  appendChild(child: PageElement): void;
  getAttribute(name: string): string | null;
  querySelector(selector: string): PageElement | null;
  querySelectorAll(selector: string): ArrayLike<PageElement>;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}
declare const window: {
  __ptReady?: boolean;
  __ptDrawn?: { type: string; message?: unknown } | null;
  __ptFiles(asked: unknown): Promise<{ texts: string[]; css?: string }>;
  scrollX: number;
  scrollY: number;
  addEventListener(type: 'message', listener: (event: { source: unknown; data: unknown }) => void): void;
  postMessage(message: unknown, target: string): void;
};
declare const document: {
  title: string;
  fonts: { ready: Promise<unknown>; forEach(cb: (face: { load(): Promise<unknown> }) => void): void };
  documentElement: PageElement;
  body: PageElement & { firstChild: unknown; insertBefore(child: PageElement, before: unknown): void };
  createElement(tag: string): PageElement;
  querySelector(selector: string): PageElement | null;
  querySelectorAll(selector: string): ArrayLike<PageElement>;
};
declare function getComputedStyle(el: PageElement): { overflowX: string };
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

/** Gives a page made outside the platform its data, as the web app does. */
function givePage(state: Record<string, unknown>) {
  window.__ptDrawn = null;
  window.postMessage({ type: 'pt-page', state }, '*');
}

/** The title and lines above the page, in the page's own colors and fonts. */
function writeHeading(heading: { title: string; lines: string[] }) {
  document.title = heading.title;
  const head = document.createElement('header');
  head.className = 'pt-pdf-head';
  // A page made outside the platform has none of its colors or fonts: each has its own fallback.
  head.style.cssText = 'padding: 2px 2px 12px; margin-bottom: 12px; border-bottom: 1px solid var(--line, #e2e5e9); color: var(--ink, #15171b); font-family: var(--font, system-ui, sans-serif);';
  const title = document.createElement('h1');
  title.textContent = heading.title;
  title.style.cssText = 'margin: 0 0 4px; font-family: var(--display, inherit); font-size: 22px; line-height: 1.25; font-weight: 600;';
  head.appendChild(title);
  for (const line of heading.lines) {
    const p = document.createElement('p');
    p.textContent = line;
    p.style.cssText = 'margin: 0; font-size: 12px; color: var(--muted, #585e68);';
    head.appendChild(p);
  }
  document.body.insertBefore(head, document.body.firstChild);
}

/** Waits for fonts and two frames, so charts that resize after the first drawing are done. */
function settle() {
  return document.fonts.ready.then(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/**
 * The drawn page measured for a picture, and what is wrong in it: components
 * that failed, content wider than its block, components without data. The
 * frame never scrolls itself (its parent sizes it), so it is opened up first.
 */
function inspect(block: string | null) {
  document.documentElement.style.overflow = 'visible';
  const problems: { errors: { block: string; message: string }[]; overflow: string[]; empty: string[] } = { errors: [], overflow: [], empty: [] };
  const blocks = Array.from(document.querySelectorAll('main.pt-page > [data-block]'));
  for (const el of blocks) {
    const name = el.getAttribute('data-block') ?? '';
    if (block !== null && name !== block) continue;
    for (const error of Array.from(el.querySelectorAll('.pt-error'))) problems.errors.push({ block: name, message: (error.textContent ?? '').trim().slice(0, 300) });
    let wide = el.scrollWidth > el.clientWidth + 1;
    if (!wide) {
      for (const inner of Array.from(el.querySelectorAll('*'))) {
        const x = getComputedStyle(inner).overflowX;
        if ((x === 'auto' || x === 'scroll') && inner.scrollWidth > inner.clientWidth + 1) {
          wide = true;
          break;
        }
      }
    }
    if (wide) problems.overflow.push(name);
    if (el.querySelector('.pt-empty')) problems.empty.push(name);
  }
  const page = document.documentElement;
  const target = block === null ? null : (blocks.find((el) => el.getAttribute('data-block') === block) ?? null);
  const box = target ? target.getBoundingClientRect() : null;
  // Down to the end of the page's content: the window is taller than a short page.
  const main = document.querySelector('main.pt-page');
  const end = main ? main.getBoundingClientRect() : null;
  return {
    problems,
    found: block === null || target !== null,
    page: { width: page.scrollWidth, height: end ? Math.ceil(end.y + end.height + window.scrollY) + 2 : page.scrollHeight },
    box: box ? { x: box.x + window.scrollX, y: box.y + window.scrollY, width: box.width, height: box.height } : null,
  };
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

/** Where the pictures of a region start, top to bottom: each at most tile tall, MAX_SHOTS at most. */
export function tilesOf(top: number, height: number, tile: number): { y: number; height: number }[] {
  const out: { y: number; height: number }[] = [];
  for (let y = 0; y < height && out.length < MAX_SHOTS; y += tile) out.push({ y: top + y, height: Math.min(tile, height - y) });
  return out;
}

export function createPageRenderer(plugins: PluginRegistry, options: { executablePath?: string | undefined } = {}): PageRenderer {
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
        console.warn('[render] the browser did not start:', (err instanceof Error ? err.message : String(err)).split('\n')[0]);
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

  /**
   * A browser page with a page made outside the platform in it, given its
   * data. Every request is answered from the page's own files (and the
   * platform's script); anything else is refused, as for a page not allowed.
   */
  async function openPage(
    b: Browser,
    input: DrawnPage & { page: NonNullable<DrawnPage['page']> },
    screen: { width: number; height: number; scale: number; mobile: boolean; media: 'print' | 'screen'; theme: 'light' | 'dark' },
    opened: (c: BrowserContext) => void,
  ): Promise<Page> {
    const context = await b.newContext({
      viewport: { width: screen.width, height: screen.height },
      deviceScaleFactor: screen.scale,
      isMobile: screen.mobile,
      hasTouch: screen.mobile,
      reducedMotion: 'reduce',
      colorScheme: screen.theme,
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: input.locale,
    });
    opened(context);
    context.setDefaultTimeout(RENDER_TIMEOUT);
    const files = new Map(input.page.files.map((f) => [f.path, f.content]));
    const folder = '/page/drawn/';
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || url.origin !== ORIGIN || !url.pathname.startsWith(folder)) return route.abort('blockedbyclient');
      let path: string;
      try {
        path = decodeURIComponent(url.pathname.slice(folder.length));
      } catch {
        return route.abort('blockedbyclient');
      }
      if (path === BRIDGE_FILE) return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: PAGE_BRIDGE });
      const content = files.get(path);
      const type = pageFileType(path);
      if (!content || !type) return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
      const body = type.startsWith('text/html') ? withBridge(content.toString('utf8'), `${folder}${BRIDGE_FILE}`) : content;
      return route.fulfill({ status: 200, contentType: type, body });
    });
    await context.addInitScript(listen);
    const page = await context.newPage();
    await page.emulateMedia({ media: screen.media });
    await page.goto(`${ORIGIN}${folder}${input.page.entry.split('/').map(encodeURIComponent).join('/')}`);
    await page.waitForFunction(() => window.__ptReady === true);
    await page.evaluate(givePage, {
      data: input.data,
      filters: input.filters,
      locale: input.locale,
      currency: input.currency,
      theme: screen.theme,
    });
    await page.waitForFunction(() => window.__ptDrawn);
    // Its own code may still be drawing (charts that grow into place): a moment more.
    await page.waitForTimeout(PAGE_SETTLE_MS);
    return page;
  }

  /** A browser page with the frame in it, the dashboard drawn and settled. */
  async function open(
    b: Browser,
    input: DrawnPage,
    screen: { width: number; height: number; scale: number; mobile: boolean; media: 'print' | 'screen'; theme: 'light' | 'dark' },
    opened: (c: BrowserContext) => void,
  ): Promise<Page> {
    if (input.page) return openPage(b, { ...input, page: input.page }, screen, opened);
    const context = await b.newContext({
      viewport: { width: screen.width, height: screen.height },
      deviceScaleFactor: screen.scale,
      isMobile: screen.mobile,
      hasTouch: screen.mobile,
      reducedMotion: 'reduce',
      colorScheme: screen.theme,
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: input.locale,
    });
    opened(context);
    context.setDefaultTimeout(RENDER_TIMEOUT);
    // The team's own components: served here, at the address and with the hash the frame's policy names.
    const own = input.components ? { src: OWN_SRC, code: input.components, sha: createHash('sha256').update(input.components).digest('base64') } : null;
    const ownText = (address: string) => (own && address.split('?')[0] === own.src ? own.code : null);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const mine = request.method() === 'GET' ? ownText(new URL(request.url()).pathname) : null;
      if (mine !== null) return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: mine });
      const res = request.method() === 'GET' ? await serve(request.url()).catch(() => null) : null;
      if (!res) return route.abort('blockedbyclient');
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    await context.exposeBinding('__ptFiles', async (_source, asked: unknown) => {
      const wanted = askedFiles(asked);
      if (!wanted) throw new Error('Not files of the frame');
      return { texts: await Promise.all(wanted.scripts.map((a) => ownText(a) ?? text(a))), ...(wanted.style ? { css: await text(wanted.style) } : {}) };
    });
    await context.addInitScript(listen);
    const page = await context.newPage();
    // For paper, drawn in the print colors from the start, so nothing is laid out again when printing.
    await page.emulateMedia({ media: screen.media });
    const ownParams = own ? `&components=${encodeURIComponent(own.src)}&csha=${own.sha.replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '')}` : '';
    await page.goto(`${ORIGIN}/frame?plugins=${encodeURIComponent(input.plugins.join(','))}${ownParams}`);
    await page.waitForFunction(() => window.__ptReady === true);
    await page.evaluate(loadFonts);
    await page.evaluate(draw, {
      html: input.html,
      data: input.data,
      filters: input.filters,
      theme: screen.theme,
      locale: input.locale,
      currency: input.currency,
      // On paper and in pictures a story or a summary shows every chapter and scene, nothing moving.
      still: true,
      ...(input.tab ? { tab: input.tab } : {}),
      ...(input.look ? { look: input.look } : {}),
      ...(input.design ? { design: input.design } : {}),
    });
    const drawn = await (await page.waitForFunction(() => window.__ptDrawn)).jsonValue();
    if (drawn && drawn.type === 'error') throw new Error(`The page could not be drawn: ${String(drawn.message ?? '')}`);
    return page;
  }

  async function print(b: Browser, input: PdfPage, opened: (c: BrowserContext) => void): Promise<Buffer> {
    const paper = PAPER[input.paper];
    // The page is laid out at the width it prints at, so charts are drawn at their printed size.
    const width = Math.floor((paper.width - 2 * MARGIN_MM) * PX_PER_MM);
    const page = await open(b, input, { width, height: 800, scale: 1, mobile: false, media: 'print', theme: 'light' }, opened);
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

  async function picture(b: Browser, input: ShotPage, opened: (c: BrowserContext) => void): Promise<Shot> {
    const device = DEVICES[input.device];
    const mobile = input.device === 'phone';
    const page = await open(b, input, { width: device.width, height: device.height, scale: device.scale, mobile, media: 'screen', theme: input.theme }, opened);
    await page.evaluate(settle);
    const seen = await page.evaluate(inspect, input.block ?? null);
    if (!seen.found) throw new Error(`Block "${input.block}" is not on the page drawn.`);
    // The whole page, or the block with a little room around it.
    const region = seen.box
      ? {
          x: Math.max(0, Math.floor(seen.box.x - BLOCK_MARGIN)),
          y: Math.max(0, Math.floor(seen.box.y - BLOCK_MARGIN)),
          width: Math.min(seen.page.width, Math.ceil(seen.box.width + 2 * BLOCK_MARGIN)),
          height: Math.ceil(seen.box.height + 2 * BLOCK_MARGIN),
        }
      : { x: 0, y: 0, width: Math.min(seen.page.width, device.width), height: seen.page.height };
    const images: Buffer[] = [];
    const tiles = tilesOf(region.y, region.height, device.tile);
    for (const tile of tiles) {
      images.push(
        await page.screenshot({
          type: 'jpeg',
          quality: JPEG_QUALITY,
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
          clip: { x: region.x, y: tile.y, width: region.width, height: tile.height },
        }),
      );
    }
    return {
      images,
      width: region.width,
      height: region.height,
      shown: Math.min(region.height, MAX_SHOTS * device.tile),
      tiles: tiles.map((t) => ({ from: t.y - region.y, to: t.y - region.y + t.height })),
      scale: device.scale,
      problems: seen.problems,
    };
  }

  /** Runs one drawing with a place in the browser, given up (with the browser) if it takes too long. */
  async function run<T>(work: (b: Browser, opened: (c: BrowserContext) => void) => Promise<T>, tooLong: string): Promise<T> {
    await take();
    let context: BrowserContext | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const b = await start();
      checked = { ok: true, at: Date.now() };
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // A page stuck in its own code would hold the browser: it goes, and the next page starts another.
          stop();
          reject(new Error(tooLong));
        }, RENDER_TIMEOUT);
      });
      return await Promise.race([work(b, (c) => (context = c)), timeout]);
    } finally {
      clearTimeout(timer);
      await (context as BrowserContext | null)?.close().catch(() => undefined);
      leave();
    }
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

    pdf: (input) => run((b, opened) => print(b, input, opened), 'The PDF took too long to make.'),

    screenshot: (input) => run((b, opened) => picture(b, input, opened), 'The picture took too long to take.'),

    async close() {
      if (idle) clearTimeout(idle);
      idle = null;
      const b = browser;
      browser = null;
      await b?.then((x) => x.close()).catch(() => undefined);
    },
  };
}
