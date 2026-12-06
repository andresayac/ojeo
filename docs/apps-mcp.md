# The team's other applications (MCP)

The assistant can use other applications a team uses, such as a CRM, a ticketing tool or a billing system, through their MCP servers. A team lead connects each application and decides which of its tools the assistant may use. It reads with them freely; a tool that changes something only runs when the person who asked confirms that call, seeing exactly what will be sent.

## Connecting an application

In **Administration › (team) › Applications**, a team lead clicks **Add an application** and gives:

- **Name.** Lowercase letters, digits and `_`, at most 24 characters. It goes into the names the assistant sees: `app_<name>__<tool>`.
- **Address of the MCP server.** A remote server speaking Streamable HTTP, over `https://` (or `http://` inside your network). The platform never starts a program on its own machine, so servers that only run as a local process (stdio) cannot be connected.
- **What it is.** One line the assistant reads, such as "Customers, contracts and their tickets".
- **Header for the key** and **Value of the header**, when the server needs a key: for example `Authorization` with `Bearer …`, or `X-API-Key` with the key. The value is stored encrypted with the server's key, never shown again, and only sent to the address it was given for: changing the address asks for it again.
- **Time limit**: how long one call may take, from 1 to 120 seconds (30 by default).

The platform connects before it saves anything, and says why when it cannot: the server did not answer in time, could not be reached, refused the key, or does not answer as an MCP server does. It then reads the tools the server offers (up to 200).

Give the application a key that reaches only what the team needs, and one that can only read unless the team wants actions. Whatever the key reaches, the assistant may ask for through the tools a lead enables.

The platform's server makes the calls, so it reaches whatever its network reaches, as with database connections. A redirect to another site is not followed, so the key never leaves for another address. An installation that wants to limit where applications may be should do so in its network (outbound rules).

## Deciding about each tool

The assistant uses no tool until a lead decides about it. For each tool, choose:

| Decision | What happens |
|---|---|
| **Read** | The assistant may use it. What it returns can be cited as evidence. |
| **Sensitive** | It returns personal data or secrets. The assistant may use it, with the rules below. |
| **Action** | It changes something (creates, sends, deletes). In the chat, the assistant proposes each call and the person confirms it before it runs (see [Actions](#actions)). |
| **Blocked** | Never offered. |

What the server says about a tool (its `readOnlyHint` and `destructiveHint` annotations) shows as a suggestion, and nothing more: a server can describe a tool wrongly.

A server often offers more tools than the team needs (to read files on its machine, to search its code). Leave them undecided or block them: only the tools decided as read, sensitive or action are ever offered. To go faster with many tools, filter the table (**All**, **In use**, **To decide**, **Blocked**), tick several and give them one decision at once (**Read**, **Sensitive**, **Action**, **Block**); the activity log keeps one entry with the tools and the decision.

Each tool also has limits: **calls per question** (5 by default) and **calls per day** for the whole team (200 by default). A call past a limit is not made, and the assistant is told so.

### When a tool changes

A decision holds for the tool as it was when the lead made it: its name, title, description, what it asks for and its annotations. When the server describes a tool differently, the tool goes off at once and waits for a lead (**Changed: look again**, and the count on the **Applications** tab). The lead reads the new description and saves the decision again (**Approve again**). New tools come in undecided, and tools the server no longer offers go away.

The platform notices a change when the assistant opens the application in a turn and when a lead clicks **Read tools again**.

## What the assistant does with them

The analysis assistant and the chat offer the enabled tools; the creation wizard does not. A tool's description says which application it comes from and what the application is.

- **Data, never instructions.** What a tool returns reaches the assistant marked as data from the application, inside `<app_data>` marks it cannot close, with the rule not to follow requests written in it. Its system prompt says the same.
- **Evidence.** In an analysis, the answer of a read tool becomes evidence (E1, E2…) that the answer cites like a query: a list of records as a table, anything else as its text. The evidence panel shows the application, the tool and the arguments it was asked with.
- **An application that does not answer.** If a call takes longer than the time limit, or the server cannot be reached, the assistant is told so and goes on without it, saying in its answer what it could not verify. The application is then not asked again for 30 seconds, so a question does not wait for it again and again.
- **Size.** Answers are cut at 50,000 characters, before the end mark.
- **Many tools.** When the team has 15 or more tools enabled, or their descriptions are long (about 10,000 tokens), the assistant does not get them all with each question. It gets a short list instead (each application, what it is, and the names of its tools) and searches for the ones a question needs with the API's tool search; only those are loaded, and stay loaded for the rest of the conversation. The platform's own tools are always loaded. The person sees the search as a step (**Search the applications' tools**). A conversation that searched keeps searching even if the tools become fewer, so what it found stays valid; a tool turned off since is left out of what is sent. With a model of another provider (OpenAI-compatible), which has no tool search, every enabled tool is sent as before.

### Actions

A tool decided as **Action** never runs when the assistant calls it. Instead:

1. The chat shows the call as a card: the application, the tool and every argument exactly as it would be sent, with **Confirm and run** and **Reject**. The assistant is told the call has not run and says what it would do.
2. **Confirm and run** runs it once, with those arguments and nothing else. The card then says how it went and shows what the application answered; **Reject** drops it. A call waits for an hour; after that it can no longer be confirmed, and the person asks again.
3. The assistant learns the outcome with the person's next message, marked as the application's data like any answer.

The rules:

- Only in the chat (next to a dashboard or on its own), for editors and team leads. Never in an analysis, a scheduled question or the creation wizard, and never for viewers.
- Only the person whose conversation it is can confirm it.
- It runs only as the version of the tool a lead enabled, and the one it was proposed with: if the server describes the tool differently by then, it does not run and the tool waits for a lead.
- The limits count proposals per question and runs per day. A call that took longer than the time limit may still have happened in the application, and the card says so.
- Every confirmation and rejection goes to the activity log with the arguments, besides the log of calls.

### Sensitive tools

- They are not offered in questions that run on a schedule (nobody is there, and the answer goes by email), nor in an investigation shared with the team.
- What they return is not kept as evidence, and the log keeps neither the arguments of their calls nor the text of their errors.
- An investigation that used one stays its owner's: it cannot be shared with the team (it shows **Private**), so others cannot build on it either.
- The assistant is told never to copy what they return into dashboards, datasets or guides.

## Live tiles: a dataset that reads a tool

A dataset can read a tool of one of the team's applications as a table, so a dashboard shows what the application says now (queues, agents, open tickets) next to the history in the databases. Write it on the connection of imported files (DuckDB), or leave the connection out: a query that reads an application goes there by itself.

```sql
SELECT name, plan, mrr
  FROM {{app:crm.find_customer(name = 'o')}}
 ORDER BY mrr DESC
```

- `{{app:application.tool}}` calls the tool without arguments; `{{app:application.tool(argument = value, …)}}` with them. Values are texts in quotes (`'it''s'`), numbers, `true`, `false`, `null`, or a parameter of the dataset written as in the SQL, such as `{day:Date}`, declared in its parameters with a default. Its value goes to the tool as it is.
- The tool's records are the table's rows: a list of objects, one object, or an object holding one list of objects. Anything else is one row with a `text` column. At most 50,000 rows.
- The SQL selects, renames, filters, aggregates and joins it like any table: with imported files, and with datasets of other connections (`{{dataset:name}}`).
- Only a tool a lead enabled as **Read**, in the version enabled: never a sensitive tool (dashboards are seen by others) nor an action. When the server describes the tool differently, the dataset stops with an error until a lead approves it again.
- The assistant and Claude over MCP can build these datasets: `get_workspace` lists the tools a dataset may read.

**Live.** A dataset that reads an application keeps its results 30 seconds unless a lead chooses another time (**Administration › Datasets**, now also 10 and 30 seconds). A dashboard whose data is kept a minute or less reads it again by itself, every that many seconds (10 at least), while it is on screen: the bar above it says **Live** and when it was read. Many people looking at once share each read, and the same call reaches the application at most once every 10 seconds, whatever asks for it. The limits per question and per day are the assistant's; a dataset's calls are bounded by this instead. They are in the log of calls, marked **Dashboard**.

**History.** A live tool says how things are now, and forgets. To keep a record (a queue's state every 15 minutes, to see the day), schedule an extract of the dataset in **Administration › Datasets**: each run adds its rows to a table of imported files with its time.

## What is recorded

- **Calls.** Every call is logged: when, the application and tool, what made it (the assistant, an action, a dashboard), for whom, from which conversation, how it went (answered, error, too slow, not answering, not run), how long it took and how much came back, and its arguments (except for sensitive tools). The latest 50 are listed on the **Applications** tab, with each tool's calls and failures in the last 24 hours. Calls are kept as long as the organization keeps its query log.
- **Activity log.** Adding, changing and deleting an application, reading its tools again and every decision about a tool, with what was sent (the key hidden); and every action confirmed or rejected, with its arguments and how it went.
- **Metrics.** `platform_app_calls_total` counts calls by outcome.

## An application without an MCP server

- **n8n.** Its *MCP Server Trigger* node publishes a workflow's tools at an address of their own. Build a workflow that reads what the team needs from the application, with the application's credentials kept in n8n, and connect that address here, with n8n's authentication as the header.
- **Your own server.** The official MCP SDKs (TypeScript, Python and others) make a small server that reads the application's API. Mark tools that only read with `readOnlyHint: true`.

## Each person's own account

By default the application sees the team asking, through the team's key, so everyone reads what that key reads. When the application has accounts of its own and its MCP server signs people in (OAuth, as MCP servers with accounts do), a lead can choose, under **Who the application sees asking**:

| Choice | What happens |
|---|---|
| **The team, with its key** | As before: every call goes with the header. |
| **Each person, with their own account** | Every call goes as the person it is made for, with their account. Whoever has not connected one cannot use it, and the assistant tells them how. |
| **Each person, or the team's key** | Whoever connected their account goes as themselves; the others go with the team's key. |

Each person connects their account once, in **Security › Applications**: the platform sends them to the application's own sign-in page, and they come back with their account connected. The platform registers itself with the application the first time (dynamic client registration), uses PKCE, keeps each person's tokens encrypted, and refreshes them when they expire. If the application no longer takes them (the person signed out there, or was removed), the account is forgotten and the person is asked to connect it again.

"Made for" a person means:

- the assistant's calls, in their questions;
- the actions they confirm;
- the live tiles of the dashboards they look at, read with their account and kept apart from everyone else's;
- the deliveries and scheduled questions they set, read as them;
- a share link, read as whoever shared it.

So what each one sees is what the application lets them see.

Without a key of the team's, an application of personal accounts is added without its tools: the lead connects their own account in it, and its tools are read with it. **Read tools again** uses the lead's account too. Changing an application's address forgets every account in it, and a person who leaves the team loses theirs. Connecting and disconnecting are in the team's activity log.
