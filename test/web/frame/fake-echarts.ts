/*
 * A stand-in for ECharts: it keeps the option a chart component sets, so a
 * test reads what would be drawn (series, axes, formatters) without a canvas.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an ECharts option is a deep, loosely typed object
export type Option = any;

export class FakeChart {
  option: Option = null;
  handlers = new Map<string, (e: unknown) => void>();
  disposed = false;
  cleared = 0;
  constructor(readonly dom: HTMLElement) {}
  setOption(option: Option) {
    this.option = option;
  }
  getDom() {
    return this.dom;
  }
  on(name: string, handler: (e: unknown) => void) {
    this.handlers.set(name, handler);
  }
  off(name: string) {
    this.handlers.delete(name);
  }
  resize() {}
  clear() {
    this.cleared++;
    this.option = null;
  }
  dispose() {
    this.disposed = true;
  }
  /** Fires one of the chart's events, as ECharts would. */
  fire(name: string, event: unknown = {}) {
    this.handlers.get(name)?.(event);
  }
}

export const charts: FakeChart[] = [];

/** Maps registered with registerMap, by name. */
export const maps = new Map<string, Option>();

export const fakeEcharts = {
  registerMap(name: string, geo: Option) {
    maps.set(name, geo);
  },
  init(dom: HTMLElement) {
    const chart = new FakeChart(dom);
    charts.push(chart);
    return chart;
  },
};

/** The chart drawn last. */
export const lastChart = () => charts.at(-1)!;
