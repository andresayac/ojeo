# Dashboard platform (provisional name)

An open source platform to create reports and dashboards from your own data by asking an AI assistant. You adjust them by talking or by touching, see where every number comes from, and publish them for your team. What it is for, what is built and what comes next: [docs/requirements.md](docs/requirements.md).

## What it does today

Creating a report with the assistant, adjusting it, trusting its numbers and getting it to people (by link, PDF, image or CSV) is built and works, on a ClickHouse database or on files the team imports (CSV, Excel, JSON); sample data gives a working dashboard without either. What is left in the core is the product's name. The requirements list every item with its status (section 5), where the project stands (section 6) and what to build next (section 7).

**Create a report with the assistant**

- **First run.** After the first sign-in, the installation admin names the organization and its first team on a welcome page, and becomes their admin and lead. **Getting started** on the home page then connects the team's data (a database, a file, or the sample data), adds the assistant's key and opens the creation wizard, each in place; it goes away once the team has its first dashboard.
- **Creation wizard.** **New dashboard** opens four steps. *How to start*: describe it, attach a report the person already receives (Excel, CSV, PDF or image) for the assistant to rebuild with the team's data, start from a dashboard of the team or a common layout, or explore the data and pick one of the dashboards the assistant suggests. *Data*: the person chooses the connection (with one, the step starts by itself), or imports a file there, and the assistant, read-only, answers with a plan in plain words: where each figure comes from (certified dataset, saved dataset or a new query, whose SQL is shown only on request), what it counts and leaves out, the filters, the blocks, what it did not find in the data, what it assumed and any question; the person corrects it in words and gets a new plan. *Look*: format, design system, accent color and density, with a preview. *Draft*: the assistant builds the approved plan and the draft opens with its conversation next to it, to go on changing it by talking or touching. Viewers plan with saved datasets only. Attached files are stored once with the conversation and the messages keep a reference.
- MCP tools for dashboards: guide, components, validate, save drafts, edit one block. Only a person can publish, and publishing publishes the draft that person reviewed: if a newer draft was saved meanwhile, nothing is published and the newer draft opens to review.
- Datasets have versions: saving one with a new query, parameters or connection adds a version (the same query adds none). Drafts read the latest version at once; a published dashboard and its share links keep the versions it was published with until a person publishes it again, and `save_dataset` names the published dashboards still on an earlier version. `save_dataset` is marked as able to change what others see; SQL sent over MCP is at most 100,000 characters and query results come back cut to whole rows within 50,000 characters.
- Dashboards are live pages: HTML blocks with data bindings, loops and rules, written by the AI and checked by the platform before saving (see `get_dashboard_guide`).
- **Look of a dashboard.** A dashboard is a *panel* (figures and charts in a grid) or a *visual analysis* (a narrated document read in one column, its sentences built from bindings and rules so they stay true when filters change), with one of six accent colors (each readable at 4.5:1 in both themes; charts with one series take it) and a comfortable or compact density. Editors change it from **Edit › Look**; it never changes the content.
- **Design systems.** An organization admin defines the organization's own looks in **Administration** (the organization's page), with a preview in both themes: the accent (refused when it does not read at 4.5:1 as text; the dark theme gets a lighter shade of it), the chart colors in order (3 to 8), the font of the text and of titles and figures (Geist, the device's own, a serif or a monospace; nothing is downloaded), the corners (4, 6, 8 or 12 px), cards and figures with a line, a shadow or flat, and table rows with lines or stripes. A team lead picks the team's in the team's settings, and its dashboards are drawn with it; in **Edit › Look**, and in the wizard's look step, a dashboard can take another one or the platform's own, and its own accent over the system's. The page is never rebuilt: the frame turns the tokens into the page's style, so shared links, the PDF of a delivery and the assistant's pages follow it too. Deleting a system takes its dashboards back to the team's or the platform's look. Creating, changing, deleting and choosing them is in the activity log.

**Adjust it by talking or by touching**

- An **Assistant** panel next to every dashboard, and a page to talk freely with it. People ask for a change or a figure; the assistant reads the team's data and the dashboard, and saves its changes as a draft.
- The answer streams in as it is written, with short progress notes and each step it takes. The person can stop it at any time.
- Every draft it saves is marked in the conversation with the blocks it added, changed or removed; the dashboard shows those blocks highlighted, and **Undo** puts back the previous version as a new draft. Nothing is published without a person.
- **It looks at the dashboard.** With a browser on the server, the assistant sees the dashboard as people see it (`view_dashboard`): the server draws it in the same frame as the web app, with its data read as the person asking and each filter at its default value, and pictures the page (up to four screens, top to bottom) or one block, on a desktop or a phone, light or dark. With the pictures come what the drawing found wrong: components that failed, content wider than its block, blocks without data. It looks after visual changes and when asked how something looks, and fixes what it finds; in the creation wizard it checks the draft it built, against the attached report if there is one. The pictures are kept with the conversation and shown in its steps, to open full size. Claude over MCP gets the same tool.
- **Select and ask.** With **Select**, any part of a dashboard can be clicked: a block, a figure, a table cell, a bar or a day of a line chart. A card shows what it is and where it comes from: the row of data behind it, the data source and dataset, how fresh the data is and, on request, the query. Wider parts are one click away (block › table › data point).
- From the card, the person asks about the selection or asks for a change to it. The assistant receives the exact piece of the page that was selected (read by the platform from the stored page, never from the browser) and can change only that piece with the `replace_in_dashboard` tool, instead of rewriting the block or the dashboard.
- **Edit by touching, without AI.** With **Edit**, a person types over any fixed title or text, and moves blocks (drag ⠿ or the arrows), changes their width, duplicates or removes them from a bar over each block. Every change is a new draft; texts that come from data are left to the assistant.
- **Component settings by hand.** In **Edit › Block**, each component of the picked block has its settings, made from its plugin's manifest: the data source, its columns (as they loaded), formats, detail lists, choices, numbers and switches, each with the control its type asks for, in the interface's language; what it does not use yet waits under **More settings**. **Apply** saves only what changed as a new draft, checked against the manifest like any other change, so it undoes and redoes like the rest. A plugin's own attributes get controls too.
- **Undo and redo** (buttons, Ctrl+Z, Ctrl+Y) any change made during the visit, by hand or by the assistant. Each one saves the earlier version as a new draft, so the history keeps everything. A change made on a draft that someone saved again in the meantime is refused instead of overwriting it.

**What a page can contain**

- Components come from plugins. The built-in `core` plugin has key figures, figures with their trend (`pt-sparkline`), progress toward a goal or under a budget (`pt-progress`), bar charts (grouped, stacked or as shares of 100 %), line and combined bar-and-line charts (`pt-combo-chart`, with a second axis for a rate), tables (with bars and status lights in cells), pivot tables (`pt-pivot`, with totals, subtotals and heat shading), treemaps (`pt-treemap`), flows between stages (`pt-sankey`), scatter charts (`pt-scatter`), histograms (`pt-histogram`), heat maps (`pt-heatmap`), calendars (`pt-calendar`), timelines per person (`pt-timeline`) and profile cards (`pt-profile`). Two plugins are left for teams to enable: `funnel`, an example of how to write one, and `maps`, a world map shaded by country (`pt-map`), whose shapes (Natural Earth, public domain) weigh about 100 KB. Pages also have accordions and dividers.
- **The team's own components.** When no component can show what a page needs, the assistant writes one for the team (`propose_component`, a `pt-x-` tag): the same manifest and code as a plugin's, checked as one, its code compiled but not run, and drawn at once with sample data so the assistant sees it and fixes it. Drafts use it at once. A team lead reviews each version in the team's settings (**Components**: drawn, its settings, its code) and approves or rejects it; a dashboard using it is published, shared and delivered with the approved version only, and cannot be published while a version of it waits. Its code runs only inside the isolated frame, after the plugins, which keep their tags.
- **Plugin kit.** `npm run cli -- plugin new <name>` makes a plugin to start from; `plugin check <folder>` reads it as the server will and draws every example, light and dark, in a headless browser; `plugin preview <folder>` shows the components in the real frame and draws them again on every save. Manifests name the version of the contract they were written for. See [docs/plugins.md](docs/plugins.md).
- More components: `pt-tree` (nested levels that expand and collapse, with % of total and % of parent), and in `pt-table` details under a cell, chips, row highlights and a dense layout for many columns.
- List filters: choices come from a dataset column, with counts, and reach datasets as array parameters. A list's choices may follow other filters (the cities of the chosen countries): choosing another country clears the cities chosen, and a city that is no longer a choice is left out of the queries. Lists may also read each other, as facets (brands, sources and types, each counted within what the others have chosen): choosing in one keeps what is chosen in the others, and a combination without rows shows no data. Search filters pass what is typed to a text parameter.
- Conditions in component attributes (for example, highlight rows where `no_leads_with_spend == 1`).
- Tabs: a dashboard can have several tabs; only the active tab is drawn and only its data is loaded.
- Detail lists: clicking a figure opens the rows behind it (up to 1,000, most recent first) in a dialog, with a CSV download. Pages declare them in `drill`; components and HTML elements open them.
- Comparison with an earlier period: `{{filters.period.previous_from}}` / `previous_to` for datasets, and each date filter says which period (`compare`): the same days starting on the same weekday whole weeks earlier (default), the days just before, the same days a month earlier (a whole month against the whole month before) or a year earlier; and ▲/▼ changes colored by whether higher is better in key figures and tables.
- A data source holds up to 5,000 rows. Key figures, trees and totals summed over a source that was cut say so with a ⚠ note; tables show 200 more rows at a time up to 1,000, then point to the CSV download. Numbers and dates from imported files sort and read as numbers and dates.
- Components speak the dashboard's language (English and Spanish today) and offer a measure switch in line charts, and in tables total rows (sums and ratios over the rows shown) and row filters.
- Pages are drawn in a sandboxed frame with no access to the session or the network (only these scripts run: the chart library, the frame's script and the team's enabled plugins, each allowed by the hash of its text; the app page fetches them, the frame's stylesheet and its fonts once and hands them to every frame, since a sandboxed frame cannot use the browser's cache; an enabled plugin can read every data source of the pages it is loaded in, so plugins are code the installer trusts); they only get the data of their own datasets, run with the permissions of the viewer.

**Trust the numbers**

- **How to read it.** **How to read this dashboard**, under the title, opens the dashboard's description and, block by block, what each one measures and the rules the page follows, in words ("“Sales” in green when sales ≥ 30", "“Below plan” shows only when …"). A block's description also opens from the ⓘ on the block, in share links and embeds too; it is left out of PDFs. The assistant describes each block it writes; editors of the draft write or change a description by hand (here or in **Edit › Block**) and switch any rule off and on again: a rule switched off stays in the page, so it can come back, and each change is a new draft that can be undone.
- **Assumptions in view.** What the assistant assumed (which rows count, which source it used) is kept with the draft and shown to editors above it until each one is marked as checked.
- **Version history.** Editors open **History** next to a dashboard: every version with who saved it, how (by hand, with the assistant, with Claude over MCP) and which blocks it added, changed or removed (stored with each version when it is saved, so the history opens without reading the pages). Any version can be viewed with its data and brought back as the new draft.
- **Versions over MCP.** Saving a page identical to the latest draft adds no version. `list_dashboard_versions` lists who saved each version, how and what it changed, and `get_dashboard` reads an earlier version by number (editors only).
- **Certified datasets.** In **Administration › Datasets**, leads see every dataset with the dashboards that use it, who changed it, its parameters and its query, and certify the ones whose rules they checked. The assistant and Claude get certified datasets first (`certified: true`) and are told to prefer them over new SQL. Changing the query of a certified dataset removes the certification until a lead checks it again; a certification covers the latest version, so a published dashboard still on an earlier version does not show it. The selection card says when a figure comes from a certified dataset.
- **Money in any currency, and many on one page.** The `money` and `money0` formats show amounts with each currency's usual decimals, in the dashboard's currency: its own `currency`, else its team's (set by the team lead), else the installation's `CURRENCY`. A figure can fix its currency (`money:COP`) or read each row's from a column (`{{r.spend|money:r.currency}}`, `formats="spend:money:currency"`, `format="money:currency"`), so a page can show many countries at once. Amounts in different currencies are never added up: figures, totals and tree branches over them say "Mixed currencies", ratios built on them stay empty, and charts of them are not drawn; the assistant is told to show each currency apart or convert in the dataset with the team's rates. The fixed `eur`, `eur0` and `usd` formats stay for pages that use them.
- **Where each team works.** In **Administration**, a team lead sets the team's currency, time zone and number and date format, with an example of how they read. Date filters count "today" where the team works, and dashboards, downloads and the assistant use the team's format. Empty fields take the installation's, so one organization can hold teams in many countries.

**Share**

- **Who sees and edits it.** **Publish** a draft for yourself, for its area (the area's members and the team's leads see it; the area's editors edit it) or for the whole team. In **Share**, the owner or a team lead sees what each member can do and why, gives a person view or edit access beyond their role (a viewer given edit access edits drafts but does not publish), and can keep editing to the people listed. **Shared with me** on the home page lists what you were given access to. Access ends when the person leaves the team, and every change is in the activity log.
- **Other teams.** In **Share**, the owner or a team lead shares a dashboard published for the team or an area with another team of the organization, in one of two ways. *With its data*: that team's members find it under **Shared with me** and open the published version read-only, with its filters, downloads and detail lists, seeing what whoever shared it sees, in that dashboard only; its datasets, queries and servers stay out of their reach. *As a template*: that team starts a dashboard of its own from it in the creation wizard, where the assistant keeps its layout and connects it to that team's data; no data of the first team goes along. A share stops working while the dashboard is private, unpublished or archived, or while whoever shared it can no longer share it; anyone who may share it stops it, and both are in the activity log.
- **Send by email.** In **Share**, whoever edits a published dashboard (with the editor or lead role) schedules its delivery: every day, Monday to Friday, weekly or monthly, at an hour of the team's time zone, with a relative period such as the last 7 days. Each person gets an email of their own with the key figures and their change, worked out as the page shows them, a button that opens the dashboard with the same filters and, if chosen, the dashboard as a PDF and the data as CSV. The PDF is the page as it looks, printed on the server by a headless Chromium that draws it in the same frame as the web app and reaches nothing else: landscape A4, or Letter in the countries that use it, with the title, the period and when the data is from; with tabs, the first one. When it cannot be made, the email goes without it and the delivery says so. It goes to members who can see the published version and, where an organization admin approves their email domain (**Administration**, the organization's page; none by default), to addresses outside the team, such as a client's: their email has no button to open the dashboard, so the PDF is what shows it whole. A member who cannot see the dashboard never gets it, whatever their domain. Every email has a link to stop receiving it, which mail programs also offer as "Unsubscribe"; opening it only asks, and the audit log records who left. It reads the data as whoever scheduled it: it stops when that person leaves the team or can no longer edit the dashboard, and says why. **Send me a test** sends it to yourself. With several server processes, each delivery goes out once. Needs `SMTP_URL` and `MAIL_FROM`; the PDF needs Chromium on the server (`PDF_BROWSER`; the Docker image has it).
- **Alerts and reconciliation checks.** In the same place, **Set an alert**: a delivery that goes out only when a figure crosses a threshold ("sales today below 100"), or when two figures that should match differ by more than an amount or a share of the second (orders in the shop and in billing). A figure is one of the page's key figures, from any tab, worked out as the page works it out, or another one: a sum, average, minimum, maximum, count, first or last of a column of one of its data sources. While it is set, the condition is checked against the data as it is now, so you see whether it would hold. It is checked every hour (at the start of each hour in the team's time zone) or on any delivery schedule, reading fresh data as whoever set it, with the delivery's period. The email goes when the condition starts to hold, with the warning sign and the figures it read; if chosen, again at every check while it holds, and once when it stops. A check that cannot work out its figures keeps the alert's state and says so, and a check whose email the mail server refused is sent again at the next. The list says whether each alert holds now, since when, and when it last went out. Recipients, outside addresses, the link to stop it, the PDF and CSV and the test work as for any delivery.
- **Share by link.** **Share** on a published dashboard creates a link that opens it, read-only and with its filters, for someone without an account: it can last 7, 30 or 90 days or until revoked, and ask for a password (ten tries per visitor in 15 minutes, counted as they arrive, lock it for that visitor for a while; 200 from everyone together lock it for all). Once the password is entered, the link stays open in that browser for 12 hours, also after a restart or on another server process. Its queries run as the person who created it, so it stops working when that person leaves the team, when the dashboard is archived or unpublished, and while the organization turns links off in **Administration**. The page does not show which datasets are behind it, and outsiders never see server details in errors. Each link shows how often and when it was last opened; creating and revoking them is recorded in the activity log.
- **Embed in another site.** A share link may name the sites (an intranet, a CRM, a customer portal) whose pages may show it in a frame; the browser lets no other site do so. The panel gives the code to paste, which fits the frame to the dashboard's height; the address can hide the title or the filters and choose the theme and language. A signed link opens only with a token the site's server signs for each view with the link's secret (HS256): it can fix filters, so each customer sees their own figures, and the address alone shows nothing. Fixed filters are not offered, their choices are not given out, and a fixed value that is no longer among its choices refuses the view instead of showing every row. See [docs/embedding.md](docs/embedding.md).
- **Export.** **Download** gives the page as a PDF (the browser's print dialog, without the controls) or as a PNG image, as it looks with its filters, and each data source as CSV. Shared pages offer the same.
- **Template gallery.** In **Share › Team template**, the owner of a dashboard published for the team or an area, or a team lead, offers it as a template with what it is good for. **Templates** in the library, and the creation wizard, show the team's templates, those other teams share and the common layouts, each drawn as the shape of its page (its blocks, their widths and what each shows; never data). A card opens the wizard with it, and the assistant is told what the template is good for; any other dashboard of the team is still a start, folded under the gallery. Offering one and stopping are in the activity log.
- **Keep the list tidy.** From **More** on a dashboard: duplicate it (a private copy of your own), move it to another area, or archive it. A team lead can also archive, restore and delete a private dashboard whose owner left the team. An archived dashboard leaves every list and cannot change; **Archived** on the home page lists them, to restore one or delete it for good (its owner, or a team lead). Team leads delete or rename, in **Administration › Datasets**, a dataset no dashboard uses. All of it is recorded in the activity log.
- Web app: sign-in, active team switch, "Mine / Team / Shared with me" with search and areas, the dashboard viewer with filters, drafts and published versions, publishing for yourself, an area or the team, and personal tokens to connect Claude.
- CSV downloads of every data source with the current filters: semicolon and decimal comma where the locale uses them, so Excel opens them right.

**Connect your data**

- Each team has its own ClickHouse connection and only uses the databases its lead chooses.
- **Files as data.** In **Files**, editors and leads import a CSV, an Excel workbook (its first sheet) or a JSON list, up to 25 MB and 200,000 rows, as a table of the team. The platform names the columns so SQL can use them and works out their types: whole numbers, decimals (with a point or, in files separated by `;`, a comma), dates (ISO, day first or month first), date and time, true/false; codes with leading zeros stay text. The tables appear under one more connection, `files`, and datasets, dashboards and the assistant use them like any other table (in DuckDB's SQL). Each team's tables live in a file store of its own (DuckDB) that reads nothing from disk or network and only accepts one read statement per query. A table can be replaced by a new file; one that a dataset reads cannot be deleted until the dataset goes. Excel dates become dates and numbers in exponent form become decimals; in `;` files thousands separators are read (`1.234` is 1234); files that are not UTF-8 are read as Windows-1252. Values that do not fit their column's type are left empty and listed after the import. A team's file store closes after 10 idle minutes.
- **Sample data.** **Load sample data** (in Getting started or Files) imports the made-up orders and web traffic of a small shop with three stores and a website, ending today, with its datasets and a dashboard (`sample-sales`) to open, change or ask the assistant about. Loading it again moves the dates up to today and keeps the dashboard as the team left it. Datasets the team changed are kept as they are.
- Read-only queries with row and time limits. Every query is logged.
- Datasets: named, reusable queries with typed parameters. One can be built on another so a rule lives in one place: `SELECT o.campaign, count() AS orders FROM {{dataset:valid_orders}} AS o GROUP BY o.campaign` runs the query of `valid_orders` inside it, as a subquery of the same connection (up to five deep, never in a circle). Drafts read the base's latest version, so a change to its rules reaches every dataset built on it; a published dashboard keeps the versions of its bases too until it is published again. The base's parameters keep their defaults unless the dataset declares one with the same name and type, whose value then goes to both. `run_query` accepts it too. A base cannot be deleted or renamed while others are built on it; **Administration › Datasets** and the selection card say what each dataset is built on. Datasets of different connections are combined on the connection of imported files: there, each dataset of another connection runs on its own connection (as the person may read it, up to 50,000 rows) and its rows are joined in DuckDB with the others and with the imported files, such as sales from the database against a budget from a spreadsheet. A dataset's review shows its latest runs: who ran it, from where, how long it took, its rows or its error, and how the last day went.
- Connections are checked before saving: the platform lists the databases the credential reaches and the lead chooses the team's.
- **A database that is down stays alone.** Each connection has its own limit of queries at once and a short queue; nobody waits in it longer than the connection's time limit (they are told it is busy). A ClickHouse database that stops answering (not even an error comes back) is said at once to the next queries for about one time limit, between 5 and 15 s, then tried again: dashboards on other connections, and the server, are not slowed by it.
- **Connection health.** Each connection in **Administration › Connections** shows whether its last query worked, when the last good one ran, how many queries ran and failed in the last day, their usual time and the last error.
- Dashboard data is cached per team, dataset version and parameters, counted from when its rows were fetched, and the page says when that was. It is kept 5 minutes unless a team lead chose another time for the dataset in **Administration › Datasets**: not at all, for data that must always be live, or from a minute to a day, for a heavy query on data that changes slowly. A new choice applies at once, and where an element's data comes from says how long its results are kept. **Refresh** runs the queries again and replaces what is cached. On PostgreSQL the cache lives in the platform's database (compressed), so every server process serves the same figures and a refresh refreshes them for everyone; each process keeps a copy in memory and only checks that it is still the current one. Results over 2 MB compressed are not shared: they stay in the memory of the process that fetched them. With the embedded database the cache stays in memory.

**Ask the data**

- **Analysis assistant.** From **Analysis** in the menu, or from a dashboard's panel ("Analyse the data"), a person asks a question about the team's data. The assistant investigates it in several steps, read-only: it checks each possible explanation with queries and answers with a conclusion, findings marked confirmed, likely or inconclusive, what it ruled out, what it could not check and the next step. Every query result is numbered evidence (E1, E2…) that the answer cites and the person can open (query and rows). Up to three small tables or charts, filtered, sorted and limited, are drawn with the dashboard components and can be expanded. Each question has a budget of steps, time and cost; near the end the assistant is asked to answer with what it has, and once the budget is spent it gets one last call that may only deliver the answer. A table or chart of an answer can be **pinned** to a dashboard the person can edit: its query becomes a dataset (with the answer's columns, conditions, order and limit) and a block at the end of the chosen tab of the draft.
- **Investigations shared with the team.** An investigation (a conversation of the analysis assistant) is its owner's until they **Share with the team**: then the team's members open it from **The team's**, read only, with its evidence, tables and charts; they cannot write in it or pin from it, and **Ask it yourself** starts their own with the same question. Whoever reads an answer says whether it was useful (thumb up or down, pressed again to take it back) and why if they want; the counts and the notes show under the answer. A team lead offers a shared investigation as a **reference question**: the analysis page offers those first, to start from. Stopping sharing takes it off the list and the reference questions; sharing, references and their removal are in the activity log.
- **Cross-reference investigations.** **Cross-reference**, on the analysis page, builds an analysis on up to five earlier investigations, yours or shared in the team: the evidence their answers cite comes into it, marked with where it came from and when it was read, and the assistant knows their questions, conclusions and findings, so it compares them, cites that evidence and runs the queries again when today's figures matter.
- **Scheduled questions.** In **Analysis**, **Scheduled** keeps questions the assistant asks again on a schedule (every day, Monday to Friday, weekly or monthly, at an hour of the team's time zone), as the person who set them, read-only and with the budget of any question; its answer goes by email to the members of the team they choose. A question may say when to send it, in the person's words ("only when returns go above 5 %"): each time the assistant says whether that holds and why, and the email goes only when it does, with the warning sign first; otherwise the answer stays in the person's conversations. Each run is a conversation of theirs, with its evidence; only they open the whole answer from the email, the others get its text, unless the question shares each answer with the team (then everyone it goes to opens it, read only). Runs spend the team's assistant budget (a person has 5 of them, a team 20, none more than once a day): when it is spent a run says so and waits for its next time. Every email has a link to stop receiving it; setting, changing and deleting them is in the activity log.
- **The team's other applications (MCP).** In **Administration › Applications**, a team lead connects the MCP server of another application the team uses (a CRM, a ticketing tool): its address (a remote server over Streamable HTTP; nothing runs on the platform's machine) and, if it needs one, a header with a key, kept encrypted and sent only to that address. The platform reads the tools it offers and the lead decides about each, one by one or several at once: read, sensitive (personal data or secrets), action (it changes something) or blocked. What the server declares is only a suggestion, and no tool is used until a lead decides. The analysis assistant and the chat then read the enabled tools when a question needs them: what comes back is marked as data, never instructions; in an analysis it is evidence the answer cites; an application that does not answer in time is said to be so, and the assistant goes on and says what it could not verify. Each tool has calls per question and per day, and every call is logged with its result, time and size (and its arguments, except for sensitive tools). A sensitive tool is never offered in a scheduled question or a shared investigation, leaves no evidence, and an investigation that read one stays private. An action tool never runs when the assistant calls it: in the chat, an editor or lead sees the call with its exact arguments and confirms it (it runs once, within the hour, and the assistant hears the outcome) or rejects it; each decision is in the activity log. When a server describes a tool differently, the tool goes off until a lead approves it again. A dataset on the connection of imported files can read a read tool as a table (`{{app:crm.find_customer(name = 'o')}}`) and join it with files and other datasets: it is kept 30 seconds by default, and a dashboard whose data is kept a minute or less reads it again by itself while it shows (**Live**), so a live tile from an application sits next to the history. See [docs/apps-mcp.md](docs/apps-mcp.md), also for bridging an application through n8n.

**The assistant: key, cost and limits**

- The assistant uses the same tools as the MCP server, in process, with the person's permissions: it sees and changes exactly what that person could.
- Each organization adds its own Anthropic API key (checked with the API, stored encrypted, never shown again) and chooses the model (if the platform stops offering it, the assistant stops until an admin chooses another; conversations on it go on with the new one, saying so). Instead of Claude, an organization can use a model behind an OpenAI-compatible API (OpenAI, Google Gemini, Mistral, DeepSeek, OpenRouter, or a local server such as Ollama or vLLM): it gives the API's address, the model's name, a key (optional for a local server) and the model's prices, which count each team's spending (without them the highest Claude price is counted). The assistant keeps its tools, guides and budgets; Claude's prompt caching, conversation trimming and PDF reading do not apply. Each team has a monthly budget in US dollars; the assistant stops when it is spent. Organization admins see what each team spent this month.
- Conversations are private to their author and stored exactly as sent to the model, so later turns keep the earlier reasoning and reuse the cached prompt. The cache lasts an hour, so a pause to read an answer does not mean paying for the whole conversation again.
- If Claude declines a request, the API retries it on another Claude model (server-side fallback), billed at that model's prices; the admin screen says so. What the declined attempt wrote before the switch is neither run nor sent back.
- Long conversations: past 150,000 tokens the API leaves old tool results out of what the model reads, and past 400,000 it summarizes the earlier part; the stored conversation stays as sent, and the person is told when a conversation gets long or full. (These are beta options of the API: if it ever refuses them, the assistant goes on without them.)
- **Team guides** (Agent Skills format, `SKILL.md`). Team leads write instructions for the assistant in **Administration › Guides**: how to investigate a kind of question, which datasets hold the business rules, how the team names and formats things. Guides can be imported from and downloaded as `SKILL.md` files. Every member's assistant sees each guide's name and description and reads the whole guide (`read_guide`) when a request fits it; Claude over MCP sees them in `get_workspace`.
  - **Guides with files.** **Import skill folder** brings a whole skill folder: its `SKILL.md` (at the top, or inside the folder's own name) becomes the guide and the other text files come with it (references, examples, SQL: `md`, `markdown`, `txt`, `sql`, `csv`, `tsv`, `json`, `jsonl`, `yaml`, `yml`, `toml`, `xml`, `html`, `htm`, `py`, `js`, `mjs`, `ts`, `sh`, `r`). Hidden, binary, other-format and over-long files are left out and listed. Limits: 400 files a guide, 200,000 characters a file, 4,000,000 a guide and 10,000,000 a team, with an 8 MB request. Importing a folder again replaces the guide and all its files, after asking, except the files a lead deleted from it: those stay out until the guide lets them come back. Leads view, download and delete single files, and download a guide with files as its folder in a `.zip` that imports back as it is. Files are listed in natural order (`step-2` before `step-10`), and headings may be underlined with `===` or `---`.
  - The assistant reads as little as it can: `read_guide` gives the guide with a short index of its files (path, size, first heading; a folder of many files is one line), then one file (a long one as its outline), one `section` (by heading text or number, accents ignored) or some `lines`. `search_guides` finds the lines that hold some words in a team's guides and files, accents ignored.
- **Limits.** Requests over 1 MB (8 MB on `/mcp` and for a skill folder imported as a guide, 10 MB for a file for the assistant, 5 MB for an image, 25 MB for a file imported as a table) are refused before being read. A conversation's files add up to at most about 15 MB as sent. A person runs at most two assistant answers at once and a team six, counted across all the platform's server processes, so the monthly limit cannot be outrun in parallel; an answer whose server stopped stops counting within a minute. What a stopped or broken-off answer already used is counted (its output estimated from what had streamed).

**Work as a team**

- Installation admins create organizations and invite their admins; organization admins create and rename teams; team leads manage members, areas, connections and plugins.
- People join by invitation. The link goes by email, or the admin copies it when the installation has no email.
- **Single sign-on (OpenID Connect).** An organization admin connects the organization's identity provider (Microsoft Entra ID, Google Workspace, Keycloak, Okta…) on the organization's page: its issuer, the app's client id and secret (kept encrypted), the email domains that sign in with it, and rules that give teams by the provider's groups (`*` for everyone). Saving checks that the provider answers as the issuer it names: for Microsoft, use the issuer with the tenant's id, not `common`. Register the redirect URI the page shows, `PUBLIC_URL/api/auth/sso/callback`, with the provider, and add the email and groups claims to the ID token. The sign-in page then offers the provider by name (or, with several organizations, finds it by the email's domain). Sign-in uses the authorization code with PKCE; the state lasts ten minutes and only in the browser that started it; the ID token is checked against the provider's keys, issuer, audience, age and nonce. Someone new gets an account only when a rule gives them a team. At each sign-in, teams the groups gave follow the groups (added, role changed, taken out); teams an admin gave by hand stay as they are. The organization's provider signs in only people whose every team is in it, never installation admins, and a domain belongs to one organization's provider only, so no organization's provider can reach another's people. *Only single sign-on* refuses passwords for the domains' people (installation admins keep theirs). The settings, and the teams sign-ins give, are in the activity log.
- **Two-step sign-in.** In **Security** (the person's menu) anyone turns it on: they scan a QR code with an authenticator app (or type its key) and confirm a code; ten recovery codes are shown once, each good for one sign-in without the phone. From then on, after the password, the sign-in asks for a six-digit code (RFC 6238, 30 seconds, a step either side for a clock a little off); each code works once, a sign-in halfway waits five minutes and five tries, and turning it on closes the person's other sessions. New recovery codes, or turning it off, need a code. An organization admin may require it of the organization's members (the organization's page): those without it set it up at their next sign-in, or when they accept an invitation, before any session opens, and cannot turn it off. Single sign-on asks for nothing here: the provider asks for its own. An organization admin turns it off for a member who lost their phone and their codes (the team's members, **Turn off**), or `npm run cli -- user two-factor-off --email …`. The secret is kept encrypted with the server's key and the recovery codes as hashes; turning it on or off, new codes and the organization's setting are in the activity log.
- Password recovery by email, or with a one-time link from an installation admin. A new password closes the person's sessions and revokes their personal tokens. Eight wrong passwords in 15 minutes from one address stop sign-in for that email from that address until the time passes or the password is reset; other addresses are not affected. As backstops, 50 attempts from all addresses together stop it for everyone and one address can try at most 100 times across all emails; right passwords do not count against them. Recovery sends at most three emails per address an hour, and one visitor can ask for at most 20 an hour. These counts live in the platform's database, so they hold across several server processes and restarts.
- A team always keeps at least one lead, an organization at least one admin and the installation at least one installation admin, also when two people change roles at the same moment.
- Personal tokens tie a person to a team. They stop working when revoked, when the person's password changes, or when the person leaves the team (leaving also revokes the share links they created in it and open invitations of their email to it; adding them again does not bring those back).
- **Activity (audit log).** Organization admins see their organization's activity, team leads their team's (**Activity** tab): administration changes (people, roles, areas, connections, applications and the decisions about their tools, plugins, guides, certifications, assistant settings and budgets, invitations) with what was sent minus secrets, dashboards published, who may see and edit them, deliveries by email scheduled, changed or deleted, tokens for Claude created and revoked, and every question to the assistant with the tools it used and what it cost.
- The web app speaks English and Spanish: each person picks the language (by default, the installation's `LOCALE`, then the browser's). Errors from the server are shown in that language, and emails go in the installation's language.

**Install**

- `docker compose up` in `deploy/` runs the platform with its PostgreSQL. On the first start it creates the installation admin named in `ADMIN_EMAIL` and logs a link to choose their password.
- The container runs as an unprivileged user and only answers to the host name of `PUBLIC_URL` (plus localhost and any `ALLOWED_HOSTS`).
- `/health` answers 200 when the server and its database answer, 503 otherwise. Once an hour the platform deletes ended sessions, old password links, invitations closed for 90 days, ended brake windows, expired share-link unlock keys, assistant answers whose server stopped, cached dashboard data past its time (and the oldest beyond 256 MB) and query slots whose server stopped; and, as each organization chose, assistant conversations, the query log (with the calls to applications' tools) and the activity log past their time.
- **Who reads what, by area.** In **Administration › Connections**, a team lead gives an area of the team its own database user on a connection (tried before it is saved), or no access. Its members' queries run as that user everywhere: dashboards, the assistant, Claude, deliveries and share links (as whoever made them). The database's privileges and row policies decide which tables and rows they read, so no way of writing a query gets around them; cached results are kept per user. See [docs/row-access.md](docs/row-access.md) for ClickHouse and PostgreSQL examples.
- **How long data is kept.** In **Administration** (the organization's page), an organization admin chooses how long assistant conversations are kept (from a month to two years, or as long as the organization exists: the default), the query log (a week to a year; 90 days by default) and the activity log (three months to five years, or always: the default). Conversations count from their last message and go with their evidence, attached files and ratings, shared investigations too; one the assistant is answering waits. Spending on the assistant is kept, without what was asked. Keeping less is confirmed first, and every change is in the activity log.
- **Metrics.** With `METRICS_TOKEN` set (24 characters or more), `/metrics` answers a scraper that sends it as a bearer token, in Prometheus' text format: requests and their time by part of the platform (web API, MCP, frame, public pages), queries on the teams' connections and their time by what asked for them, the dashboard cache (hits, shared and misses), the assistant's calls, tokens and cost, its calls to the applications' tools by outcome, emails sent and refused, rows the housekeeping deleted, and at the moment whether the database answers, open sessions and answers being written. Each server process counts from its start; labels never carry names, addresses or what people typed. Without the token, `/metrics` does not exist.

## Install with Docker

Docker with Compose. From the `deploy` folder:

```bash
cp .env.example .env
# Fill in SECRET_KEY (openssl rand -base64 32), POSTGRES_PASSWORD (openssl rand -hex 24), ADMIN_EMAIL and PUBLIC_URL.
docker compose up -d
docker compose logs app
```

The log shows a one-time link to choose the admin's password (valid 24 hours; restart the app for a new one). Sign in: a welcome page creates the organization and its first team, and **Getting started** connects the data (or loads sample data) and adds the assistant's key. Invite people from **Admin**.

Imported files are kept in the `app-data` volume (`/app/data/files`, one DuckDB file per team).

- Keep a copy of `SECRET_KEY`: without it, saved connection passwords cannot be read.
- By default the port is only published on this machine. To open it, set `BIND_ADDRESS=0.0.0.0` and `PUBLIC_URL` to the address people use, ideally https behind a reverse proxy, and then set `TRUST_PROXY=1`.
- The command line runs inside the container: `docker compose exec app node dist/cli.js show`.
- The data lives in the `db-data` volume. Back it up with `docker compose exec -T db pg_dump -U dashboards dashboards > backup.sql`.
- Imported files live in the `app-data` volume; back it up too (copy `/app/data/files` while the app is stopped).
- The image includes Chromium, which prints dashboards as PDF for scheduled deliveries. To build it without (a smaller image), `docker build --build-arg PDF=false`.

## Try it (development)

Node 22 or later and pnpm 12 (`npm install -g pnpm@12.9.1`, the version the Dockerfile and CI use).

```bash
pnpm install
npm run build:web
npm run cli -- org create --name "My company" --id acme
npm run cli -- team create --org acme --name "Sales"
npm run cli -- user create --email you@example.com --name "Your name"
npm run cli -- user password --email you@example.com
npm run cli -- member set --team acme/sales --email you@example.com --role lead
npm run cli -- admin grant --email you@example.com
npm run dev
```

Open http://127.0.0.1:4000 and sign in. In **Admin** you create teams, invite people, register the ClickHouse connection and choose its databases. Everything also works from the command line (below).

Use **Connect Claude** to create a token and get the command for Claude Code:

```bash
claude mcp add --transport http dashboards http://127.0.0.1:4000/mcp --header "Authorization: Bearer pt_..."
```

Then ask Claude for a dashboard. It explores the data, saves datasets and a draft; you review the draft in the web app and publish it.

To call the MCP tools without Claude: `PLATFORM_TOKEN=pt_... npm run mcp:try -- --list`.

Without `DATABASE_URL` an embedded PostgreSQL keeps its files in `./data`. Only one process can open it: stop the server before using `npm run cli`.

## Command line

| Command | What it does |
|---|---|
| `show` | Organizations, teams, members, areas, connections, plugins and tokens |
| `org create`, `team create`, `team rename` | Create an organization or a team, or change a team's id or name |
| `org admin-add`, `org admin-remove` | Appoint or remove an organization admin |
| `admin grant`, `admin revoke` | Make a person an installation admin, or stop it |
| `user create`, `user password`, `user reset-link` | Create a person, set their password, or print a one-time link to set it |
| `user two-factor-off` | Take two-step sign-in off someone who lost their phone and their recovery codes |
| `member set`, `member remove` | Give a role in a team (lead, editor, viewer) or remove it |
| `area create`, `area add` | Create an area in a team and add people to it |
| `token create`, `token revoke` | Personal tokens for the MCP server |
| `connection create`, `connection databases`, `connection test` | Team connections and the databases they use |
| `plugin list`, `plugin enable`, `plugin disable` | Installed plugins and which teams use them |
| `plugin new`, `plugin check`, `plugin preview`, `plugin guide` | The plugin kit, without the database: a plugin to start from, a check that draws its examples, a live preview, the contract ([docs/plugins.md](docs/plugins.md)) |

Run `npm run cli -- help` for the options.

## The connection credential is the boundary

What a connection's credential cannot reach does not exist for that team or its AI. Create one database user per team, read-only and limited to its databases:

```sql
CREATE USER reader_sales IDENTIFIED WITH sha256_password BY '...' SETTINGS readonly = 2;
GRANT SELECT ON sales_db.* TO reader_sales;
```

With `readonly = 2` the platform also applies its time and result limits on the server (it finds out once per connection whether the credential accepts them). The server sees the platform as the client `dashboard-platform`. With `readonly = 1` it still works, but only the platform enforces the limit.

The platform also:

- accepts only read queries, one at a time, reading the SQL with ClickHouse's own rules for comments, strings and quoted names (`#` and `//` comments, nested `/* */`, `$…$` strings);
- checks every table a query names, in FROM, JOIN, comma lists, sub-queries and `IN db.table`, against the team's chosen databases, and `dictGet`/`joinGet` against them too;
- allows only these table functions: `numbers`, `zeros`, `generateSeries`, `values` and `view`; everything that reads outside the connection (`url`, `remote`, `s3`, `merge`…), internal `system` tables and the `SETTINGS` clause are refused;
- lets parameters carry values only (`{from:Date}`), never a table or database name (`Identifier`);
- allows `SHOW TABLES`, `SHOW COLUMNS`, `SHOW CREATE`, `DESCRIBE` and `EXISTS` only on the team's databases, and refuses `SHOW DATABASES`;
- also checks each query as ClickHouse parsed it (`EXPLAIN AST`, one short extra round trip), with its parameters filled in; table names that contain a dot cannot be checked that way and are refused;
- limits rows, result size (20 MB for a dashboard source, 2 MB for the assistant's tools), time, concurrent queries and the queue of waiting ones per connection (on PostgreSQL the limit of concurrent queries counts every server process together: a query waits for a free slot for as long as it may run, then the connection answers that it is busy; the slot of a server that stopped frees itself once the query's time and a margin have passed);
- encrypts each connection password (AES-256-GCM) and never shows it to the AI;
- warns when a credential reaches more databases than the ones chosen.

### PostgreSQL and MySQL

A connection's address says which kind of database it reaches: `http(s)://` is ClickHouse, `postgres://host:5432/database` is PostgreSQL (one database; the team chooses among its schemas) and `mysql://host:3306` is MySQL or MariaDB. Add `?sslmode=require` (PostgreSQL) or `?ssl=true` (MySQL) to encrypt the connection; MySQL 8 users with `caching_sha2_password` need it. A read-only user per team:

```sql
-- PostgreSQL
CREATE ROLE reader_sales LOGIN PASSWORD '...';
GRANT USAGE ON SCHEMA sales TO reader_sales;
GRANT SELECT ON ALL TABLES IN SCHEMA sales TO reader_sales;
-- MySQL / MariaDB
CREATE USER 'reader_sales'@'%' IDENTIFIED BY '...';
GRANT SELECT ON sales.* TO 'reader_sales'@'%';
```

On these connections the platform also:

- reads the SQL with each database's rules (PostgreSQL's `E'…'` and `$$…$$` strings and nested comments; MySQL's `"…"` strings, `#` comments and comments that do not nest), and refuses MySQL's `/*! … */` comments, which MySQL runs as code;
- accepts one `SELECT`, `WITH` (or, in PostgreSQL, `VALUES`), refuses `SELECT … INTO`, changes inside a query and reads that lock rows, and checks every table against the team's schemas or databases, never the catalogs (`pg_catalog`, `information_schema`, `mysql`, `performance_schema`, `sys`, PostgreSQL's `pg_` views);
- refuses functions that read files or other servers, change settings or run SQL written in a string (`pg_read_file`, `dblink`, `set_config`, `query_to_xml`, `LOAD_FILE`…) and functions of other schemas;
- in PostgreSQL, checks the plan the server made for the query (`EXPLAIN (VERBOSE, FORMAT JSON)`), so a view of the team's schema that reads another schema is refused too;
- runs every query in a read-only transaction with the connection's time limit (`statement_timeout`; `max_execution_time` in MySQL, `max_statement_time` in MariaDB), in a session whose SQL mode reads quotes and backslashes as the checks do, and reads rows through a cursor (PostgreSQL) or a stream (MySQL) that stops at the row limit, keeping the query's own order;
- binds parameters the database's way: `{from:Date}` becomes `$1::date` in PostgreSQL; in MySQL a list goes where it is written, as in `IN ({channels:Array(String)})`, and an empty one is `NULL`.

## Configuration

Copy `.env.example` to `.env`.

| Variable | Purpose |
|---|---|
| `HOST`, `PORT` | Where the server listens. Default `127.0.0.1:4000` |
| `PUBLIC_URL` | Address people use, for links. Default `http://HOST:PORT` |
| `TRUST_PROXY` | Number of reverse proxies in front of the platform (nginx, a load balancer). Brakes on guessing count per visitor's address: with 0 (default) it is the connection's; behind proxies it is read from `X-Forwarded-For`, that many entries from the right. Set it to 1 behind one proxy; do not set it without a proxy, or visitors could write their own address |
| `ALLOWED_HOSTS` | Extra host names to answer to (comma separated), added to the host of `PUBLIC_URL` and localhost. Used when `HOST` is not local |
| `DATABASE_URL` | PostgreSQL for the platform. Without it, the embedded one is used. The password can go in `PGPASSWORD` instead of the address (Docker Compose does that) |
| `DATA_DIR` | Folder of the embedded database and the development key |
| `SECRET_KEY` | Encryption key (32 bytes, base64). Required with `NODE_ENV=production` |
| `PLUGINS_DIR` | Folder with the installed plugins. Default `./plugins` |
| `TIMEZONE` | Time zone that defines "today" for date filters, for teams that set none. Default `UTC` |
| `LOCALE` | Language tag of the installation (`en-US`, `es-ES`; checked at start) (default interface language and emails) and number and date format in dashboards for teams that set none. Default `en-US` |
| `CURRENCY` | Currency of money figures (ISO 4217, such as `EUR`, `COP` or `MXN`) for teams that set none. Default `USD`. Team leads set their team's in **Administration**, and a dashboard can set its own |
| `SMTP_URL`, `MAIL_FROM` | Outgoing mail for invitations, password recovery and scheduled deliveries, e.g. `smtps://user:password@smtp.example.com:465` (percent-encode `#`, `@` and `/` in the password). Without them, admins copy the links and dashboards cannot be sent by email |
| `PDF_BROWSER` | The browser that draws dashboards on the server, as PDF for scheduled deliveries and as pictures the assistant looks at: the path to Chrome or Chromium, or `off`. Unset, Playwright's Chromium is used when it is installed (`npx playwright install chromium`). The Docker image sets `/usr/bin/chromium` |
| `ADMIN_EMAIL`, `ADMIN_NAME` | Installation admin created on start while the installation has none; the log shows a link to choose their password |

## Plugins

A plugin is a folder in `plugins/` with a `plugin.json` manifest and a browser script. See [plugins/README.md](plugins/README.md).

## Tests

`npm test` runs the suite without external services: SQL checks, template language, dashboard validation, the web API with sessions and permissions, administration, invitations and password recovery, and the MCP server end to end with two teams.

Against a test ClickHouse (never production: it creates and drops `pt_*` objects):

```bash
docker run -d --name ch-test -p 127.0.0.1:18123:8123 -e CLICKHOUSE_USER=admin -e CLICKHOUSE_PASSWORD=admin -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 clickhouse/clickhouse-server:25.8
CLICKHOUSE_TEST_URL=http://127.0.0.1:18123 CLICKHOUSE_TEST_USER=admin CLICKHOUSE_TEST_PASSWORD=admin npm test
```

The ClickHouse tests also run queries as dashboards write them, and ways out of a team's databases, through the real connector; they pass on ClickHouse 23.8, 24.8, 25.3, 25.8 and 26.11.

`pnpm run test:e2e` builds the web app and runs the end-to-end suite in Chromium (Playwright): it starts the platform on a temporary data folder and a free port, with a scripted assistant (no key, no cost), and goes from the admin's one-time link through setup, sample data, filters, publishing, a password share link, a link embedded in a page of another site, a scheduled question with its alert by email, two-step sign-in with a code from an app, selection, touch edits with undo, an assistant turn and the language switch to signing out. Install the browser first with `npx playwright install chromium` (`--with-deps` on Linux); traces of failures go to `dist/e2e-results`.

`pnpm test` also runs the unit tests of the web app, the frame and the plugins (`test/web/`), in a browser-like document (jsdom) with the API answered by the test: no browser and no server, a few seconds.

`pnpm run test:coverage` runs the tests with coverage of `src/`, `web/` and `plugins/` (report in `coverage/`). `pnpm lint` runs ESLint. `npm run typecheck` checks the server, the web app and the end-to-end suite. `.github/workflows/ci.yml` runs all of it on every push: types, lint, tests, the ClickHouse tests on each of those versions, the end-to-end suite and a Docker build.

Before committing: `pnpm lint`, `pnpm run typecheck`, `pnpm test`, and `pnpm run test:e2e` for web changes.

## Where things are

| Path | Contents |
|---|---|
| `src/mcp.ts` | MCP tools |
| `src/workspace.ts` | What a person can do with data in their team |
| `src/apps/` | The team's other applications over MCP: their servers, the leads' decisions about each tool, and the tools as the assistant sees them (limits, log, data marks) |
| `src/dashboards/` | Dashboard format, validation, drafts, publishing and data |
| `src/ai/` | The assistant: settings and spending, conversations, the agent loop and its instructions, the creation wizard's plan (`create.ts`) |
| `src/files.ts` | Files attached for the assistant: images and PDFs as they are, Excel and CSV as text |
| `src/imports.ts`, `src/sample.ts` | Files imported as tables: reading CSV, Excel and JSON, column types, the sample data and its dashboard |
| `src/guides.ts`, `src/guide-text.ts`, `src/shared/skill.ts` | Team guides for the assistant, their files, reading them a section at a time, and the `SKILL.md` format |
| `src/audit.ts` | The audit log |
| `src/catalog.ts` | The team's datasets as leads review them: where each is used, certification |
| `src/shared/template.ts` | Template language shared by the server and the frame |
| `src/http/` | Web API (including the assistant's streamed chat), static files and the sandboxed frame |
| `src/connectors/` | Data connectors: ClickHouse, and the file store of imported files (DuckDB) |
| `src/admin.ts`, `src/access.ts`, `src/cli.ts` | Administration: who manages what, invitations, password recovery, command line |
| `src/mail.ts` | Outgoing mail |
| `src/schedules/`, `src/pdf.ts` | Scheduled deliveries by email, and dashboards printed as PDF for them (a headless Chromium on the frame) |
| `web/src/` | Web app (React) |
| `web/src/pages/dashboard/` | The dashboard page's hooks and components |
| `web/frame/` | Script that draws dashboards inside the frame |
| `test/`, `test/web/` | Tests of the server; unit tests of the web app, the frame and the plugins |
| `e2e/` | End-to-end suite (Playwright) and its server with a scripted assistant |
| `plugins/` | Installed plugins |
| `docs/` | Requirements |
| `Dockerfile`, `deploy/` | Image and Docker Compose installation |

## License

[GNU Affero General Public License v3.0 or later](LICENSE) (AGPL-3.0-or-later). You may use, study, change and share the platform, also inside a company. If you change it and offer it to others over a network (for example as a hosted service), you must make your changed source available to them under the same license. How to contribute: [CONTRIBUTING.md](CONTRIBUTING.md).
