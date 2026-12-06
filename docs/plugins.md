# Plugins and components

Components draw what a dashboard shows: charts, tables, figures. They come from plugins (folders the platform loads at start, enabled per team) and from a team's own components (written by the assistant and approved by a team lead). Both follow the same contract, version 1.

## A plugin

A folder in the plugins folder (`PLUGINS_DIR`, `plugins` by default) named as the plugin:

- `plugin.json`: the manifest. `name` (the folder's), `version`, `title`, `description`, `entry` (the code file), `platform` (the contract version it was written for; 1 when left out) and `components` (each described below). A plugin written for a newer contract than the server knows is not loaded, and the log says why.
- the entry file: plain JavaScript run inside the dashboard's isolated frame.
- `sample-data.json` (for the kit): data sources by name, `{ "columns": [{ "name", "type" }], "rows": [[…]] }`, to draw the examples with.

The built-in `core` plugin is enabled for every team; team leads enable the others in their team's settings. Tags starting with `pt-x-` are for teams' own components: plugins cannot use them.

## The kit

From the platform's folder, built (`pnpm build`):

- `npm run cli -- plugin new <name> [--dir <folder>]`: a new plugin with one working component, sample data and a README, to start from.
- `npm run cli -- plugin check <folder> [--pictures <folder>] [--browser <path>]`: reads it as the server will (manifest, contract version, code that compiles, tags no other plugin has) and draws every component's example with the sample data, light and dark, in a headless Chromium; it lists what is wrong and exits with an error when something is. `--pictures` keeps the drawings.
- `npm run cli -- plugin preview <folder> [--port <n>]`: a page (http://127.0.0.1:4180 by default) that draws each example in the real frame, wide and narrow, light or dark, and draws it again on every save.
- `npm run cli -- plugin guide`: the contract, as below.

None of them needs the platform's database. `check` and `preview` need a browser: Playwright's Chromium (`npx playwright install chromium`) or `--browser`.

## A team's own components

When no component fits, the assistant (or Claude over MCP) writes one for the team with `propose_component`: the same manifest and code, under a `pt-x-` tag, with sample data. The server checks it as a plugin's, compiles its code (without running it), draws it with its sample data and shows the assistant the picture, so it can fix what is wrong. Each proposal is a new version.

Drafts use the newest version at once. A team lead reviews each version in the team's settings (**Components**): drawn with its sample data, its settings, its code, approve or reject with a note. A published dashboard draws the approved version, and a dashboard using a component cannot be published while it, or a newer version of it, waits for review. Share links and deliveries draw the approved versions too. A component no dashboard uses can be deleted. Proposals and reviews are in the activity log.

The code runs only inside the frame, like a plugin's, and the frame keeps the first definition of a tag, so a team's code cannot replace a plugin's component.

## Writing a component

A component is a manifest (what it is, its attributes, an example) and code that draws it. It runs inside the dashboard's isolated frame: it gets its attributes and its data, and nothing else. No network (fetch, images by address and scripts are blocked), no cookies, no access to the page around the frame.

### The manifest

- tag: pt-… in lowercase letters, digits and hyphens. A team's own component starts with pt-x- (pt-x-cohort-grid); plugins never use pt-x-.
- title, description: what it shows and when to use it, for whoever writes pages (the assistant reads them to choose).
- attributes: by name (lowercase, hyphens), each { type, description, required?, values?, of?, min?, max?, default? }. Types: string, number, boolean, enum, data, column, columns, format, condition, drill.
  - data: the name of one of the page's data sources. Most components have a required "data".
  - column / columns / condition: a column (columns: a comma-separated list; condition: like "leads == 0") of the data source that the attribute named in "of" holds.
  - enum: one of "values". format: a number format (num, int, pct, money, money:EUR…). drill: a detail list of the page.
  - class, style and data-if are every component's: do not declare them.
- example: one element using the component, as a page would write it: <pt-x-cohort-grid data="cohorts" row="month" value="retention"></pt-x-cohort-grid>.

### The code

Plain JavaScript (no modules, no imports, no build step), calling once:

```js
platform.defineComponent('pt-x-cohort-grid', {
  render(ctx) {
    const table = ctx.data();            // { columns: [{ name, type }], rows: [ { column: value } ], truncated }
    if (!table.rows.length) { ctx.el.textContent = ctx.t('data.empty'); return; }
    // … build DOM inside ctx.el …
    return () => { /* optional cleanup: timers, chart instances */ };
  },
});
```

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
