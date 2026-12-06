# The team's other applications (MCP)

The assistant can read other applications a team uses, such as a CRM, a ticketing tool or a billing system, through their MCP servers. A team lead connects each application and decides which of its tools the assistant may use. The assistant only reads: tools that change something are not run.

## Connecting an application

In **Administration › (team) › Applications**, a team lead clicks **Add an application** and gives:

- **Name.** Lowercase letters, digits and `_`, at most 24 characters. It goes into the names the assistant sees: `app_<name>__<tool>`.
- **Address of the MCP server.** A remote server speaking Streamable HTTP, over `https://` (or `http://` inside your network). The platform never starts a program on its own machine, so servers that only run as a local process (stdio) cannot be connected.
- **What it is.** One line the assistant reads, such as "Customers, contracts and their tickets".
- **Header for the key** and **Value of the header**, when the server needs a key: for example `Authorization` with `Bearer …`, or `X-API-Key` with the key. The value is stored encrypted with the server's key, never shown again, and only sent to the address it was given for: changing the address asks for it again.
- **Time limit**: how long one call may take, from 1 to 120 seconds (30 by default).

The platform connects before it saves anything, and says why when it cannot: the server did not answer in time, could not be reached, refused the key, or does not answer as an MCP server does. It then reads the tools the server offers (up to 200).

Give the application a key that can only read, and only what the team needs. Whatever the key reaches, the assistant may ask for through the tools a lead enables.

The platform's server makes the calls, so it reaches whatever its network reaches, as with database connections. A redirect to another site is not followed, so the key never leaves for another address. An installation that wants to limit where applications may be should do so in its network (outbound rules).

## Deciding about each tool

The assistant uses no tool until a lead decides about it. For each tool, choose:

| Decision | What happens |
|---|---|
| **Read** | The assistant may use it. What it returns can be cited as evidence. |
| **Sensitive** | It returns personal data or secrets. The assistant may use it, with the rules below. |
| **Action** | It changes something (creates, sends, deletes). It is not run: the assistant only reads. |
| **Blocked** | Never offered. |

What the server says about a tool (its `readOnlyHint` and `destructiveHint` annotations) shows as a suggestion, and nothing more: a server can describe a tool wrongly.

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

### Sensitive tools

- They are not offered in questions that run on a schedule (nobody is there, and the answer goes by email), nor in an investigation shared with the team.
- What they return is not kept as evidence, and the log keeps neither the arguments of their calls nor the text of their errors.
- An investigation that used one stays its owner's: it cannot be shared with the team (it shows **Private**), so others cannot build on it either.
- The assistant is told never to copy what they return into dashboards, datasets or guides.

## What is recorded

- **Calls.** Every call is logged: when, the application and tool, for whom, from which conversation, how it went (answered, error, too slow, not answering, not run), how long it took and how much came back, and its arguments (except for sensitive tools). The latest 50 are listed on the **Applications** tab, with each tool's calls and failures in the last 24 hours. Calls are kept as long as the organization keeps its query log.
- **Activity log.** Adding, changing and deleting an application, reading its tools again and every decision about a tool, with what was sent (the key hidden).
- **Metrics.** `platform_app_calls_total` counts calls by outcome.

## An application without an MCP server

- **n8n.** Its *MCP Server Trigger* node publishes a workflow's tools at an address of their own. Build a workflow that reads what the team needs from the application, with the application's credentials kept in n8n, and connect that address here, with n8n's authentication as the header.
- **Your own server.** The official MCP SDKs (TypeScript, Python and others) make a small server that reads the application's API. Mark tools that only read with `readOnlyHint: true`.

## Not yet

- Running action tools, each one confirmed by the person first.
- Loading only the tools a question needs, when an application offers many.
- Signing in to the application as each person (OAuth), so each sees only what they may see there. Today every member of the team reads through the team's key, whatever their area.
- Tiles on a dashboard that show what a tool returns, live.
