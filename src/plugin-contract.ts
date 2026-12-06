import { ATTRIBUTE_TYPES, PLATFORM_CONTRACT } from './plugins.js';

/**
 * How to write a component, for whoever writes one: the assistant proposing a
 * team's own component (get_component_guide), and a developer with the
 * plugin kit (the README of `plugin new`). The same contract for both.
 */
export function componentGuide(): string {
  return `# Writing a component (platform contract ${PLATFORM_CONTRACT})

A component is a manifest (what it is, its attributes, an example) and code that draws it. It runs inside the dashboard's isolated frame: it gets its attributes and its data, and nothing else. No network (fetch, images by address and scripts are blocked), no cookies, no access to the page around the frame.

## The manifest

- tag: pt-… in lowercase letters, digits and hyphens. A team's own component starts with pt-x- (pt-x-cohort-grid); plugins never use pt-x-.
- title, description: what it shows and when to use it, for whoever writes pages (the assistant reads them to choose).
- attributes: by name (lowercase, hyphens), each { type, description, required?, values?, of?, min?, max?, default? }. Types: ${ATTRIBUTE_TYPES.join(', ')}.
  - data: the name of one of the page's data sources. Most components have a required "data".
  - column / columns / condition: a column (columns: a comma-separated list; condition: like "leads == 0") of the data source that the attribute named in "of" holds.
  - enum: one of "values". format: a number format (num, int, pct, money, money:EUR…). drill: a detail list of the page.
  - class, style and data-if are every component's: do not declare them.
- example: one element using the component, as a page would write it: <pt-x-cohort-grid data="cohorts" row="month" value="retention"></pt-x-cohort-grid>.

## The code

Plain JavaScript (no modules, no imports, no build step), calling once:

\`\`\`js
platform.defineComponent('pt-x-cohort-grid', {
  render(ctx) {
    const table = ctx.data();            // { columns: [{ name, type }], rows: [ { column: value } ], truncated }
    if (!table.rows.length) { ctx.el.textContent = ctx.t('data.empty'); return; }
    // … build DOM inside ctx.el …
    return () => { /* optional cleanup: timers, chart instances */ };
  },
});
\`\`\`

What render(ctx) gets:
- ctx.el: the element to draw in (empty). Build with document.createElement and textContent; never innerHTML with values from the data.
- ctx.attr(name), ctx.number(name, fallback), ctx.bool(name, fallback), ctx.list(name): the attributes as written (bindings already filled in).
- ctx.data(attribute = 'data'): the data source an attribute names. When the page gives the component where="condition" (is_total == 0), ctx.data() has only the rows that match: the frame filters them, so the component needs no attribute of its own for it. ctx.kind(column): 'number', 'date', 'datetime' or 'text'.
- ctx.toNumber(value), ctx.aggregate(values, 'sum' | 'avg' | 'min' | 'max' | 'count' | 'first' | 'last'), ctx.test(condition, row).
- ctx.format(value, format, rows?): a value as the page shows it, in its language and currency. ctx.isFormat(format) to refuse a wrong one.
- ctx.theme: { mode, color: { ink, muted, line, surface, sunken, accent, accentSoft, good, bad, warn, bg }, series: [colors in order], single, font }. Draw in these colors, never fixed ones: the page may be dark, or in another design system.
- ctx.libs.echarts: the chart library (ECharts 6), for charts. Use renderer 'svg', ctx.theme's colors, and dispose it in the cleanup. ctx.onResize(callback) redraws when the frame's width changes.
- ctx.showError(message): replaces the drawing with an error box. Throwing does the same.
- ctx.t(key, vars, fallback): text in the page's language ('data.empty' is "No data for this selection.").
- ctx.mark(element, { label, column, row }): makes a part selectable (a cell, a bar); ctx.hover(point) does it for charts without an element per point.
- ctx.drill(name, inputs, title): opens a detail list the page declared. ctx.download(source): downloads a data source as CSV.

Good components:
- say "no data" when the rows are empty, and a clear error (ctx.showError) when an attribute names a column the data does not have;
- read numbers with ctx.toNumber and show them with ctx.format;
- stay readable at any width (the block may be a quarter of the page, or a phone): wrap, scroll a wide table inside the element, or shrink;
- use classes the frame's style sheet already has where they fit (kpi, kpi-label, kpi-value, num, muted, small, chip, good, bad, warn), and inline styles with the theme's colors otherwise.
`;
}
