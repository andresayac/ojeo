# Writing a plugin

A plugin adds components (`<pt-...>` tags) that dashboards can use, and can also add design themes, connectors to databases and download formats: see [docs/plugins.md](../docs/plugins.md) for those three, and the `themes`, `sqlite` and `excel` plugins here as examples. A plugin of components is a folder in `PLUGINS_DIR` (default `./plugins`) with two files:

```
plugins/my-plugin/
  plugin.json   what the components are, for the server and the AI
  index.js      how they draw, run inside the dashboard frame
```

The folder name must match `name` in the manifest. The built-in `core` plugin uses this same format; `funnel` is a small example, and `maps` one that brings its own data (country shapes) and draws with the chart library the frame provides (`ctx.libs.echarts`).

After adding a plugin, restart the server, then enable it for a team:

```bash
npm run cli -- plugin list
npm run cli -- plugin enable --team acme/sales --plugin my-plugin
```

## A plugin is code you trust

Read a plugin's `index.js` before installing it, as you would any program you run for your users. The frame a dashboard is drawn in is sandboxed from the platform: it has no cookies, no session and no access to the platform's API, and its content policy stops it from fetching or loading anything from other addresses. But a plugin's script runs inside that frame, in the same page as the dashboard and as every other plugin enabled for the team. So it can:

- read every data source of every dashboard it is loaded in, whatever component it draws (the frame holds all the page's data, with the permissions of the person viewing it);
- change what other components draw, and send the parent page the same messages the frame sends (open a detail list, download a data source).

The frame only runs the platform's scripts and the script files of the plugins enabled for the team. Install and enable only plugins whose code you have read or whose author you trust.

A plugin's server code (its `server` module: connectors and download formats) is not sandboxed at all: it runs in the server, with the server's own rights, its files, its network and its secrets. The server loads it only for the plugins `SERVER_PLUGINS` names (unset: `excel` and `sqlite`, which ship with the platform). Name a plugin there only after reading its server code.

## plugin.json

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "title": "My plugin",
  "description": "What it adds.",
  "entry": "index.js",
  "components": [
    {
      "tag": "pt-gauge",
      "title": "Gauge",
      "description": "What it shows and when to use it. The AI reads this.",
      "attributes": {
        "data": { "type": "data", "required": true, "description": "Data source." },
        "value": { "type": "column", "of": "data", "required": true, "description": "Column with the value." },
        "max": { "type": "number", "min": 1, "description": "Top of the scale." },
        "format": { "type": "format", "description": "How to show the value." }
      },
      "example": "<pt-gauge data=\"totals\" value=\"rate\" max=\"100\" format=\"pct\"></pt-gauge>"
    }
  ]
}
```

Attribute types, and what the platform checks before a dashboard is saved:

| Type | Checked |
|---|---|
| `data` | A data source declared by the dashboard |
| `column`, `columns` (with `of`) | Each column exists in the data source named by the attribute in `of` |
| `format` | A known format; a currency column (`money:currency`) exists in the component's `data` |
| `condition` (with `of`) | A condition such as `leads == 0` or `status != 'won'` over columns of that data source |
| `drill` | A detail list declared in the dashboard's `drill` |
| `number` (with `min`, `max`), `boolean`, `enum` (with `values`) | The value has that type and range |
| `string` | Only its length (500 characters at most) and the bindings inside it |

A `string` attribute that holds structure of its own, such as `formats="spend:money"`, `choices="spend:Spend:money"` or `ratios="cpc=spend/clicks"`, is not checked: the component must check it (columns with `ctx.data().columns`, formats with `ctx.isFormat`) and throw an `Error` that says what is wrong, which the frame shows in the component's place. `class`, `style` and `data-if` are reserved for the page.

## index.js

```js
(function () {
  window.platform.defineComponent('pt-gauge', {
    render(ctx) {
      const table = ctx.data();                       // { columns, rows: [{ column: value }], truncated }
      const value = ctx.toNumber(table.rows[0]?.[ctx.attr('value')]);
      const max = ctx.number('max', 100);
      const el = document.createElement('div');
      el.textContent = ctx.format(value, ctx.attr('format')) + ' / ' + max;
      el.style.color = ctx.theme.color.ink;
      ctx.el.appendChild(el);
      return () => {};                                // optional cleanup
    },
  });
})();
```

`window.platform.defineComponent(tag, { render })` registers a component. The tag starts with `pt-` and has lower-case letters, digits and dashes. A wrong tag, a missing `render`, or a tag already defined (by `core` or another plugin) is refused with a warning in the browser console; the first definition stays.

`render(ctx)` draws the component inside `ctx.el` and may return a cleanup function, called before the component is drawn again (a new drawing, a theme change for printing). If `render` throws, the frame shows "This component failed to draw" with the error's message in the component's place. The frame gives every component element the class `pt-component`, which makes it a block.

What `ctx` gives a component:

| Member | Purpose |
|---|---|
| `el` | The component element; draw inside it |
| `attr(name)` | An attribute's value (with its bindings filled in), or `undefined` |
| `number(name, fallback)`, `bool(name, fallback)` | An attribute as a number or a boolean (present and empty is true) |
| `list(name)` | A comma-separated attribute as a list of trimmed items |
| `data(attribute = 'data')` | The data source named by an attribute: `{ columns: [{ name, type }], rows, truncated }`. Each row is an object by column name. Data sources stop at 5,000 rows with `truncated: true`; say so when you show or combine their rows |
| `kind(column, attribute = 'data')` | What a column holds: `'number'`, `'date'`, `'datetime'` or `'text'`, from its type in ClickHouse's words (`Nullable(Int32)`, `DateTime64(3)`) or DuckDB's (`BIGINT`, `DECIMAL(18,3)`, `TIMESTAMP`) for imported files, or from its values when the type says nothing. True/false columns are `'text'` |
| `toNumber(value)` | A value as a number, or `null`: numbers, numeric text, and `true`/`false` as 1/0 |
| `aggregate(values, fn)` | Combines values with `sum`, `avg`, `min`, `max`, `count`, `first` or `last` (unknown names give the first value), as bindings do |
| `test(condition, row)` | Whether a row matches a condition such as `leads == 0` |
| `format(value, format, rows)` | Formats a value in the dashboard's language. `money` and `money0` may name their currency (`money:EUR`) or read it from a column (`money:currency`) of `rows`: the value's row, or every row a figure combines. Rows in several currencies give "Mixed currencies" instead of a figure |
| `isFormat(format)` | Whether a format is one the platform knows, to refuse a wrong one in a string attribute |
| `currencies(format, rows)` | The currency codes a money format uses over some rows: one, several (do not add them up) or none for other formats |
| `resolveFormat(format, rows)` | The format with its currency fixed for these rows (`money:COP`), or `null` when they mix currencies |
| `theme` | `mode` (light or dark), `color` (ink, muted, line, surface, sunken, accent, accentSoft, good, bad, warn, bg), `series` (categorical palette, in order), `single` (color of a chart with one series: the page's accent) and `font` |
| `locale` | The dashboard's language and region, such as `es-CO` |
| `t(key, vars, fallback)` | Interface text in the dashboard's language. Keys the platform knows (`data.empty`, `data.truncated`, `table.download`…) come in English and Spanish; for its own text a plugin passes the fallback in the right language (see `funnel`). `{name}` in the text takes `vars.name` |
| `libs.echarts` | Apache ECharts, shared by all plugins |
| `onResize(callback)` | Called when the component's size changes after it is drawn (not for the first size), at most once per frame |
| `showError(message)` | Replaces the component with an error message |
| `drill(name, inputs, title)` | Opens a detail list declared in the dashboard's `drill`, with values for its inputs |
| `download(source)` | Asks the platform to download a data source of the page as CSV |
| `mark(part, point)` | Says which data a part of the component shows (`{ label, column, row }`: a cell, a bar), so a person can select it |
| `hover(point)` | For drawings without an element per data point (charts): the point under the pointer, or `null` |

Draw with DOM methods and `textContent`; never insert data as HTML. Use the theme colors so the component works in light and dark mode, and use `theme.series` in order for categorical colors. A warning in the `warn` color always goes with a sign (the frame's `pt-truncated` class adds one), never color alone.
