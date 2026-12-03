# Open source dashboard and AI analysis platform — Requirements (draft 5)

Date: 2026-12-03. Status: draft with the decisions made so far. Project name: to be decided.


**Changes since draft 4**

- Existing reports **are not uploaded or migrated**: they are rebuilt with the platform itself, reading the data directly. That is the test of the first delivery.
- **Build order**: first the MCP server, then the structure and the components, and finally a real dashboard made with the platform (section 8).
- **Many more components**, extensible with **plugins** (section 5.8). New components are written by the AI and approved by the team lead.
- When creating a dashboard you choose **where the data comes from** (a connection or a file), the **design system** and the **format** (sections 5.6 and 5.7).
- It is still pending confirmation that the dashboard is a live page (assumption 6). Demo: https://claude.ai/artifact/LUT91iwLKwForEqUn6fNBB

Priorities: **D1** (first delivery), **Initial** (rest of the initial scope, deliveries 2 and 3), **Next**, **Complementary**.

---

## 1. Decisions made

| Topic | Decision |
|---|---|
| Main functions | Build custom dashboards and ask the data questions with AI |
| Initial scope | Teams and permissions, dashboards, information sources and AI queries. Everything else is complementary |
| Deployment | Open source, self-hosted with Docker |
| Organizations | Created by the installation admin. No open sign-up |
| Segmentation | Teams with areas (two levels) |
| What separates one team from another | The data, the connections, the dashboards and the AI |
| Data split | By database |
| Areas | Organize people and dashboards. The data belongs to the team |
| Several teams | A person can be in several and works in one at a time |
| Administration | Each team lead manages their team's members, areas, connections and AI |
| Data from several teams | One more team (for example, management) with its own connection |
| Sharing between teams | Whoever shares chooses: with the dashboard's data or as a template |
| Dashboard creation | By asking an AI |
| Publishing | Dashboards and reports are published on the platform itself, not on external services |
| Existing reports | Not uploaded or migrated: they are rebuilt with the platform, reading the data directly |
| Build order | MCP server, then structure and components, and finally a real dashboard made with the platform |
| Components | A broad catalog, extensible with plugins |
| New components | Written by the AI inside the dashboard; the team lead approves them and they become a plugin |
| When creating a dashboard you choose | Where the data comes from (connection or file), the design system and the format |
| Formats | Panel, visual analysis, scrolling story and short animated summary |
| First real dashboard | One that already exists and has verified numbers (see the example case) |
| How it is created | Step-by-step wizard (how to start, data, look and format) that ends in a draft made by the AI |
| Starting points | Describe it, upload a report you already receive, a template, or explore the data |
| AI's first step | A quick draft with its assumptions in view; then it is refined |
| How it is edited | By talking to the AI and touching the dashboard: you select anything to change it or ask about it, and drag to reorder |
| Reference experience | Claude's artifacts (ask, see, adjust and share) and Canva (drag). With its own look |
| AI knowledge | Skills per team and automatic schema reading |
| AI key | The organization's, with a spending cap per team |
| Questions about people | Any member with access to that data can ask them |
| MCP | In both directions from the first version |
| Initial sources | ClickHouse and MySQL |
| Technology | TypeScript end to end (section 7) |
| First delivery | Minimal end-to-end flow (section 8) |

## 2. Vision

A platform with two functions that reinforce each other:

1. **Build custom dashboards.** Anyone turns the information they receive today in reports into dashboards with indicators, charts and filters, by asking an AI.
2. **Ask the data.** The person talks with the system to understand what they see. Faced with a "why…?", the assistant investigates the team's sources, presents what it finds with its data and says what information is missing to reach a conclusion.

## 3. The model

```
Installation ─ installation admin
└─ Organization ─ organization admin · AI key
   ├─ Team A ─ team lead
   │  ├─ Connections (its databases) · MCP connectors · Skills · AI cap
   │  ├─ Area 1 ─ people and dashboards
   │  └─ Area 2 ─ people and dashboards
   ├─ Team B ─ team lead
   └─ Consolidation team (its connection sees the databases of several teams)
```

| Role | Where | What they can do |
|---|---|---|
| Installation admin | Installation | Create organizations and appoint their admin |
| Organization admin | Organization | Create teams, appoint team leads, configure the AI key and the caps, view the audit log |
| Team lead | Team | Manage members, areas, connections, MCP connectors and skills; share with other teams |
| Editor | Team | Create, edit and publish dashboards in their area or in their team |
| Viewer | Team | View dashboards, filter and ask the assistant |

Model rules:

- **The team is the boundary.** Nothing from one team is visible from another, except what is explicitly shared.
- **A team's data is the databases of its connections.** What the connection's credential cannot reach does not exist for that team or for its AI.
- **Active team.** Someone who belongs to several teams chooses which one they work in. Dashboards and data are never mixed.
- **Areas organize, they do not isolate data.** They group people and dashboards within the team.
- **Consolidation is just another team.** To see data from several teams at once, a team is created with a connection that reaches them.

Example: an organization with the teams Spain and Colombia, each with its Marketing and Operations areas and its own ClickHouse connection, and a Management team whose connection sees the databases of both.

## 4. Design principles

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

---

## 5. Functional requirements

### 5.1 Installation, organizations and access

| ID | Requirement | Priority |
|---|---|---|
| INS-1 | Installation with Docker Compose. On first start the installation admin is created. | D1 |
| INS-2 | Only the installation admin creates organizations and appoints their admin. No open sign-up. | D1 |
| ORG-1 | Several organizations per installation, isolated from each other. | D1 |
| ORG-2 | The organization admin creates teams and appoints their team leads. | D1 |
| ORG-3 | People are added by invitation. | D1 |
| AUT-1 | Sign-in with username and password, with recovery. | D1 |
| AUT-2 | Personal tokens, tied to a person and a team, for the MCP server. | D1 |
| ORG-4 | Audit log: who shared what, who changed permissions, what was asked of the AI and which tools were used. | Initial |
| AUT-3 | SSO via OIDC (Microsoft 365, Google, Keycloak…) and team assignment from the identity provider. | Next |
| AUT-4 | SAML and two-factor authentication. | Complementary |

### 5.2 Teams and areas

| ID | Requirement | Priority |
|---|---|---|
| EQU-1 | The team is the unit of isolation: it has its members, areas, connections, MCP connectors, skills, dashboards and AI cap. | D1 |
| EQU-2 | The team lead manages their team's members, areas, connections and AI. There can be more than one team lead. | D1 |
| EQU-3 | Roles in the team: team lead, editor and viewer. | D1 |
| EQU-4 | Areas within the team: they group people and dashboards. A person can be in several. They do not limit data. | D1 |
| EQU-5 | A person can belong to several teams and chooses their active team. Dashboards and data are not mixed. | D1 |
| EQU-6 | A consolidation team is a normal team with a connection that reaches the databases of others. | D1 |
| EQU-7 | Sync members from a directory. | Next |

### 5.3 Dashboard visibility and permissions

| ID | Requirement | Priority |
|---|---|---|
| VIS-1 | **Private** dashboard (only its author) or **team** dashboard (all members). | D1 |
| VIS-2 | **Area** dashboard (only the area's members). | Initial |
| VIS-3 | Capabilities: view, create, edit and share, distributed across the viewer, editor and team lead roles. | D1 |
| VIS-4 | Per-dashboard permissions that restrict or extend those of the role. | Initial |
| VIS-5 | **Share with another team.** Whoever shares chooses: "with this dashboard's data" (the other team sees the same as the author, only in that dashboard) or "as a template" (the other team receives a copy and connects it to its own databases). | Initial |
| VIS-6 | Sharing with the data requires share permission, is logged and can be revoked. | Initial |
| VIS-7 | "My dashboards", "My team's" and "Shared with me" views, with search. | D1 |
| VIS-8 | Duplicate, move between areas, archive and restore. | Initial |

### 5.4 Database connections

| ID | Requirement | Priority |
|---|---|---|
| FUE-1 | Each team registers its own connections. There are no shared organization-wide connections. | D1 |
| FUE-2 | ClickHouse connector. | D1 |
| FUE-3 | When registering a connection, the platform lists the databases the credential reaches and the team lead chooses which ones the team uses. | D1 |
| FUE-4 | Isolation comes from the credential: one database user per team, with access only to its databases. The platform warns if the credential reaches more databases than those chosen. | D1 |
| FUE-5 | Encrypted credentials; never visible to the AI or to the browser. | D1 |
| FUE-6 | Read-only, with limits on time, rows and concurrent queries, and cancellation. | D1 |
| FUE-7 | Automatic schema reading: tables, columns, types, comments and sample values. | D1 |
| FUE-8 | Connectors as add-ons with a common interface. | D1 |
| FUE-9 | MySQL/MariaDB connector. | Initial |
| FUE-10 | Status and freshness of each connection. | Initial |
| FUE-11 | Tunnel or agent for databases on another network. | Next |
| FUE-12 | Finer split: by table or by rows. | Complementary |
| FUE-13 | More connectors and scheduled extracts. | Complementary |
| FUE-14 | Import a file (CSV, Excel or JSON) as a team data source. It becomes one more table for datasets. | Initial |

### 5.5 Datasets

| ID | Requirement | Priority |
|---|---|---|
| CON-1 | Dataset = SQL + typed parameters + output columns inferred when it runs. It belongs to a team and to a connection. | D1 |
| CON-2 | Parameters bound safely; never string concatenation. | D1 |
| CON-3 | Result cache per dataset and parameters, with configurable expiry. | Initial |
| CON-4 | A dataset can be based on another, so rules are not repeated. | Initial |
| CON-5 | Datasets certified by the team lead; the AI prefers them over writing new SQL. | Initial |
| CON-6 | Run history and combining results from several connections. | Next |

### 5.6 Create and edit a dashboard

Screen sketches: https://claude.ai/artifact/XqkGC5gLsG6PkoPhs97ciZ

Editor demo (select, change, ask and drag): https://claude.ai/artifact/LUT91iwLKwForEqUn6fNBB

| ID | Requirement | Priority |
|---|---|---|
| CRE-1 | Creating a dashboard is a step-by-step wizard that ends in a draft made by the AI: how to start, where the data comes from, look and format. | Initial |
| CRE-2 | Four starting points: describe it in words, upload a report you already receive (Excel, PDF or image) for the AI to rebuild, start from a template, or explore the team's data with proposals from the AI. | Initial |
| CRE-3 | Data step: you choose a team connection or import a file (FUE-14). The AI explains in plain language where the data will come from, what it will count, which filters it will add and what it did not find. The person corrects it before creating. The query is only shown if requested. | Initial |
| CRE-4 | Look and format step: you choose a design system (TAB-16) and a format (TAB-17); then, if needed, accent color and density. | Initial |
| CRE-5 | The AI delivers a quick draft and leaves the assumptions it made in view. | Initial |
| CRE-6 | Edit by talking: conversation next to the dashboard; whatever changes is marked as new. | Initial |
| CRE-7 | Select any element of the dashboard: a block, a figure, a bar, a cell or a text. | Initial |
| CRE-8 | The selection shows where it comes from: source data, row, field, freshness and, if requested, the query. | Initial |
| CRE-9 | Ask the AI for a change to the selection. The AI receives and returns only that fragment. | Initial |
| CRE-10 | Ask about the selection: opens the analysis assistant with that data point and its context (ANA-1). | Initial |
| CRE-11 | Edit by touching, without AI: type over a text; move, widen, duplicate or remove blocks by dragging. | Initial |
| CRE-12 | Value-based rules (highlight, show or hide) that are requested in words and stored in the page. | Initial |
| CRE-13 | Undo and redo any change, manual or by the AI. | Initial |
| CRE-14 | Imitate a reference: copy the style of an image or of another dashboard. | Next |
| CRE-15 | Comments on an element and simultaneous editing by several people. | Next |

### 5.7 Dashboards: format, publishing and viewing

| ID | Requirement | Priority |
|---|---|---|
| TAB-1 | The dashboard is a live page: HTML organized in blocks, with components (section 5.8) and a small, public template language: formatted data links, loops over rows and conditional rules. The template contains no code. | D1 |
| TAB-2 | Validation on save: only allowed tags, components, attributes and styles. An invalid dashboard is not saved and the error explains how to fix it. | D1 |
| TAB-3 | The page is rendered isolated from the rest of the platform (another origin, no access to the session). It only receives the data from its datasets, with the permissions of whoever is viewing it. | D1 |
| TAB-4 | Responsive grid layout; light and dark theme. | D1 |
| TAB-5 | Date filter with shortcuts. | D1 |
| TAB-6 | Draft and published version kept separate. | D1 |
| TAB-7 | List and search filters; the filter state is kept in the link. | Initial |
| TAB-8 | "How to read this dashboard" note and a description per block. | Initial |
| TAB-9 | Regional formats and time zone per organization, team and dashboard. | Initial |
| TAB-10 | Data freshness indicator. | Initial |
| TAB-11 | CSV of any table or chart. | Initial |
| TAB-12 | Version history with author, comparison and rollback. | Initial |
| TAB-13 | Dependent filters, comparison with the previous period, row detail. | Next |
| TAB-14 | Templates and dashboard gallery. | Complementary |
| TAB-15 | Publish a ready-made page from outside the platform, with its own code, that runs isolated. | Complementary |
| TAB-16 | Design systems: the organization defines its own (colors, fonts and component styles) and each team chooses the default one. A dashboard can switch design system without being rebuilt. | Initial |
| TAB-17 | Formats: besides the panel, the visual analysis (a narrated document with charts and conclusions). | Initial |
| TAB-18 | More formats: scrolling story and short animated summary. | Next |

### 5.8 Components and plugins

A component is a piece placed on a dashboard: a figure, a chart, a table, a filter. A plugin is a package that adds components.

| ID | Requirement | Priority |
|---|---|---|
| CMP-1 | Public component contract: name, description for the AI, properties, expected data, code that renders it and controls to edit it. The platform's components use the same contract as a plugin's. | D1 |
| CMP-2 | Basic components: key figure, lines, bars, table and text. | D1 |
| CMP-3 | The AI queries over MCP which components the team has, with their description, properties and an example, and uses only those. | D1 |
| CMP-4 | Plugins: a package adds components without touching the platform. It is installed on the installation and each team enables the ones it uses. | D1 |
| CMP-5 | A component's code runs inside the isolated page: it receives its properties and its data, and nothing else. | D1 |
| CMP-6 | Broad catalog by family (next table): whatever is needed to rebuild real reports. | Initial |
| CMP-7 | Custom component: when none fits, the AI writes one inside the dashboard, with its own code. The team lead reviews and approves it; from then on it is a plugin the whole team uses. | Initial |
| CMP-8 | Plugin development kit: project template, preview and tests. The contract is versioned. | Initial |
| CMP-9 | Plugins can also add connectors, themes and output formats. | Next |
| CMP-10 | Community plugin gallery. | Complementary |

Catalog families (CMP-6):

| Family | Components |
|---|---|
| Figures | Key figure, figure with comparison, progress toward a goal, sparkline |
| Trend | Lines, areas, bars, stacked bars, combo |
| Comparison and breakdown | Horizontal bars, ranking, 100% stacked, treemap |
| Flow | Funnel, flow between stages |
| Relationship and distribution | Scatter, histogram, heat map |
| Tables | Table with sorting and search, pivot table with subtotals, table with bars and traffic lights |
| Time and people | Calendar, per-person timeline, profile card |
| Structure | Tabs, accordion, card, note, divider |
| Filters | Dates, list, search |
| Maps | Region map |

### 5.9 AI for building dashboards

| ID | Requirement | Priority |
|---|---|---|
| IA-1 | Operations for the AI: explore the schema, run read queries with a limit, create and edit datasets, create the dashboard page and edit it by fragments, and validate without saving. | D1 |
| IA-2 | The AI works with the person's permissions and within their active team. | D1 |
| IA-3 | The AI only writes to drafts; publishing and sharing are decided by a person. | D1 |
| IA-4 | Errors that teach: the message explains the contract and how to fix it. | D1 |
| IA-5 | The content of the data is treated as data, never as instructions. | D1 |
| IA-6 | Chat inside the platform to create and modify dashboards. | Initial |
| IA-7 | Organization AI key; spending cap per team; each team sees its usage. | Initial |
| IA-8 | Skills per team (Agent Skills format), with progressive loading. | Initial |
| IA-9 | The AI sees a screenshot of the dashboard to fix the design. | Initial |
| IA-10 | Other model providers. | Complementary |

### 5.10 Analysis assistant

| ID | Requirement | Priority |
|---|---|---|
| ANA-1 | Conversation about the team's data, from the menu or from a dashboard. | Initial |
| ANA-2 | Multi-step investigation: proposes possible explanations, queries the team's sources and tools, and confirms or rules out each one. | Initial |
| ANA-3 | Investigation guides (skills): for each type of question, what to check, in what order and how to interpret it. | Initial |
| ANA-4 | Answer format: conclusion; findings with their evidence; ruled-out explanations; what could not be verified and what information is missing; next step. | Initial |
| ANA-5 | Every figure links to the query or tool that produced it. | Initial |
| ANA-6 | Tables and charts inside the answer, with the same components as dashboards. | Initial |
| ANA-7 | Pin a chart or a table from the answer to a dashboard. | Initial |
| ANA-8 | Confidence level per finding: confirmed, likely or inconclusive. | Initial |
| ANA-9 | Ask for clarification when the question is ambiguous (whose, which period). | Initial |
| ANA-10 | Read-only, with a budget of steps, time and cost per question. | Initial |
| ANA-11 | Conversation history per person, private by default. Questions are recorded in the audit log. | Initial |
| ANA-12 | Workspace to cross-reference results, share an investigation, rate answers, reference questions. | Next |
| ANA-13 | Scheduled investigations and alerts. | Complementary |

### 5.11 MCP in both directions

| ID | Requirement | Priority |
|---|---|---|
| MCP-1 | **The platform as an MCP server**: the IA-1 operations available from Claude Code or Claude Desktop, with the token of a person and a team. | D1 |
| MCP-2 | **The platform as an MCP client**: each team registers the MCP servers of its applications. | Initial |
| MCP-3 | The team lead classifies each tool: read, sensitive (can expose secrets or personal data) or action (changes something). What the server declares is only a suggestion. An unclassified tool is not used. | Initial |
| MCP-4 | By default only read tools are enabled. Action tools stay blocked. | Initial |
| MCP-5 | Per-tool limits and a log of every call. | Initial |
| MCP-6 | What a tool returns is treated as data, never as instructions. | Initial |
| MCP-7 | If a server does not respond, the AI says so, states what it could not verify and continues. | Initial |
| MCP-8 | With many tools, the AI loads only the ones it needs. | Initial |
| MCP-9 | New approval if a server's tools change; action tools with human confirmation. | Next |
| MCP-10 | Per-user authentication against the application; live tiles from a tool. | Complementary |

### 5.12 Complementary

Scheduled sends, alerts and reconciliation checks, export to Excel and PDF, manual data, public links and embedding, git sync.

---

## 6. Non-functional requirements

| ID | Requirement |
|---|---|
| NF-1 | **Deployment**: Docker Compose with the minimum number of services. No cloud dependencies. |
| NF-2 | **Isolation** by organization and by team from the data model up, with automated tests. |
| NF-3 | **Security**: encrypted secrets; queries only on the server; least privilege for tools. |
| NF-4 | **Performance**: a dashboard with a warm cache loads in under 2 s. |
| NF-5 | **Reliability**: a connection or an MCP server that is down does not bring down the rest. |
| NF-6 | **Languages**: translatable interface; Spanish and English from the start. |
| NF-7 | **Accessibility**: contrast, keyboard, color-blind-safe palettes. |
| NF-8 | **Observability**: logs and metrics for queries, tools and AI calls. |
| NF-9 | **Extensibility**: connectors, components, themes and formats as documented plugins. |
| NF-10 | **AI cost**: cap per team, budget per question, progressive loading of skills and tools. |
| NF-11 | **Privacy**: questions and use of personal data are logged; configurable retention. |
| NF-12 | Open source **license** and contribution guide from day one. |

## 7. Technology

Chosen by delegation. It is validated in the first delivery.

| Piece | Choice | Why |
|---|---|---|
| Language | TypeScript in the interface and on the server | A single language; the template is defined once and serves to validate, render and describe it to the AI |
| Interface | React | The broadest ecosystem of components and contributors |
| Charts | Apache ECharts | Covers everything from bars to heat maps, sankey and timelines |
| Server | Node, a single process for the API and the MCP server | Minimal installation |
| Metadata | PostgreSQL | Organizations, teams, dashboards, versions and audit log |
| Dashboard format | Live page: block-based HTML with data links, loops and rules | The AI writes HTML better than any custom format, and the look is not limited to a catalog |
| Rendering and isolation | Isolated frame on another origin, with no access to the session and with a strict content policy; message bridge for data and selection | The HTML is written by an AI or comes from outside: it must not be able to touch the platform |
| Editing | Every rendered element knows its source node and its data; changes are applied to that node | Makes it possible to select, show the source and have the AI change only a fragment |
| Validation | Allowlist of tags, attributes and styles; Zod schemas for datasets and operations | That is where what the AI sees comes from |
| Components and plugins | Native browser tags (custom elements) registered inside the isolated page; each plugin is a package with its manifest | The AI uses a component like just another HTML tag, and adding one does not require touching the platform |
| AI | Official Claude SDK and official MCP SDK for TypeScript | First-hand support |
| Agent engine | Own loop over the Messages API, with an interface to be able to use Managed Agents | The connections and the applications are on the private network of whoever installs it. Not needed until delivery 2 |
| Packaging | Docker Compose: application and PostgreSQL | The minimum to start |

**Alternatives considered for the dashboard format**

| Alternative | What it offers | Why it is not the base |
|---|---|---|
| Specification with a closed catalog of components (draft 3; this is how Metabase or Superset work) | Easy to validate | Only what the catalog includes exists. The idea of components is kept, but open: plugins, free HTML around them and custom components |
| Free code per dashboard (what a chat generates today) | Total freedom | Every change rewrites everything, it cannot be edited by hand and you do not know where each figure comes from. It is kept as the custom component (CMP-7) |
| Generic visual editor (GrapesJS, Puck) | Very polished drag and drop | It does not understand data or fragment-level AI changes. The idea is taken, not the base |
| Internal app platforms (ToolJet, Appsmith, Budibase) | Connectors and permissions | Generic, closed components |

Open source projects to learn from: open-artifacts (publishing pages with teams, sharing, MCP and isolation; same technology; MIT license), Onlook (linking each rendered element to its source) and open-codesign (asking for a change to a region).

## 8. Deliveries

### Delivery 1: minimal end-to-end flow

It is built in this order:

1. **MCP server and data.** ClickHouse connection per team, schema reading, read queries with limits and datasets. With this, Claude can already explore and query the team's data.
2. **Structure and components.** Organizations, teams, areas and permissions; the dashboard format, the basic components, the plugin contract and the web viewer. The data model includes organization and team from day one, even though their screens arrive in this step.
3. **A real dashboard made with the platform.** One of the reports that exist today is rebuilt, by asking the AI over MCP and reading the data directly. The previous report is not uploaded or migrated. Whatever is missing becomes new components.

What can be tested at the end:

1. `docker compose up` leaves the platform ready and the installation admin is created.
2. The installation admin creates an organization and its admin.
3. The organization admin creates two teams and appoints their team leads.
4. Each team lead invites a member, creates an area and registers a ClickHouse connection, choosing its databases.
5. An editor connects Claude to the platform's MCP server with their token and asks for a dashboard. The AI explores the schema, creates the datasets, writes the page with the team's components and validates it.
6. The editor opens the dashboard on the web, uses the date filter and publishes it for their team. A viewer on the team sees it.
7. Isolation verified: a member of team A does not see dashboards, connections or data from team B; someone in both switches active team and sees each thing separately; one team's token does not reach the other.
8. A component added as a plugin appears among the ones the AI sees and is used in a dashboard, without touching the platform.
9. A real report that exists today is rebuilt on the platform, with the same numbers and reading the data directly.

### Delivery 2: the AI inside the platform

Step-by-step creation wizard and editor (section 5.6): select, see where it comes from, ask for a change or ask a question, type over, drag blocks, rules and undo. Analysis assistant with evidence and guides, organization key with a cap per team, skills per team, dashboard screenshot, cache, custom components, broad catalog of components and filters. Design systems, file import and visual analysis format.

### Delivery 3: applications and collaboration

MCP connectors per team with tool classification, MySQL, sharing between teams, area dashboards and per-dashboard permissions, version history and audit log.

With delivery 3 the initial scope is complete.

## 9. Assumptions to confirm

1. **Closed system**: a team sees nothing from another except what is shared.
2. **Any member can create private dashboards**; publishing for the area or the team requires being an editor.
3. **On a dashboard shared with the data**, the receiving team can filter and export, but not edit it or ask the AI about that data.
4. **In delivery 1 the AI is used from Claude** (Code or Desktop) through the MCP server; the platform's own chat arrives in delivery 2.
5. **Roles are per team**, not per area.
6. **The dashboard is a live page** (HTML with data links, section 5.7) and not a specification with a closed catalog.

## 10. Open decisions

1. Project name.
2. License: permissive (MIT or Apache-2.0) or AGPL.
3. Public repository and who else will contribute. For now the project lives in a local folder with a provisional name.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Isolation depends on each team using a properly restricted credential | The platform shows which databases each credential reaches and warns if there are more than those chosen; documentation on how to create the user |
| The look of what the AI generates does not reach that of a hand-made dashboard | The AI writes free HTML and styles, as in reports made with a chat; delivery 1 is judged with a real dashboard; screenshot for the AI and polished themes in delivery 2 |
| The HTML the AI writes tries to run code or read the session | The page is rendered in isolation, on another origin and with no access to the session; the template does not allow code and component code runs inside that isolation; what the AI returns is rebuilt with allowlists |
| A component is missing for some report | Custom component written by the AI; plugins; the catalog grows with real cases |
| A faulty or malicious plugin | It runs inside the isolated page and only receives its data; the admin installs it and each team enables its own; the contract is versioned |
| The assistant gives a plausible but false explanation | Guides, linked evidence, confidence level and "what could not be verified" |
| An MCP tool exposes secrets or changes an application | Mandatory classification, read-only by default, logging |
| Queries that overload a production database | Limits per connection, cancellation, budget per question |
| Unpredictable AI cost | Cap per team and budget per question |
| The scope is large for a new project | Three deliveries; complementary items do not come in until the initial scope is complete |
