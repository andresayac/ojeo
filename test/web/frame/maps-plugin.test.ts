import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../web/frame/runtime';
import '../../../plugins/maps/index.js';
import { charts, fakeEcharts, lastChart, maps } from './fake-echarts';
import { draw, listen, page, send, source, text } from './harness';

/* The maps plugin: an amount per country, found by code or by name, on a world map. */

beforeEach(() => {
  listen();
  charts.length = 0;
  window.echarts = fakeEcharts;
});

afterEach(() => {
  send({ type: 'select-mode', on: false });
  vi.restoreAllMocks();
});

function show(html: string, data: Record<string, unknown>, locale = 'en-US') {
  draw(`<section data-block="b">${html}</section>`, { data, locale });
  return page()!.querySelector<HTMLElement>('.pt-component')!;
}

const sales = source({ country: 'String', revenue: 'Int32' }, [
  ['ES', 100],
  ['España', 50],
  ['Colombia', 80],
  ['mex', 30],
  ['Atlantis', 9],
  [null, 1],
]);

describe('pt-map', () => {
  it('finds countries by code or by name, adds up each one, and names those it cannot find', () => {
    const el = show('<pt-map data="sales" region="country" value="revenue" format="int" title="Revenue"></pt-map>', { sales }, 'es-ES');
    const world = maps.get('pt-world');
    expect(world.features).toHaveLength(176);
    const o = lastChart().option;
    const [series] = o.series;
    expect(series.map).toBe('pt-world');
    expect(series.data.map((d: { name: string; value: number }) => [d.name, d.value])).toEqual([
      ['ES', 150],
      ['CO', 80],
      ['MX', 30],
    ]);
    expect([o.visualMap.min, o.visualMap.max]).toEqual([30, 150]);
    // Framed on the countries with data: from Mexico to Spain.
    const [[west, north], [east, south]] = series.boundingCoords;
    expect(west).toBeLessThan(-110);
    expect(east).toBeGreaterThan(0);
    expect(north).toBeGreaterThan(40);
    expect(south).toBeLessThan(0);
    // In the page's language, and the data's words as text.
    expect(o.tooltip.formatter({ name: 'ES', data: series.data[0] })).toBe('España<br><strong>150</strong>');
    expect(o.tooltip.formatter({ name: 'FR' })).toBe('Francia');
    expect(text(el.querySelector('.pt-chart-note'))).toBe('No están en el mapa: Atlantis.');
    expect(lastChart().getDom().getAttribute('aria-label')).toBe('Mapa por países: Revenue. 3 países, de 30 a 150; el más alto España (150).');
  });

  it('draws the whole world when asked, and says so when no country is on the map', () => {
    show('<pt-map data="sales" region="country" value="revenue" focus="world"></pt-map>', { sales });
    expect(lastChart().option.series[0].boundingCoords).toBeUndefined();
    const nowhere = source({ country: 'String', revenue: 'Int32' }, [['Atlantis', 1], ['Mu', 2]]);
    const el = show('<pt-map data="nowhere" region="country" value="revenue"></pt-map>', { nowhere });
    expect(text(el)).toContain('No country of the data is on the map: Atlantis, Mu.');
  });

  it('decodes each country where it is', () => {
    show('<pt-map data="sales" region="country" value="revenue"></pt-map>', { sales });
    const spain = maps.get('pt-world').features.find((f: { properties: { name: string } }) => f.properties.name === 'ES');
    const points: number[][] = [];
    const collect = (c: unknown): void => {
      if (Array.isArray(c) && typeof c[0] === 'number') points.push(c as number[]);
      else if (Array.isArray(c)) c.forEach(collect);
    };
    collect(spain.geometry.coordinates);
    expect(points.length).toBeGreaterThan(10);
    for (const [lon, lat] of points) {
      expect(lon).toBeGreaterThan(-19);
      expect(lon).toBeLessThan(5);
      expect(lat).toBeGreaterThan(27);
      expect(lat).toBeLessThan(44.5);
    }
  });
});
