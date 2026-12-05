import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPdfRenderer, paperFor, type PdfPage } from '../src/pdf.js';
import { PluginRegistry } from '../src/plugins.js';
import { sampleDashboard } from './helpers.js';

/**
 * Dashboards printed on the server: the frame the web app draws them in, in a
 * headless Chromium (the one Playwright installs for the end-to-end tests),
 * fed the page and its data. Skipped where no such browser is installed.
 */

const renderer = createPdfRenderer(PluginRegistry.load(resolve('plugins'), () => undefined));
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
    const pdf = await renderer.render(page());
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
    const pdf = await renderer.render(page({ paper: 'letter', locale: 'en-US' }));
    const [w, h] = sheet(pdf);
    expect(Math.abs(w - 792)).toBeLessThanOrEqual(2);
    expect(Math.abs(h - 612)).toBeLessThanOrEqual(2);
  }, 60_000);

  it('runs a long page over several sheets', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`Campaign ${i + 1}`, i]);
    const pdf = await renderer.render(page({ data: { sales: { ...sales, rows } } }));
    const sheets = readable(pdf).match(/\/Type\s*\/Page[^s]/g) ?? [];
    expect(sheets.length).toBeGreaterThan(3);
  }, 60_000);

  it('says why when the page cannot be drawn, and makes the next one all the same', async () => {
    await expect(renderer.render(page({ html: '<section data-block="A"><pt-no-such-thing></pt-no-such-thing></section>', data: {} }))).resolves.toBeInstanceOf(Buffer);
    const many = await Promise.all([renderer.render(page()), renderer.render(page()), renderer.render(page())]);
    for (const pdf of many) expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  }, 90_000);
});
