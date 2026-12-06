# Requirements: an open source platform to create reports with an AI assistant (draft 6)

Date: 2026-12-04. Project name: to be decided.

## 1. The idea

An open source, self-hosted platform where a person creates a report or a dashboard from their own data by asking an AI assistant, adjusts it by talking or by touching it, can see where every number comes from, and gets it to the people who need it.

It is for people who know their business and not SQL: someone in sales, operations or finance who today receives reports made by somebody else, or builds them by hand in a spreadsheet. It is installed with Docker by whoever looks after the data in their company.

It is generic. Nothing in it belongs to one company, one sector or one database layout. Each installation brings its own data, its own rules (as guides and datasets) and its own currency, time zone and language.

What it is not:

- Not a business intelligence suite with a modeling layer that analysts maintain. The assistant writes the queries; people check them and certify the good ones.
- Not an application builder. Pages show data; they do not change it.
- Not a hosted service. Each installation runs on its owner's servers, with its owner's AI key.

## 2. What changed in this draft, and why

The idea has not changed. What drifted is what the requirements put first.

1. **The document led with the structure of a company, not with the report.** Draft 5 opened with installation, organizations, teams, areas and permissions; creating a report was its sixth section. The priorities followed that order.
2. **Getting a report to people came last.** Sharing outside the team, exporting and sending on a schedule were one line under "Complementary", with no identifiers. Meanwhile the audit log, certified datasets and connection health were "Initial" and were built. Today only a signed-in member of the owning team can open a report, and a dashboard cannot be deleted, duplicated or archived.
3. **The first report is far from the installation.** Someone trying the project must create an organization, a team and a person, give roles, register a ClickHouse connection and add an AI key before asking for anything. There is no demo data, one kind of database and no file import.
4. **Some requirements came from the shape of one company.** Connecting each team's business applications over MCP, with tool classification, took seven "Initial" requirements. The model itself (teams separated by their database credential) is general and stays, but a person installing alone should not have to think about it.
5. **Being open source was left open.** Name, license, contribution guide and public repository were due "from day one". The license (AGPL-3.0-or-later), the contribution guide and the public repository are now in place; the name is still provisional.

What did not drift: the loop of creating and adjusting a report with the assistant is built and works, and nothing in the code belongs to one company. Two rules that came from the first real case (the currency, and how a period compares with an earlier one) are now settings.

What this draft does:

- Orders the requirements by what a person does: start, connect, create, adjust, trust, share. What surrounds that loop comes after it.
- Gives each requirement a scope and its status in the code today (section 4). The earlier priorities (D1, Initial, Next, Complementary) described a delivery order that is now history.
- Keeps every identifier, so commits and the README still point at the same thing. New ones are marked "new".
- Raises to core: sharing by link and exporting (SHR-1, SHR-2), housekeeping (VIS-8, CON-7), a first report in minutes (INS-3, INS-4), files as data (FUE-14) and the open source basics (OSS-1).
- Moves to later: application connectors over MCP (MCP-2 to MCP-10), design systems (TAB-16, since built), custom components and the plugin kit (CMP-7, CMP-8).
- Drops the links to the early sketches and the editor demo: the product now does what they showed.

These moves are proposals. Section 13 lists the ones the owner should confirm.

## 3. The product in one loop

| Step | The person… | Section |
|---|---|---|
| Start | installs the platform and reaches a first report | 5.1 |
| Connect | points it at their data | 5.2 |
| Create | asks the assistant for a report | 5.3 |
| Adjust | changes it by talking or by touching | 5.4 |
| The page | (what a report can contain and how it looks) | 5.5 |
| Trust | sees where each number comes from and what was assumed | 5.6 |
| Share | publishes it and gets it to whoever needs it | 5.7 |

Around the loop:

| Around it | What it adds | Section |
|---|---|---|
| Ask the data | Questions about the data, investigated by the assistant, with evidence | 5.8 |
| Work as a team | People, roles, areas, budgets and a record of who did what | 5.9 |
| Extend and connect | Plugins, other AI providers, business applications over MCP | 5.10 |

## 4. How to read the tables

**Scope** says how close a requirement is to the idea:

- **Core**: without it the platform does not do its one job, or a new person cannot get to it.
- **Support**: what surrounds the core so a group can rely on it: asking the data, working as a team, extending.
- **Later**: it widens the platform. It waits until the core has no gaps.

**Status** is what the code does on the date above: **Done**, **Partial** (the note says what is missing) or **Not started**.

Identifiers are the ones of earlier drafts. Their prefixes come from the first drafts, written in Spanish: INS installation, ORG organizations, AUT sign-in, EQU teams, VIS visibility, FUE data sources, CON datasets, CRE create and edit, TAB dashboards, CMP components, IA the assistant, ANA analysis, MCP. New in this draft: SHR (share) and OSS (open source).

---

## 5. Functional requirements

### 5.1 Start: install and reach a first report

| ID | Requirement | Scope | Status |
|---|---|---|---|
| INS-1 | Installation with Docker Compose. On first start the installation admin is created. | Core | Done |
| INS-3 (new) | A first report in minutes. After the first sign-in, one guided setup creates the organization and a first team with that person as its lead, asks for the data and for the AI key, and opens the creation wizard. | Core | Done. A welcome page names the organization and the first team; Getting started on the home page connects the data, adds the key and opens the wizard |
| INS-4 (new) | Demo data and a sample report, to try the platform without a database of one's own. | Core | Done. **Load sample data** (Getting started, or Files) imports a made-up shop's orders and web traffic, ending today, with their datasets and a dashboard |
| OSS-1 (new, was NF-12) | A name, an open source license, a contribution guide and a public repository. | Core | Partial. License AGPL-3.0-or-later (LICENSE), contribution guide (CONTRIBUTING.md) and public repository done; the name is provisional |
| INS-2 | Only the installation admin creates organizations and appoints their admin. No open sign-up. | Support | Done |

### 5.2 Connect your data

Connections:

| ID | Requirement | Scope | Status |
|---|---|---|---|
| FUE-2 | ClickHouse connector. | Core | Done |
| FUE-3 | When registering a connection, the platform lists the databases the credential reaches and the team lead chooses which ones the team uses. | Core | Done |
| FUE-5 | Encrypted credentials; never visible to the AI or to the browser. | Core | Done |
| FUE-6 | Read-only, with limits on time, rows and concurrent queries, and cancellation. | Core | Done |
| FUE-7 | Automatic schema reading: tables, columns, types, comments and sample values. | Core | Done |
| FUE-8 | Connectors as add-ons with a common interface. | Core | Done. Two connectors (ClickHouse and the file store, DuckDB); each connection carries its SQL dialect, and the query checks, the assistant's instructions and the dashboard guide follow it |
| FUE-14 | Import a file (CSV, Excel or JSON) as a team data source. It becomes one more table for datasets. | Core | Done. Each team has its own file store (DuckDB) that reads nothing from disk or network; the platform works out column types (including decimal commas and day-first dates), and editors replace or delete tables. Attaching a report for the assistant to rebuild (CRE-2) is a different thing |
| FUE-1 | Each team registers its own connections. There are no shared organization-wide connections. | Support | Done |
| FUE-4 | Isolation comes from the credential: one database user per team, with access only to its databases. The platform warns if the credential reaches more databases than those chosen. | Support | Done |
| FUE-10 | Status and freshness of each connection. | Support | Done |
| FUE-9 | MySQL/MariaDB and PostgreSQL connectors. | Later | Done. The address says the kind (postgres://, mysql://); read-only transactions with time limits, read-only checks in each dialect, and the PostgreSQL plan checked against the team's schemas |
| FUE-11 | Tunnel or agent for databases on another network. | Later | Done. A team's database agent (`agent` command of the CLI, or the image) runs in the database's network and only calls out over https: it asks for the queries of the connections that go through it and runs them with the platform's own connector, on the addresses it allows. Token per agent, kept as its hash; jobs queued in memory or, with several processes, encrypted in the database. Guide: [agents.md](agents.md) |
| FUE-12 | Finer split: by table or by rows. | Later | Done. A team lead gives an area of the team, on a connection, a database user of its own (tried before it is saved) or no access (**Access by area**). Its members' queries, everywhere they run, use that user, so the database's privileges and row policies decide the tables and rows they read; the platform never rewrites a query. Cached results are kept per user, no access wins over another area, and two areas with users of their own are refused rather than one chosen. Guide with ClickHouse and PostgreSQL examples: [row-access.md](row-access.md) |
| FUE-13 | More connectors and scheduled extracts. | Later | Partial: scheduled extracts done (a dataset saved on a schedule into a table of imported files, as a history with the time of each run or as a copy). Connectors can now come from plugins (CMP-9), and SQLite ships as one; others (BigQuery, Snowflake, SQL Server) are not written |

Datasets (the named, reusable queries behind every figure):

| ID | Requirement | Scope | Status |
|---|---|---|---|
| CON-1 | Dataset = SQL + typed parameters + output columns inferred when it runs. It belongs to a team and to a connection. | Core | Done |
| CON-2 | Parameters bound safely; never string concatenation. | Core | Done |
| CON-7 (new) | Delete or rename a dataset that no dashboard uses. | Core | Done. Team leads, in Administration |
| CON-3 | Result cache per dataset and parameters, with configurable expiry. | Later | Done. Results are kept from when they were fetched, shared by every server process on PostgreSQL, and **Refresh** replaces them. A team lead chooses the time per dataset in **Administration › Datasets**: not at all (always live), 1 or 15 minutes, 1 or 6 hours, a day, or the default of 5 minutes; a new choice applies at once and is in the activity log. Where an element's data comes from says how long its results are kept |
| CON-4 | A dataset can be based on another, so rules are not repeated. | Later | Done. A dataset selects from another with `{{dataset:name}}` in its SQL: the other's query runs inside it as a subquery of the same connection, up to five deep, never in a circle. Drafts read the base's latest version, so a change to its rules reaches every dataset built on it; a published dashboard pins its bases too. The base's parameters keep their defaults unless the dataset declares one with the same name. A base cannot be deleted or renamed while others are built on it. **Administration › Datasets** and the selection card say what a dataset is built on; the assistant and Claude are told to build on certified datasets instead of copying their SQL |
| CON-6 | Run history and combining results from several connections. | Later | Done. **Administration › Datasets** shows, in a dataset's review, how its last day of runs went (runs, failures, median time) and its latest runs (who, from a dashboard or the assistant, how long, how many rows, the error), from the query log. A dataset on the connection of imported files combines datasets of other connections with `{{dataset:name}}`: each runs on its own connection as the person may read it there (an area's own user or no access apply), through the cache, up to 50,000 rows, and their rows are joined in DuckDB with the imported files; the cache key carries each one's credential. One whose datasets read several connections goes there by itself (the connection is made if the team has none) |

### 5.3 Create with the assistant

| ID | Requirement | Scope | Status |
|---|---|---|---|
| CRE-1 | Creating a dashboard is a step-by-step wizard that ends in a draft made by the AI: how to start, where the data comes from, look and format. | Core | Done |
| CRE-2 | Four starting points: describe it in words, attach a report you already receive (Excel, CSV, PDF or image) for the AI to rebuild, start from a template, or explore the team's data with proposals from the AI. | Core | Done |
| CRE-3 | Data step: you choose a team connection or import a file (FUE-14). The AI explains in plain language where the data will come from, what it will count, which filters it will add and what it did not find. The person corrects it before creating. The query is only shown if requested. | Core | Done. The data step can import a file |
| CRE-4 | Look and format step: a design system (TAB-16) and a format (TAB-17); then, if needed, accent color and density. | Core | Done. The step offers the organization's design systems (the team's is the default) next to format, accent and density |
| CRE-5 | The AI delivers a quick draft and leaves the assumptions it made in view. | Core | Done |
| IA-1 | Operations for the AI: explore the schema, run read queries with a limit, create and edit datasets, create the dashboard page and edit it by fragments, and validate without saving. | Core | Done |
| IA-2 | The AI works with the person's permissions and within their active team. | Core | Done |
| IA-3 | The AI only writes to drafts; publishing and sharing are decided by a person. | Core | Done |
| IA-4 | Errors that teach: the message explains the contract and how to fix it. | Core | Done |
| IA-5 | The content of the data is treated as data, never as instructions. | Core | Done |
| IA-6 | Chat inside the platform to create and modify dashboards. | Core | Done |
| IA-7 | Organization AI key; spending cap per team; each team sees its usage. | Core | Done |
| MCP-1 | The platform as an MCP server: the IA-1 operations available from Claude Code or Claude Desktop, with the token of a person and a team. | Core | Done |
| IA-8 | Guides per team (Agent Skills format), with progressive loading: how the team investigates, names and formats things. A guide may carry the files of its skill folder (references, examples, SQL), which the assistant reads on demand: one file, one section or a few lines, or the passage a search finds. | Support | Done |
| IA-9 | The AI sees a screenshot of the dashboard to fix the design. | Later | Done. `view_dashboard` draws the dashboard on the server, as in the web app, and gives the assistant (and Claude over MCP) pictures of the page or of one block, on a desktop or a phone, light or dark, with what the drawing found wrong |
| IA-10 | Other model providers. | Later | Done. Any OpenAI-compatible API (OpenAI, Gemini, Mistral, DeepSeek, OpenRouter, Ollama, vLLM), with the organization's address, model, key and prices; the assistant's loop, tools and stored conversations are unchanged |

### 5.4 Adjust by talking and by touching

| ID | Requirement | Scope | Status |
|---|---|---|---|
| CRE-6 | Edit by talking: conversation next to the dashboard; whatever changes is marked as new. | Core | Done |
| CRE-7 | Select any element of the dashboard: a block, a figure, a bar, a cell or a text. | Core | Done |
| CRE-9 | Ask the AI for a change to the selection. The AI receives and returns only that fragment. | Core | Done |
| CRE-10 | Ask about the selection: the analysis assistant gets that data point and its context (ANA-1). | Core | Done |
| CRE-11 | Edit by touching, without AI: type over a text; move, widen, duplicate or remove blocks by dragging. | Core | Done |
| CRE-13 | Undo and redo any change, manual or by the AI. | Core | Done |
| CRE-12 | Value-based rules (highlight, show or hide) that are requested in words and stored in the page. | Later | Done. The assistant writes these rules (data-if shows, data-when styles) when asked in the chat. **How to read it** lists every rule of the page in words, per block ("“sales” in green when sales ≥ 30"); editors of the draft switch one off and on again (it stays in the page as data-if-off or data-when-off), each change a new draft that can be undone |
| CRE-14 | Imitate a reference: copy the style of an image or of another dashboard. | Later | Done. A design system from a picture (the model reads its style into tokens, checked and fixed, for an admin to review), and the look of another dashboard copied into a draft |
| CRE-15 | Comments on an element and simultaneous editing by several people. | Later | Partial: comments on a block are done (threads, replies, @ mentions with an email, resolving; whoever sees the dashboard comments, readers too). Simultaneous editing is not |

### 5.5 The page: format, components and look

| ID | Requirement | Scope | Status |
|---|---|---|---|
| TAB-1 | The dashboard is a live page: HTML organized in blocks, with components and a small, public template language: formatted data links, loops over rows and conditional rules. The template contains no code. | Core | Done. A data link can be a calculation with + - * / and parentheses, over figures and aggregates of columns (`{{t.revenue / t.spend|dec2}}`, `{{sum(s.spend) / sum(s.sales)|money0}}`); a missing figure or a division by zero shows as a dash. Any component that reads data takes `where="condition"` (`is_total == 0`), and the frame gives it only the rows that match; key figures for emails and alerts keep the same filter |
| TAB-2 | Validation on save: only allowed tags, components, attributes and styles. An invalid dashboard is not saved and the error explains how to fix it. | Core | Done |
| TAB-3 | The page is rendered isolated from the rest of the platform (no access to the session). It only receives the data from its datasets, with the permissions of whoever is viewing it. | Core | Done |
| TAB-4 | Responsive grid layout; light and dark theme. | Core | Done |
| TAB-5 | Date filter with shortcuts. | Core | Done |
| TAB-7 | List filters whose choices come from the data, with counts; the filter state is kept in the link. | Core | Done. A free-text filter is not built: tables have their own search |
| TAB-13 | Dependent filters, comparison with an earlier period, row detail. | Core | Done. Comparison (each date filter chooses how: same weekday, the days before, a month or a year earlier), row detail, and lists whose choices follow other filters (a choice no longer among them is cleared and left out of the queries); lists that read each other are facets, each keeping its choices when another changes; also a search filter |
| TAB-17 | Formats: besides the panel, the visual analysis (a narrated document with charts and conclusions). | Core | Done |
| TAB-19 (new) | The look of a page (format, accent color, density) changes without touching its content, when creating it and afterwards. | Core | Done |
| CMP-1 | Public component contract: name, description for the AI, properties, expected data, code that renders it and controls to edit it. The platform's components use the same contract as a plugin's. | Core | Done. The controls to edit a component by hand are made from its manifest: each attribute gets the control its type asks for |
| CMP-2 | Basic components: key figure, lines, bars, table and text. | Core | Done |
| CMP-3 | The AI queries which components the team has, with their description, properties and an example, and uses only those. | Core | Done |
| CMP-5 | A component's code runs inside the isolated page: it receives its properties and its data, and nothing else. | Core | Done |
| CMP-6 | Broad catalog by family (table below): whatever is needed to rebuild real reports. | Core | Done. See the table; the map is the opt-in maps plugin |
| TAB-8 | "How to read this dashboard" note and a description per block. | Later | Done. **How to read this dashboard**, under the title, opens the dashboard's description and each block with what it measures and its rules. A block's description (data-description, up to 300 characters) opens from an ⓘ on the block, also in share links and embeds, and is left out of PDFs; the assistant writes one for each block, and editors write or change it by hand |
| TAB-14 | Templates and dashboard gallery. | Later | Done. A dashboard published for the team or an area is offered as a template by its owner or a lead (**Share › Team template**), with what it is good for; offering it and stopping are in the activity log. **Templates** in the library and the creation wizard show the team's templates, those other teams share and the common layouts, each drawn as the shape of its page (its blocks, their widths and whether each shows key figures, a chart, a table or text; never data); a card opens the wizard with it, and the assistant is told what the template is good for. The team's other dashboards stay a start, folded under the gallery |
| TAB-16 | Design systems: the organization defines its own (colors, fonts and component styles) and each team chooses the default one. A dashboard can switch design system without being rebuilt. | Later | Done. Accent, chart colors, text and title fonts, corners, cards and table rows; the accent must read at 4.5:1 and the dark theme's shades are worked out from it |
| TAB-18 | More formats: scrolling story and short animated summary. | Later | Done. A story shows a chapter per block in large type, one column; each comes in as it is scrolled to, its charts drawn and its figures counted up, and a chapter seen stays when the page is drawn again. A summary plays a scene per block on a 16:9 stage (upright on a phone), each for as long as it takes to read (4 to 11 s), with pause, previous and next, the arrow keys, k and a swipe; it plays only in view, keeps its place when filters change and opens paused on a scene the assistant changed. Both are still while editing or selecting, on paper (a sheet per scene) and in pictures, and for less motion. The wizard offers them, with a "Highlights of the period" layout |
| TAB-15 | Publish a ready-made page from outside the platform, with its own code, that runs isolated. | Later | Done. **Upload a page** takes one HTML file, a folder or a zip (200 files, 10 MB); MCP's `save_page` and `get_page_files` let an assistant publish and change one. It is a dashboard like any other (versions, publishing, share links, embeds, deliveries with a PDF). Its files are served at an address that expires, sandboxed into an opaque origin; it runs closed (its own files only, no links out) and is not published until a team lead allows it and the sites it names (from its panel, or from the team's settings, under Pages, where pages waiting are listed). It reads the dashboard's data sources, with its filters and as whoever looks at it, through `window.platform`, declared in `platform.json` or in the page. PDFs and the assistant's pictures draw it with its own files only. See [pages.md](pages.md) |

Catalog families (CMP-6):

| Family | Built | Missing |
|---|---|---|
| Figures | Key figure, figure with comparison, figure with trend (sparkline), progress toward a goal or under a limit (one bar or one per group) | |
| Trend | Lines, areas, bars, stacked bars; a switch between measures; bars with lines (combo, with a second axis) | |
| Comparison and breakdown | Horizontal bars, ranking, proportional bar, tree of levels, bars as shares of 100 %, treemap (one or two levels) | |
| Flow | Funnel (example plugin), flow between stages (sankey) | |
| Relationship and distribution | Scatter and bubbles, histogram, heat map | |
| Tables | Sorting, search, totals and ratios, chips, highlighted rows, change against an earlier period, row detail, bars and status lights inside cells; pivot table with totals, subtotals and heat shading | |
| Time and people | Calendar of days, timeline per person, profile cards | |
| Structure | Tabs, card, note, columns, accordion, divider | |
| Filters | Dates, list (also following other filters), search | |
| Maps | Map by country (maps plugin) | Regions inside a country |

### 5.6 Trust the numbers

| ID | Requirement | Scope | Status |
|---|---|---|---|
| CRE-8 | The selection shows where it comes from: source data, row, field, freshness and, if requested, the query. | Core | Done |
| TAB-6 | Draft and published version kept separate. | Core | Done |
| TAB-10 | Data freshness indicator. | Core | Done |
| TAB-12 | Version history with author, comparison and rollback. | Core | Done. Each version lists the blocks it added, changed or removed; there is no side-by-side view |
| TAB-9 | Regional formats and time zone per organization, team and dashboard. | Core | Done per team (currency, time zone, number and date format); a dashboard can set its own currency |
| TAB-20 (new) | Money in any currency, and many on one page: a figure takes its currency from the page, a fixed code or a column of its row. Amounts in different currencies are never added up. | Core | Done |
| CON-5 | Datasets certified by the team lead; the AI prefers them over writing new SQL. | Support | Done |

The assumptions the assistant made (CRE-5) and the plan it explains before building (CRE-3) belong here too.

### 5.7 Share and deliver

| ID | Requirement | Scope | Status |
|---|---|---|---|
| VIS-1 | **Private** dashboard (only its author) or **team** dashboard (all members). | Core | Done |
| VIS-7 | "My dashboards", "My team's" and "Shared with me" views, with search. | Core | Done. "Shared with me" lists the dashboards someone gave you access to (VIS-4) and what other teams share with yours (VIS-5) |
| TAB-11 | CSV of any table or chart. | Core | Done |
| VIS-8 | Delete, duplicate, move between areas, archive and restore a dashboard. | Core | Done. An archived dashboard leaves the lists and cannot change; only an archived one can be deleted, by its owner or a team lead |
| SHR-1 (new) | Share by link: a published report opens, read-only and with its filters, for someone outside the team or outside the platform. The link can expire, be revoked and ask for a password; each one is logged, and an organization can turn the feature off. | Core | Done. Queries run as the link's author; the page shows no dataset names, and data errors reach outsiders without server details |
| SHR-2 (new) | Export a report as PDF and as an image, as it looks with the filters on screen. | Core | Done. The PDF goes through the browser's print dialog; the image uses the system's fonts |
| SHR-3 (new) | Scheduled delivery: send a report by email on a schedule, as a link or a PDF, with relative filters such as "last week". | Later | Done. Every day, Monday to Friday, weekly or monthly at an hour of the team's time zone, with relative periods. The email carries the key figures with their change, a link that opens the dashboard with the same filters and, if chosen, the dashboard as a PDF (printed on the server by a headless Chromium, as the page looks; with tabs, the first one) and the data as CSV. It goes to members who can see the published version and, in the email domains the organization approves (none by default), to addresses outside the team, whose email has no button to open the dashboard. Every email has a link to stop receiving it. It reads the data as whoever scheduled it |
| SHR-4 (new) | Embed a report in another site. | Later | Done. A share link names the sites (origins) that may show it in a frame; its page and the dashboard's frame inside it tell the browser so (frame-ancestors). The code to paste fits the frame to the dashboard's height; the address hides the title or filters and picks theme and language. Signed links: each view carries a token the site's server signs, which fixes filters; without it nothing shows |
| SHR-5 (new) | Alerts when a figure crosses a threshold, and reconciliation checks. | Later | Done. A delivery with a condition: a figure (one of the page's key figures, or an aggregate of a column of a source) against a threshold, or two figures that should match within an amount or a %. Checked every hour or on a delivery's schedule, as whoever set it; the email goes when it starts to hold, and as chosen while it holds and when it stops. The form shows how it stands now |
| VIS-2 | **Area** dashboard (only the area's members). | Support | Done. Published for its area, it is seen by the area's members and the team's leads; the area's editors edit it |
| VIS-4 | Per-dashboard permissions that restrict or extend those of the role. | Support | Done. The owner or a lead gives a person view or edit access (a viewer who edits still cannot publish), or keeps editing to the people listed; access ends when the person leaves the team, and each change is logged |
| VIS-5 | **Share with another team.** Whoever shares chooses: "with this dashboard's data" (the other team sees the same as the author, only in that dashboard) or "as a template" (the other team receives a copy and connects it to its own databases). | Support | Done. With its data, the other team's members open the published version read-only, read as whoever shared it, without reaching its datasets or queries. As a template, the other team starts from it in the creation wizard, where the assistant keeps its layout and plans it with that team's data |
| VIS-6 | Sharing with the data requires share permission, is logged and can be revoked. | Support | Done. The owner or a lead shares a dashboard published for the team or an area; it stops while that is no longer so or while whoever shared it can no longer share it, is revoked by anyone who may share it, and both are logged |

Also later, without identifiers yet: export to Excel, data typed in by hand, and git sync.

### 5.8 Ask the data

The second thing the assistant does: a person asks a question and it investigates.

| ID | Requirement | Scope | Status |
|---|---|---|---|
| ANA-1 | Conversation about the team's data, from the menu or from a dashboard. | Support | Done |
| ANA-2 | Multi-step investigation: proposes possible explanations, queries the team's sources and tools, and confirms or rules out each one. | Support | Done, with the team's data and the read tools of its applications |
| ANA-3 | Investigation guides: for each type of question, what to check, in what order and how to interpret it. | Support | Done |
| ANA-4 | Answer format: conclusion; findings with their evidence; ruled-out explanations; what could not be verified and what information is missing; next step. | Support | Done |
| ANA-5 | Every figure links to the query or tool that produced it. | Support | Done |
| ANA-6 | Tables and charts inside the answer, with the same components as dashboards. | Support | Done |
| ANA-7 | Pin a chart or a table from the answer to a dashboard. | Support | Done |
| ANA-8 | Confidence level per finding: confirmed, likely or inconclusive. | Support | Done |
| ANA-9 | Ask for clarification when the question is ambiguous (whose, which period). | Support | Done |
| ANA-10 | Read-only, with a budget of steps, time and cost per question. | Support | Done |
| ANA-11 | Conversation history per person, private by default. Questions are recorded in the audit log. | Support | Done |
| ANA-12 | Workspace to cross-reference results, share an investigation, rate answers, reference questions. | Later | Done. An investigation is shared with the team (read only, with its evidence), its answers are rated (useful or not, with a note), and a team lead offers shared ones as reference questions. **Cross-reference** builds an analysis on up to five earlier investigations, the person's own or shared in the team: the evidence their answers cite (ten each at most) comes into it with ids of its own, marked with the investigation, its owner and when it was read, and the assistant gets their questions, conclusions and findings, to compare them, cite that evidence and run queries again for today's figures |
| ANA-13 | Scheduled investigations and alerts. | Later | Done. A question the analysis assistant asks again on a schedule, as whoever set it, emailing its answer to members of the team; with a condition in the person's words, the assistant says whether it holds (alert.holds and why) and the email goes only then. Each run is a conversation with its evidence; runs spend the team's budget, at most daily |

### 5.9 Work as a team

| ID | Requirement | Scope | Status |
|---|---|---|---|
| AUT-1 | Sign-in with username and password, with recovery. | Core | Done |
| AUT-2 | Personal tokens, tied to a person and a team, for the MCP server. | Core | Done |
| ORG-1 | Several organizations per installation, isolated from each other. | Support | Done |
| ORG-2 | The organization admin creates teams and appoints their team leads. | Support | Done |
| ORG-3 | People are added by invitation. | Support | Done |
| ORG-4 | Audit log: who shared what, who changed permissions, what was asked of the AI and which tools were used. | Support | Done |
| EQU-1 | The team is the unit of isolation: it has its members, areas, connections, guides, dashboards and AI cap. | Support | Done |
| EQU-2 | The team lead manages their team's members, areas, connections and AI. There can be more than one team lead. | Support | Done |
| EQU-3 | Roles in the team: team lead, editor and viewer. | Support | Done |
| EQU-4 | Areas within the team: they group people and dashboards. A person can be in several. They do not limit data. | Support | Done |
| EQU-5 | A person can belong to several teams and chooses their active team. Dashboards and data are not mixed. | Support | Done |
| EQU-6 | A consolidation team is a normal team with a connection that reaches the databases of others. | Support | Done. Nothing to build: it follows from the model |
| VIS-3 | Capabilities: view, create, edit and share, distributed across the viewer, editor and team lead roles. | Support | Done |
| AUT-3 | SSO via OIDC (Microsoft 365, Google, Keycloak…) and team assignment from the identity provider. | Later | Done. Per organization, for its email domains: authorization code with PKCE, checked ID tokens, teams by the provider's groups at each sign-in, and optionally single sign-on only (installation admins keep their password) |
| AUT-4 | SAML and two-factor authentication. | Later | Partial. Two-step sign-in with an authenticator app (TOTP) and recovery codes, which an organization can require; SAML is not supported (single sign-on is OpenID Connect) |
| EQU-7 | Sync members from a directory. | Later | Done. SCIM 2.0 (Users, Groups, PATCH, filters) with a token per organization: the directory creates and updates people within the single sign-on's domains, its groups give teams with the same rules, and deactivating someone ends their teams, sessions, tokens and deliveries at once. Guide for Entra ID and Okta: [scim.md](scim.md) |

### 5.10 Extend and connect

| ID | Requirement | Scope | Status |
|---|---|---|---|
| CMP-4 | Plugins: a package adds components without touching the platform. It is installed on the installation and each team enables the ones it uses. | Support | Done |
| CMP-7 | Custom component: when none fits, the AI writes one inside the dashboard, with its own code. The team lead reviews and approves it; from then on it is a plugin the whole team uses. | Later | Done. `propose_component` (pt-x- tags), drawn at once with sample data for the assistant; drafts use it, a lead reviews each version (drawn, settings, code) and pages with it are published only once approved |
| CMP-8 | Plugin development kit: project template, preview and tests. The contract is versioned. | Later | Done. `plugin new`, `plugin check` (draws every example in a headless browser), `plugin preview` and `plugin guide`; manifests name the contract version (`platform`); docs/plugins.md |
| CMP-9 | Plugins can also add connectors, themes and output formats. | Later | Done. A manifest may add `themes` (design tokens, checked as an organization's; an admin adds one to its design systems as a copy), `connectors` (a kind of database by its address scheme, whose SQL follows the read-only checks of one of the platform's dialects; the platform binds the values and holds the answers to the connection's limits) and `formats` (data as another file, next to CSV in downloads, detail lists, share links and deliveries). Connectors and formats are server code, loaded only for the plugins `SERVER_PLUGINS` names. Three ship as examples: `sqlite` (files of `SQLITE_DIR`, read-only, each query in a process ended at its limit), `excel` (.xlsx) and `themes`. `plugin check` loads the server code and tries each format |
| CMP-10 | Community plugin gallery. | Later | Done. A gallery is an index of plugin zips with their fingerprints (the project's own in the repository's `gallery` folder, or any https address in `PLUGIN_GALLERY`). Installation admins install, update and remove from **Administration › Plugins** or the command line; each zip is checked (fingerprint, paths, kinds of file, manifest, clashes) before it goes in `DATA_DIR/plugins`, and loads at the next start, its server code still under `SERVER_PLUGINS`. `plugin pack` makes a plugin's zip and entry; the first plugin of the gallery is `gauge` |
| MCP-2 | **The platform as an MCP client**: each team registers the MCP servers of its applications. | Later | Done: remote servers over Streamable HTTP, with a header key kept encrypted. See docs/apps-mcp.md |
| MCP-3 | The team lead classifies each tool: read, sensitive (can expose secrets or personal data) or action (changes something). What the server declares is only a suggestion. An unclassified tool is not used. | Later | Done, with blocked as a fourth choice |
| MCP-4 | By default only read tools are enabled. Action tools stay blocked. | Later | Done: no tool is used until a lead decides; action tools run only when the person confirms each call (MCP-9) |
| MCP-5 | Per-tool limits and a log of every call. | Later | Done: calls per question and per day; every call logged |
| MCP-6 | What a tool returns is treated as data, never as instructions. | Later | Done |
| MCP-7 | If a server does not respond, the AI says so, states what it could not verify and continues. | Later | Done |
| MCP-8 | With many tools, the AI loads only the ones it needs. | Later | Done: from 15 enabled tools (or about 10,000 tokens of definitions), the applications' tools go deferred behind the API's tool search, with a short list of applications and tool names in the system prompt; the platform's own tools stay loaded. Not with OpenAI-compatible models, which get every tool |
| MCP-9 | New approval if a server's tools change; action tools with human confirmation. | Later | Done: a changed tool is off until a lead approves it again; in the chat, an action runs only when the person confirms the call with its exact arguments, once and within the hour |
| MCP-10 | Per-user authentication against the application; live tiles from a tool. | Later | Done. Live tiles: a dataset reads a read tool as a table ({{app:…}}), and a dashboard on data kept a minute or less reads it again by itself. Each person's account: a lead chooses whether the application sees the team (its key), each person (their own account) or each person with the team's key as fallback; each person connects their account once with the application's OAuth (dynamic registration, PKCE, tokens kept encrypted and refreshed), and every call made for them goes with it: questions, confirmed actions, live tiles (kept apart per person), deliveries |

---

## 6. Where the project stands

Core requirements, by step of the loop:

| Step | Done | Partial | Not started |
|---|---|---|---|
| Start | 3 | 1 | 0 |
| Connect | 10 | 0 | 0 |
| Create | 13 | 0 | 0 |
| Adjust | 6 | 0 | 0 |
| The page | 14 | 0 | 0 |
| Trust | 6 | 0 | 0 |
| Share | 6 | 0 | 0 |
| Sign-in and tokens | 2 | 0 | 0 |
| **Core, total (61)** | **60** | **1** | **0** |

Around the core: the 33 support requirements are done. Of the 38 later requirements, 35 are done (ANA-12, ANA-13, AUT-3, CMP-7, CMP-8, CMP-9, CMP-10, CON-3, CON-4, CON-6, CRE-12, CRE-14, EQU-7, FUE-9, FUE-11, FUE-12, IA-9, IA-10, MCP-2 to MCP-10, SHR-3, SHR-4, SHR-5, TAB-8, TAB-14, TAB-15, TAB-16, TAB-18) and 3 are partly covered (AUT-4, CRE-15, FUE-13); none is left unstarted.

So the loop from creating a report to delivering it is built, and a first report no longer needs a database: a file or the sample data is enough. What is left in the core is the product's name (OSS-1).

The gaps in the core, by step:

- **Start**: the open source basics (OSS-1).
- **Connect**: complete.
- **Create**: complete.
- **Adjust**: complete.
- **The page**: complete.
- **Trust**: complete.
- **Share**: complete.

## 7. What to build next

In this order. Each item closes a gap in the core.

1. **Housekeeping** (VIS-8, CON-7): done.
2. **Share and deliver** (SHR-1, SHR-2): done.
3. **A first report in minutes** (INS-3): done.
4. **Data that anyone has** (FUE-8, FUE-14, INS-4): done.
5. **Open source basics** (OSS-1): license, contribution guide and public repository are done; the name is still the owner's decision.
6. **Components from real reports** (CMP-6): done, with dependent and search filters (TAB-13).

After the core, in the order they are most likely to matter: plugins for connectors, themes and formats (CMP-9, done), and application connectors over MCP (MCP-2 to MCP-10, done).

What has been delivered so far is described in the README: the MCP server and the data layer, the page format with its components and plugins, administration, the Docker installation, the assistant next to the dashboard, the creation wizard, editing by selecting and touching, version history, the analysis assistant, guides, certified datasets, the audit log, the regional and currency settings, the controls to edit a component by hand, the design systems, the assistant looking at the dashboard, single sign-on, the team's own components, the plugin kit, alerts with reconciliation checks, embedding in other sites, scheduled investigations, two-step sign-in, and investigations shared with the team.

## 8. The model

```
Installation ─ installation admin
└─ Organization ─ organization admin · AI key
   ├─ Team A ─ team lead
   │  ├─ Connections (its databases) · Guides · AI cap · Currency, time zone and format
   │  ├─ Area 1 ─ people and dashboards
   │  └─ Area 2 ─ people and dashboards
   ├─ Team B ─ team lead
   └─ Consolidation team (its connection sees the databases of several teams)
```

| Role | Where | What they can do |
|---|---|---|
| Installation admin | Installation | Create organizations and appoint their admin |
| Organization admin | Organization | Create teams, appoint team leads, configure the AI key and the caps, view the audit log |
| Team lead | Team | Manage members, areas, connections, guides and the team's regional settings; certify datasets |
| Editor | Team | Create, edit and publish dashboards in their team |
| Viewer | Team | View dashboards, filter, ask the assistant and create private dashboards from saved datasets |

Model rules:

- **The team is the boundary.** Nothing from one team is visible from another, except what is explicitly shared.
- **A team's data is the databases of its connections.** What the connection's credential cannot reach does not exist for that team or for its AI.
- **Active team.** Someone who belongs to several teams chooses which one they work in. Dashboards and data are never mixed.
- **Areas organize, they do not isolate data.** They group people and dashboards within the team.
- **Consolidation is just another team.** To see data from several teams at once, a team is created with a connection that reaches them.
- **The structure is there when it is needed, not before.** A person installing alone gets one organization and one team made for them (INS-3) and never has to think about the rest.

Example: an organization with a team per country, each with its Sales and Operations areas, its own connection and its own currency and time zone, and a Management team whose connection sees the databases of all of them.

## 9. Design principles

- **P1. The dashboard is a live page**: block-based HTML written by the AI. The platform stores it as text, validates it, versions it and renders it.
- **P2. Numbers are not typed by hand**: every figure is a link to a data point. That is why every element knows where it comes from and the dashboard updates itself.
- **P3. No user text goes into a query**: filters as typed parameters, executed on the server.
- **P4. The AI acts with the permissions of whoever uses it** and within their active team. It does not see credentials.
- **P5. Isolation is guaranteed by something that cannot be bypassed**: the credential of each team's connection.
- **P6. Every change is a version**: draft and published kept separate.
- **P7. The assistant separates facts from hypotheses**: every figure links to its source and whatever could not be verified is stated.
- **P8. Connected applications are not touched**: by default the AI only uses read tools.
- **P9. A single operations layer** for the interface, the chat and the MCP server: whatever a person can do, the AI can do, with the same permissions.
- **P10. Simple installation**: one `docker compose up`.
- **P11. The AI changes fragments, not the whole dashboard**: it receives and returns only the selection; the rest is not touched.
- **P12. What the AI writes does not run with anyone's permissions**: the page is rendered in isolation and only receives the data the platform gives it.
- **P13. Components are extended without touching the platform**: the platform's components and a plugin's components meet the same contract.
- **P14. Nothing of one business is built in** (new): currency, time zone, language, how periods compare and the business rules are settings, guides or datasets of each installation. Examples use neutral cases.
- **P15. Amounts in different currencies are never added up** (new): the platform shows each one apart or says they are mixed.

## 10. Non-functional requirements

| ID | Requirement | Status |
|---|---|---|
| NF-1 | **Deployment**: Docker Compose with the minimum number of services. No cloud dependencies. | Done |
| NF-2 | **Isolation** by organization and by team from the data model up, with automated tests. | Done |
| NF-3 | **Security**: encrypted secrets; queries only on the server; least privilege for tools; limits on request size and on answers running at once. | Done |
| NF-4 | **Performance**: a dashboard with a warm cache loads in under 2 s. | Done. Measured on a real ClickHouse dashboard with eight blocks and two tabs: about 0.4 s from opening it to drawn with a warm cache (5 s cold, its queries running), 11 to 14 ms for its data request. The end-to-end tests fail if the sample dashboard takes 2 s or more with a warm cache |
| NF-5 | **Reliability**: a connection that is down does not bring down the rest. | Done. A data source that fails shows its error in its own blocks. Each connection has its own limit of queries at once and a short queue whose wait is bounded by the connection's time limit; a ClickHouse database that stops answering is said at once to further queries for about one time limit (5 to 15 s), then tried again. Load-tested through the real ClickHouse connector with 80 views at once on a stuck and a refusing database: dashboards on a healthy one kept a 95th percentile of 77 ms (2 ms from the cache), the server's health answered within 4 ms, no view waited past its time limit (5.1 s at most with a 3 s limit), and the stuck one worked again once its database did. Before the bounded wait, the queue made views wait one time limit after another (over a minute) |
| NF-6 | **Languages**: translatable interface; Spanish and English from the start. | Done |
| NF-7 | **Accessibility**: contrast, keyboard, color-blind-safe palettes. | Done. Checked palettes and accents, visible focus, phone layout; an automated WCAG 2.1 AA audit (axe) of the main pages in both themes, on desktop and phone widths, the dashboard's frame included, found and fixed: the tab bar's close buttons inside the tab list, buttons whose name did not hold their visible text (search, the person), row levels on a plain table, a page without a main heading. The end-to-end tests run the audit on eight pages in both themes and fail on any violation |
| NF-8 | **Observability**: logs and metrics for queries, tools and AI calls. | Done. Query log, audit log and AI spending per team; `/metrics` in Prometheus' text format, for a scraper with `METRICS_TOKEN`: HTTP requests and their time by part of the platform, queries on the teams' connections and their time, the dashboard cache, the assistant's calls, tokens and cost, emails sent and refused, rows the housekeeping deleted, and the database, sessions and running answers at the moment |
| NF-9 | **Extensibility**: connectors, components, themes and formats as documented plugins. | Done. Components, themes, connectors and download formats, in docs/plugins.md, with the kit to check them |
| NF-10 | **AI cost**: cap per team, budget per question, progressive loading of guides and tools. | Done |
| NF-11 | **Privacy**: questions and use of personal data are logged; configurable retention. | Done. Questions are logged; an organization admin chooses how long assistant conversations (with their evidence, files and ratings), the query log and the activity log are kept, and the hourly housekeeping deletes what is older (never an answer being written; spending is kept without what was asked); keeping less is confirmed first, and every change is in the activity log |
| NF-12 | Open source **license** and contribution guide. | Moved to OSS-1 |

## 11. Technology

| Piece | Choice | Why |
|---|---|---|
| Language | TypeScript in the interface and on the server | A single language; the template is defined once and serves to validate, render and describe it to the AI |
| Interface | React | The broadest ecosystem of components and contributors |
| Charts | Apache ECharts | Covers everything from bars to heat maps, sankey and timelines |
| Server | Node, a single process for the API and the MCP server | Minimal installation |
| Metadata | PostgreSQL (embedded for development) | Organizations, teams, dashboards, versions and audit log |
| Dashboard format | Live page: block-based HTML with data links, loops and rules | The AI writes HTML better than any custom format, and the look is not limited to a catalog |
| Rendering and isolation | Sandboxed frame with no access to the session and with a strict content policy; message bridge for data and selection | The HTML is written by an AI or comes from outside: it must not be able to touch the platform |
| Editing | Every rendered element knows its source node and its data; changes are applied to that node | Makes it possible to select, show the source and have the AI change only a fragment |
| Validation | Allowlist of tags, attributes and styles; Zod schemas for datasets and operations | That is where what the AI sees comes from |
| Components and plugins | Native browser tags (custom elements) registered inside the isolated page; each plugin is a package with its manifest | The AI uses a component like just another HTML tag, and adding one does not require touching the platform |
| AI | Official Claude SDK and official MCP SDK for TypeScript | First-hand support |
| Agent engine | Own loop over the Messages API | The connections are on the private network of whoever installs it |
| Packaging | Docker Compose: application and PostgreSQL | The minimum to start |

**Alternatives considered for the dashboard format**

| Alternative | What it offers | Why it is not the base |
|---|---|---|
| Specification with a closed catalog of components (how Metabase or Superset work) | Easy to validate | Only what the catalog includes exists. The idea of components is kept, but open: plugins, free HTML around them and custom components |
| Free code per dashboard (what a chat generates today) | Total freedom | Every change rewrites everything, it cannot be edited by hand and you do not know where each figure comes from. It is kept as the custom component (CMP-7) |
| Generic visual editor (GrapesJS, Puck) | Very polished drag and drop | It does not understand data or fragment-level AI changes. The idea is taken, not the base |
| Internal app platforms (ToolJet, Appsmith, Budibase) | Connectors and permissions | Generic, closed components |

Open source projects to learn from: open-artifacts (publishing pages with teams, sharing, MCP and isolation; same technology; MIT license), Onlook (linking each rendered element to its source) and open-codesign (asking for a change to a region).

## 12. Decisions made

| Topic | Decision |
|---|---|
| The one job | Create reports and dashboards from your own data by asking an AI assistant |
| Second function | Ask the data questions; the assistant investigates and shows its evidence |
| Deployment | Open source, self-hosted with Docker |
| Generic | Nothing of one company, sector or database layout in the code or the repository |
| Dashboard format | A live page: block-based HTML with data links, written by the AI, validated and rendered in isolation. In use since the first delivery |
| How it is created | Step-by-step wizard (how to start, data, look and format) that ends in a draft made by the AI |
| Starting points | Describe it, attach a report you already receive, a template, or explore the data |
| AI's first step | A plan in plain words to correct, then a quick draft with its assumptions in view |
| How it is edited | By talking to the AI and touching the dashboard: you select anything to change it or ask about it, and drag to reorder |
| Reference experience | Ask, see, adjust and share, with drag and drop. With its own look |
| Publishing | Reports are published on the platform itself, not on external services |
| Existing reports | Not uploaded or migrated: they are rebuilt with the platform, reading the data directly |
| Formats | Panel, visual analysis, scrolling story and animated summary |
| Components | A catalog that grows with real reports, extensible with plugins |
| Money | Any currency, and many on one page; amounts in different currencies are never added up |
| Regional settings | Each team sets its currency, time zone and number and date format; the installation gives the defaults |
| Comparing periods | Each date filter chooses the earlier period it compares with |
| Organizations | Created by the installation admin. No open sign-up |
| Segmentation | Teams with areas (two levels) |
| What separates one team from another | The data, the connections, the dashboards and the AI |
| Data split | By database, through the credential of each team's connection |
| Areas | Organize people and dashboards. The data belongs to the team |
| Several teams | A person can be in several and works in one at a time |
| Administration | Each team lead manages their team's members, areas, connections and AI |
| Data from several teams | One more team (for example, management) with its own connection |
| AI knowledge | Guides per team and automatic schema reading |
| AI key | The organization's, with a spending cap per team |
| MCP | The platform is an MCP server today; connecting to the MCP servers of business applications comes later |
| Sources | ClickHouse today; files next; MySQL/MariaDB and PostgreSQL later |
| Technology | TypeScript end to end (section 11) |

## 13. To confirm and to decide

Proposals of this draft, for the owner to confirm:

1. **Sharing outside the team is core** (SHR-1, SHR-2). It opens a door in a system that was closed: links are created one by one, can be revoked, expire, are logged, and an organization can turn them off.
2. **Application connectors over MCP wait** until the core has no gaps (MCP-2 to MCP-10). An earlier decision had them in the first version.
3. **A person installing alone gets an organization and a team made for them** (INS-3), instead of creating them by hand.
4. **Files come before more databases** (FUE-14 before FUE-9), because everyone has a spreadsheet and demo data can use the same path.

Assumptions kept from earlier drafts:

5. **Closed system**: a team sees nothing from another except what is shared.
6. **Any member can create private dashboards**; publishing for the team requires being an editor.
7. **On a dashboard shared with the data**, the receiving team can filter and export, but not edit it or ask the AI about that data.
8. **Roles are per team**, not per area.

Open decisions:

9. Project name.
10. License: decided, AGPL-3.0-or-later. Fully open source; whoever offers a changed version as a network service must share its source. The owner may add commercial terms or a hosted service later.
11. Who else will contribute. The repository is public on GitHub; the name is provisional.
12. The word for the thing people make. The interface says "dashboard"; people who receive them say "report". Either keep "dashboard" for all of them, or call the visual analysis format a "report".

## 14. Risks

| Risk | Mitigation |
|---|---|
| Isolation depends on each team using a properly restricted credential | The platform shows which databases each credential reaches and warns if there are more than those chosen; documentation on how to create the user |
| The look of what the AI generates does not reach that of a hand-made dashboard | The AI writes free HTML and styles; formats, accents and density; later, the screenshot for the AI and design systems |
| The HTML the AI writes tries to run code or read the session | The page is rendered in isolation with no access to the session; the template does not allow code and component code runs inside that isolation; what the AI returns is rebuilt with allowlists |
| A component is missing for some report | The catalog grows with real cases; plugins; later, the custom component written by the AI |
| A faulty or malicious plugin | It runs inside the isolated page and only receives its data; the admin installs it and each team enables its own; the contract is versioned |
| The assistant gives a plausible but false explanation | Guides, linked evidence, confidence level, "what could not be verified", the plan before building and the assumptions next to the draft |
| A shared link reaches someone it should not | Links are created one by one for a published version, expire, can be revoked and ask for a password; every use is logged; an organization can turn the feature off |
| Amounts in different currencies get mixed | The platform never adds them up: totals and charts say the currencies are mixed |
| Queries that overload a production database | Limits per connection, cancellation, budget per question |
| Unpredictable AI cost | Cap per team and budget per question |
| The project grows around one company's needs again | Scope and status per requirement in this document; nothing enters "Core" unless a person with different data and a different business would miss it |
