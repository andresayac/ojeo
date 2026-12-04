# Writing a plugin

A plugin adds components (`<pt-...>` tags) that dashboards can use. It is a folder in `PLUGINS_DIR` (default `./plugins`) with two files:

```
plugins/my-plugin/
  plugin.json   what the components are, for the server and the AI
  index.js      how they draw, run inside the dashboard frame
```

The folder name must match `name` in the manifest. The built-in `core` plugin uses this same format; `funnel` is a small example.

After adding a plugin, restart the server, then enable it for a team:

```bash
npm run cli -- plugin list
npm run cli -- plugin enable --team acme/sales --plugin my-plugin
```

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

Attribute types: `string`, `number` (with `min`, `max`), `boolean`, `enum` (with `values`), `format`, `data` (a data source of the dashboard), `column` and `columns` (columns of the data source named in `of`). The platform checks every attribute before a dashboard is saved, including that columns exist, so a component can trust what it receives. `class`, `style` and `data-if` are reserved for the page.

## index.js

```js
(function () {
  window.platform.defineComponent('pt-gauge', {
    render(ctx) {
      const table = ctx.data();                 // { columns, rows: [{ column: value }], truncated }
      const value = table.rows[0]?.[ctx.attr('value')];
      const max = ctx.number('max', 100);
      const el = document.createElement('div');
      el.textContent = ctx.format(value, ctx.attr('format')) + ' of ' + max;
      el.style.color = ctx.theme.color.ink;
      ctx.el.appendChild(el);
      return () => {};                          // optional cleanup
    },
  });
})();
```

What `ctx` gives a component:

| Member | Purpose |
|---|---|
| `el` | The component element; draw inside it |
| `attr(name)`, `number(name, fallback)`, `bool(name, fallback)`, `list(name)` | Attributes |
| `data(attribute = 'data')` | The data source named by an attribute: `{ columns, rows, truncated }` |
| `format(value, format)` | Formats a value with the dashboard locale |
| `theme` | `mode` (light or dark), `color` (ink, muted, line, surface, accent, good, bad, warn…), `series` (categorical palette, in order), `single` (color of a chart with one series: the page's accent when it chose one) and `font` |
| `libs.echarts` | Apache ECharts, shared by all plugins |
| `onResize(callback)` | Called when the component changes size |
| `showError(message)` | Replaces the component with an error message |

The script runs in a sandboxed frame: no network, no cookies, no access to the platform. It receives only its attributes and its data. Draw with DOM methods and `textContent`; never insert data as HTML. Use the theme colors so the component works in light and dark mode, and use `theme.series` in order for categorical colors.
