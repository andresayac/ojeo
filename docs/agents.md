# Database agents: databases in another network

The platform queries a team's databases itself. When a database is in a
network the platform cannot reach (an office, a datacenter behind a VPN, a
private cloud network), the team runs a **database agent** there: a small
program, part of the platform, that reaches the database for it.

- The agent only calls out, over https, to the platform. No port needs opening
  towards the database's network, and no VPN needs to reach it.
- It reaches only the addresses it is told to allow, whatever the platform
  asks.
- A connection that goes through it works as any other: datasets, dashboards,
  the assistant, deliveries, share links, row access by area, the connection's
  limits and health.

It reaches ClickHouse, PostgreSQL and MySQL (or MariaDB) databases. It does not
reach imported files (they live on the platform) or kinds of database plugins
add.

## Setting it up

1. In **Administration › Team › Connections**, under **Database agents**,
   choose **Add an agent** and name it after where it runs (`office`,
   `datacenter`). Copy its token: it is shown once, and the platform keeps only
   its hash.
2. Start the agent on a machine in the database's network (below), with the
   platform's address, the token, and the addresses it may reach.
3. Once it shows **Connected**, create the connection (or change one) with
   **Reached: Through the agent office**. Give the database's address as seen
   from the agent's network, such as `http://10.0.0.5:8123`. The credential
   is checked through the agent before it is saved.

### With Docker

Build the platform's image (`docker build -t dashboard-platform .`, with
`--build-arg PDF=false` to leave out the browser the agent does not need), then
run it as the agent:

```sh
docker run -d --restart unless-stopped --name dashboard-agent --no-healthcheck \
  -e AGENT_URL=https://dashboards.example.com \
  -e AGENT_TOKEN=agt_… \
  -e AGENT_ALLOW=10.0.0.5:8123,10.0.0.6:5432 \
  dashboard-platform node dist/cli.js agent
```

### With Node.js

From the platform's code (Node 24, `pnpm install` and `pnpm build`):

```sh
AGENT_URL=https://dashboards.example.com AGENT_TOKEN=agt_… AGENT_ALLOW=10.0.0.5:8123 node dist/cli.js agent
```

As a service, put the three variables in its environment (a systemd unit's
`EnvironmentFile`, for example), not on the command line, where other users of
the machine could read the token. `--url` and `--allow` stand for
`AGENT_URL` and `AGENT_ALLOW`.

### What it allows

`AGENT_ALLOW` lists the databases the agent may reach, separated by commas or
spaces. Each one is `host:port`, or a host alone for any port of it
(`db.internal`). IPv6 addresses go in brackets (`[fd00::5]:5432`). An address
without a port in a connection uses its scheme's: 80 or 443 for ClickHouse
over http or https, 5432 for PostgreSQL, 3306 for MySQL.

A connection to an address the agent does not allow fails with *The agent does
not reach 10.0.0.9:5432*. The agent's log says it refused it.

## How it works

- The agent asks the platform for work (`POST /agent/v1/poll`). When there is
  none, the platform holds the request up to 25 seconds, so a query reaches the
  agent as soon as it is asked.
- Each job is one operation of the platform's own connector: list databases,
  list tables, describe a table, sample rows, or run a query. It comes with the
  connection's settings and credential (or the area's own database user).
- The agent runs it with the same connector a direct connection uses, so
  ClickHouse's and PostgreSQL's own checks of the tables a query reads, the
  time and row limits, and the read-only settings all apply in the database's
  network.
- The answer goes back compressed (`POST /agent/v1/jobs/:id`). A query whose
  caller gives up (a person leaves the page, a time limit passes) is stopped
  on the agent at its next request.
- Queries wait on the platform for the connection's limit of queries at once,
  as on a direct connection. One that no agent takes within 15 seconds, or that
  does not come back within the connection's time limit and 10 seconds more,
  fails and says so.
- An agent that has not asked for work for 45 seconds shows as **Not
  connected**, and the connection's queries say so at once.
- With several platform processes on one PostgreSQL, jobs wait in the database
  (encrypted with the server's key, and only until answered), so the agent's
  request may reach any process.

## Security

- The agent talks to the platform over https only (http only to the same
  machine, for tests), because the platform sends it database credentials.
- The token belongs to one agent of one team, and reaches only that team's
  connections that go through it. **New token** replaces it at once: the agent
  running with the old one stops, and a request it kept open hands out nothing.
- The agent keeps credentials in memory only. It writes no query, row or
  password to its log.
- The platform sends a saved password only through the agent it was saved
  with. Changing a connection's agent (or address, or user) asks for the
  password again, since the same address in another network is another server.
- Give the connection a read-only database user that reaches only the team's
  databases, as for any connection. The agent's allow list limits which
  servers the platform can reach in that network, even if the platform's
  server were taken over.
- Adding, replacing and deleting agents are in the team's activity log.

## When it does not work

| What the platform says | What to look at |
|---|---|
| The agent that reaches this connection's database is not connected | The agent is not running, or cannot reach the platform: look at its log (`Could not reach the platform`) and at the platform's address in `AGENT_URL`. |
| The platform refused the token | The token was replaced or the agent deleted: start the agent with the token the team's page shows now. |
| The agent does not reach 10.0.0.9:5432 | Add the address to `AGENT_ALLOW` and restart the agent. |
| Could not connect: nothing answers at that address and port | The agent runs, but the database does not answer from its machine: check the address as seen from there, and its firewall. |
| The agent did not take the query | The agent lost its connection to the platform while the query waited, or is at its limit of 32 queries at once. |
