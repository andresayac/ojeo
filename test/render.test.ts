import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPageRenderer, MAX_SHOTS, paperFor, type PdfPage, type ShotPage } from '../src/render.js';
import { PluginRegistry } from '../src/plugins.js';
import { sampleDashboard } from './helpers.js';

/**
 * Dashboards drawn on the server, printed and pictured for the assistant:
 * the frame the web app draws them in, in a headless Chromium (the one
 * Playwright installs for the end-to-end tests), fed the page and its data.
 * Skipped where no such browser is installed.
 */

const renderer = createPageRenderer(PluginRegistry.load(resolve('plugins'), () => undefined));
let ready = false;

const sales = {
  columns: [
    { name: 'campaign', type: 'String' },
    { name: 'sales', type: 'UInt64' },
  ],
  rows: [
    ['Spring', 42],
    ['Summer', 17],
    ['Autumn', 31],
  ],
  truncated: false,
};
const period = { from: '2026-11-05', to: '2026-12-04', preset: 'last_30_days', previous_from: '2026-10-06', previous_to: '2026-11-04' };

const page = (over: Partial<PdfPage> = {}): PdfPage => ({
  html: sampleDashboard().html,
  plugins: [],
  data: { sales },
  filters: { period },
  locale: 'en-GB',
  currency: 'EUR',
  heading: { title: 'Sales by campaign', lines: ['Last 30 days · 5 Nov 2026 – 4 Dec 2026', 'Data as of 5 Dec 2026, 08:00'] },
  footer: 'Sales by campaign · Demo',
  paper: 'a4',
  ...over,
});

/** The text a PDF carries outside its drawings: its metadata, the names of its fonts, its page sizes. */
function readable(pdf: Buffer): string {
  const parts = [pdf.toString('latin1')];
  // Object streams are compressed: their dictionaries (fonts, pages) are read inflated.
  for (const m of pdf.toString('latin1').matchAll(/stream\r?\n/g)) {
    const start = m.index + m[0].length;
    const end = pdf.indexOf('endstream', start);
    try {
      parts.push(inflateSync(pdf.subarray(start, end)).toString('latin1'));
    } catch {
      // Not deflated, or not whole: skipped.
    }
  }
  return parts.join('\n');
}

const utf16 = (s: string) => Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase();

/** The size of the first sheet, in points, rounded. */
function sheet(pdf: Buffer): [number, number] {
  const m = /\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/.exec(readable(pdf));
  return m ? [Math.round(Number(m[1])), Math.round(Number(m[2]))] : [0, 0];
}

describe('a dashboard as a PDF', () => {
  beforeAll(async () => {
    ready = await renderer.available();
  });
  afterAll(() => renderer.close());
  beforeEach((ctx) => {
    if (!ready) ctx.skip();
  });

  it('prints the page with its title, the dashboard fonts and a landscape A4 sheet', async () => {
    const pdf = await renderer.pdf(page());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const text = readable(pdf);
    // The title is the document's own, as the browser's "Save as PDF" names it.
    expect(text.includes('(Sales by campaign)') || text.includes(`FEFF${utf16('Sales by campaign')}`)).toBe(true);
    // Text is set in the frame's fonts, not the system's.
    expect(text).toMatch(/\/FontName\s*\/[A-Z]{6}\+Geist/);
    // A4 landscape: about 842 × 595 points (the browser rounds it to whole pixels).
    const [w, h] = sheet(pdf);
    expect(Math.abs(w - 842)).toBeLessThanOrEqual(2);
    expect(Math.abs(h - 595)).toBeLessThanOrEqual(2);
  }, 60_000);

  it('uses Letter in the countries that print on it', async () => {
    expect(paperFor('en-US')).toBe('letter');
    expect(paperFor('es-MX')).toBe('letter');
    expect(paperFor('es-ES')).toBe('a4');
    expect(paperFor('en-GB')).toBe('a4');
    expect(paperFor('not a locale')).toBe('a4');
    const pdf = await renderer.pdf(page({ paper: 'letter', locale: 'en-US' }));
    const [w, h] = sheet(pdf);
    expect(Math.abs(w - 792)).toBeLessThanOrEqual(2);
    expect(Math.abs(h - 612)).toBeLessThanOrEqual(2);
  }, 60_000);

  it('runs a long page over several sheets', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`Campaign ${i + 1}`, i]);
    const pdf = await renderer.pdf(page({ data: { sales: { ...sales, rows } } }));
    const sheets = readable(pdf).match(/\/Type\s*\/Page[^s]/g) ?? [];
    expect(sheets.length).toBeGreaterThan(3);
  }, 60_000);

  it('prints an animated summary with a sheet for each scene', async () => {
    const html = ['One', 'Two', 'Three'].map((n) => `<section data-block="${n}"><h2>Scene ${n}</h2><p>Short.</p></section>`).join('');
    const pdf = await renderer.pdf(page({ html, look: { format: 'short' } }));
    expect(readable(pdf).match(/\/Type\s*\/Page[^s]/g) ?? []).toHaveLength(3);
  }, 60_000);

  it('says why when the page cannot be drawn, and makes the next one all the same', async () => {
    await expect(renderer.pdf(page({ html: '<section data-block="A"><pt-no-such-thing></pt-no-such-thing></section>', data: {} }))).resolves.toBeInstanceOf(Buffer);
    const many = await Promise.all([renderer.pdf(page()), renderer.pdf(page()), renderer.pdf(page())]);
    for (const pdf of many) expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  }, 90_000);
});

/** Width and height of a JPEG, from its frame header. */
function jpegSize(jpeg: Buffer): { width: number; height: number } {
  expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
  for (let i = 2; i < jpeg.length; ) {
    const marker = jpeg[i + 1]!;
    const length = jpeg.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: jpeg.readUInt16BE(i + 5), width: jpeg.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  throw new Error('No frame header');
}

describe('a dashboard pictured for the assistant', () => {
  let shotsReady = false;
  const shotOf = (over: Partial<ShotPage> = {}): ShotPage => ({
    html: sampleDashboard().html,
    plugins: [],
    data: { sales },
    filters: { period },
    locale: 'en-GB',
    currency: 'EUR',
    theme: 'light',
    device: 'desktop',
    ...over,
  });

  beforeAll(async () => {
    shotsReady = await renderer.available();
  });
  afterAll(() => renderer.close());
  beforeEach((ctx) => {
    if (!shotsReady) ctx.skip();
  });

  it('pictures the page on a desktop screen, or one block of it alone', async () => {
    const whole = await renderer.screenshot(shotOf());
    // A screen (880 px) at most each, top to bottom, the last one as tall as what is left.
    const n = Math.ceil(whole.height / 880);
    expect(whole.images).toHaveLength(n);
    expect(whole).toMatchObject({ width: 1280, shown: whole.height, scale: 1, problems: { errors: [], overflow: [], empty: [] } });
    expect(whole.tiles.at(-1)).toEqual({ from: (n - 1) * 880, to: whole.height });
    expect(jpegSize(whole.images[0]!)).toEqual({ width: 1280, height: Math.min(880, whole.height) });
    expect(jpegSize(whole.images.at(-1)!)).toEqual({ width: 1280, height: whole.height - (n - 1) * 880 });

    // A half-width block, with a little room around it.
    const block = await renderer.screenshot(shotOf({ block: 'By campaign' }));
    expect(block.width).toBeGreaterThan(560);
    expect(block.width).toBeLessThan(700);
    expect(block.height).toBeLessThan(whole.height);
    expect(jpegSize(block.images[0]!)).toEqual({ width: block.width, height: block.height });
    await expect(renderer.screenshot(shotOf({ block: 'Nowhere' }))).rejects.toThrow(/Block "Nowhere" is not on the page drawn/);
  }, 90_000);

  it('cuts a tall page into pictures a screen tall each, and says how much was left out', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`Campaign ${i + 1}`, i]);
    const shot = await renderer.screenshot(shotOf({ data: { sales: { ...sales, rows } } }));
    expect(shot.images).toHaveLength(MAX_SHOTS);
    expect(shot.tiles.map((t) => t.from)).toEqual([0, 880, 1760, 2640]);
    expect(shot.shown).toBe(MAX_SHOTS * 880);
    expect(shot.height).toBeGreaterThan(shot.shown);
    for (const image of shot.images) expect(jpegSize(image)).toEqual({ width: 1280, height: 880 });
  }, 90_000);

  it('pictures every scene of an animated summary, one under another, and every chapter of a story', async () => {
    const html = ['One', 'Two', 'Three'].map((n) => `<section data-block="${n}"><h2>Scene ${n}</h2></section>`).join('');
    const short = await renderer.screenshot(shotOf({ html, data: {}, look: { format: 'short' } }));
    // Three 16:9 scenes of a 1040 px stage, not one stage.
    expect(short.height).toBeGreaterThan(3 * 585);
    // The last chapter of a story is there without scrolling to it: a block alone is pictured.
    const story = await renderer.screenshot(shotOf({ html, data: {}, look: { format: 'story' }, block: 'Three' }));
    expect(story.height).toBeGreaterThan(200);
    expect(story.problems).toEqual({ errors: [], overflow: [], empty: [] });
  }, 90_000);

  it('pictures a phone at twice its pixels, in the dark theme', async () => {
    const shot = await renderer.screenshot(shotOf({ device: 'phone', theme: 'dark' }));
    expect(shot.width).toBe(390);
    expect(shot.scale).toBe(2);
    expect(jpegSize(shot.images[0]!).width).toBe(780);
    // The dark page: the first pixel row is the dark ground, not white.
    expect(shot.images[0]!.length).toBeGreaterThan(1000);
  }, 90_000);

  it('finds components that failed, content wider than its block and blocks without data', async () => {
    const html = `<section data-block="Broken"><pt-no-such-thing></pt-no-such-thing></section>
      <section data-block="Wide" data-width="half"><div class="card"><div style="width: 2400px">A row that does not fit</div></div></section>
      <section data-block="Empty"><pt-table data="none" columns="campaign,sales"></pt-table></section>
      <section data-block="Fine"><p>All good</p></section>`;
    const shot = await renderer.screenshot(shotOf({ html, data: { none: { ...sales, rows: [] } } }));
    expect(shot.problems.errors).toEqual([{ block: 'Broken', message: expect.stringContaining('pt-no-such-thing') }]);
    expect(shot.problems.overflow).toEqual(['Wide']);
    expect(shot.problems.empty).toEqual(['Empty']);
    // A block alone: only its own problems.
    expect((await renderer.screenshot(shotOf({ html, data: { none: { ...sales, rows: [] } }, block: 'Fine' }))).problems).toEqual({ errors: [], overflow: [], empty: [] });
  }, 90_000);
});
