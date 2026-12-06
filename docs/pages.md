# Pages made outside the platform

A report you already have as a web page — written with an AI chat, exported
from another tool, built by hand — can be published as it is. It keeps its own
HTML, styles and scripts, and becomes a dashboard like any other: it has
versions, a draft and a published version, an audience, share links, embeds
in other sites and scheduled deliveries. It can also read the team's data,
with the filters people choose above it.

## Uploading one

In the library, **Upload a page** takes one of:

- **one HTML file** (`report.html`), with everything inline;
- **a folder**, with `index.html` at its top and the other files beside it;
- **a zip** of such a folder.

The page opens with `index.html`, or with the only HTML file at the top. Its
other files are loaded by **relative paths** (`css/app.css`, `./logo.png`),
never absolute ones (`/assets/…`): a page built with Vite needs `base: './'`.

What a page may carry: HTML, CSS, JavaScript, JSON, CSV, text, SVG, PNG,
JPEG, GIF, WebP, AVIF, icons and fonts. Up to 200 files, 5 MB each, 10 MB
together. Files of the system (`.DS_Store`, `__MACOSX`, dot files) are left
out, and so is any other kind of file; the upload says which.

The page's **Edit** opens its panel: what it is made of, whether it is allowed,
and **Upload it again**, which saves the new files as a new draft. Uploading
the very same files again changes nothing.

An assistant connected over MCP (Claude, for example) publishes a page it
wrote with `save_page`, and reads a page's files with `get_page_files` before
changing it. The web app's own assistant builds dashboards with blocks: it
does not write pages.

## Its sandbox

The page runs in a frame of its own, in an **opaque origin**: it never reaches
the platform's session, its cookies, its storage or its API, and cannot read
or move the page around it. Its files are served at an address that names
them and expires after a day (the platform renews it each time the dashboard
is read), with a policy that sandboxes them even when opened at that address.

Until a **team lead allows it**, a page runs **closed** — it loads only its
own files, reaches no other site and opens no link — and it **is not
published**: only the editors of its draft see it. A page shows people their
data, read as them, so a lead looks at its code before anyone else does. Leads
find the pages waiting for them in the team's settings, under **Pages** (even
a draft only its owner sees), with the sites each asks to reach and its files
to open; they allow one there or from the page's own panel. From then on it
may load from and send to the sites it names, open links in new windows, and
be published. Allowing it is in the team's activity log. New files are closed,
and unpublishable, again until a lead allows them; the same files uploaded
again stay allowed.

Storage that the sandbox does not give (`localStorage`, `sessionStorage`) is
replaced by storage that lasts while the page is open, so a page that keeps a
choice there still works.

PDFs of scheduled deliveries and the pictures the assistant looks at are
drawn on the server **with the page's own files only**, even once allowed: the
server reaches no other site. A library loaded from a CDN is then missing; put
it among the page's files and it is there in both places.

## The team's data

A page declares its data the way a dashboard does: **data sources** (a saved
dataset and its parameters), **filters** above the page, **detail lists**. The
platform runs the data sources as whoever looks at the page (their access,
their area's database user), with the filters they choose, and hands the
result to the page. The page never holds a credential or a query.

The declaration goes in `platform.json` beside `index.html`:

```json
{
  "title": "Campaign report",
  "description": "Leads and sales by campaign.",
  "filters": [{ "name": "period", "type": "date_range", "label": "Period", "default": "last_30_days" }],
  "data": {
    "sales": { "dataset": "sales_by_campaign", "params": { "from": "{{filters.period.from}}", "to": "{{filters.period.to}}" } }
  },
  "sites": ["https://cdn.jsdelivr.net"]
}
```

or, for a page that is one HTML file, inside it:

```html
<script type="application/json" id="platform">
  { "data": { "sales": { "dataset": "sales_by_campaign" } } }
</script>
```

`title` and `description` name the dashboard (else the page's `<title>`).
`filters`, `data` and `drill` are written as in a dashboard (see the
dashboard guide: `get_dashboard_guide`). `sites` lists the sites the page
asks to reach, each as its address without a path; a lead allows them.

Uploading new files over a page keeps what the dashboard had (its title,
filters and data) unless the new manifest says otherwise.

## Reading it in the page

Every HTML file of the page gets the platform's script first, which gives it
`window.platform`:

```js
platform.onData(function (s) {
  // Called once the data is there, and again whenever it changes (a filter, a refresh).
  s.data.sales.rows;      // [{ campaign: 'Spring', sales: 42 }, …]
  s.data.sales.columns;   // [{ name: 'campaign', type: 'String' }, …]
  s.data.sales.truncated; // true when the source returned more rows than it keeps
  s.data.sales.error;     // set (and rows empty) when that source failed
  s.filters.period;       // { from, to, preset, previous_from, previous_to }
  s.locale;               // 'es-ES': format numbers and dates with it
  s.currency;             // 'EUR'
  s.theme;                // 'light' or 'dark' (also set as data-theme on <html>)
  s.loading;              // true while new data is on its way
});

platform.ready.then(function (s) { /* the first state */ });
platform.state;                                // the last state, or null
platform.drill('orders', { campaign: 'Spring' }, 'Orders of Spring'); // opens a detail list the page declares
platform.drill('orders', { brands: ['North', 'South'] }); // an array fills a list parameter (Array(String)) of its dataset
platform.download('sales');                      // downloads a source as CSV
```

`onData` returns a function that stops the calls. The frame grows with the
page; a page as tall as its own frame plus something (`height: 100vh` and a
margin) stops growing after a few steps instead of growing forever.

## A page that had its data inside

A report generated on a server often carries its data in the HTML (a JSON
block the page reads once) and changes period by loading itself again with
other dates. To publish it here:

- Turn each query behind it into a dataset, with the dates as parameters
  (`{from:Date}`, `{to:Date}`), and declare them as data sources bound to a
  date filter. The filter above the page replaces the page's own date form:
  hide that form.
- Draw from `platform.onData` instead of the JSON block. The state arrives
  again whenever the period changes, and the first one may say it is still
  loading. So keep the page's markup as soon as its script starts
  (`document.body.innerHTML`), before anything is drawn or dimmed; put it
  back before each drawing, and remove the listeners the page added on
  `document` and `window`. A page that keeps choices of its own (a brand
  selected) can read them before drawing again and keep them.
- Code that shaped the rows on the server moves into the page, unchanged but
  for where it reads the rows from (`s.data.name.rows`).
- A detail the page asked another address for becomes a detail list
  (`drill`): `platform.drill(name, inputs, title)` opens it in the platform's
  panel, which downloads it too. A choice of several values (some brands)
  goes as an array, to a list parameter of its dataset.
- Its own downloads (a CSV made in the page) keep working: the page may
  download files.

