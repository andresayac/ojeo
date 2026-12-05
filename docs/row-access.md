# Who reads what: access to a connection by area

A team's connection is queried with one database user, the team's. When some
people must see only part of the data (one brand, one region, some tables), a
team lead gives their **area** a database user of its own, or no access at all.
The database applies that user's privileges and row policies, so no way of
writing a query gets around them: not the assistant, not Claude, not a dataset
someone else wrote.

## How the platform uses it

- In **Administration › Team › Connections**, each connection has **Access by
  area**. For each area of the team, a lead chooses:
  - **The team's user** (the default): its members query as everyone else.
  - **A database user of its own**: its members query as that user. The user is
    tried before it is saved, and the lead is told which of the team's
    databases it does not reach.
  - **No access**: its members cannot query the connection, and it is not
    offered to them.
- It applies to every query a person's work runs: dashboards and their filters,
  detail lists, downloads, the assistant (every mode), Claude through MCP,
  scheduled deliveries and investigations (as the person who scheduled them),
  share links and embeds (as the person who created them), and dashboards
  shared with another team (as the person who shared them).
- Results kept in the dashboard cache are kept per database user: rows one user
  read are never served to another.
- Someone in an area with no access to a connection has no access, whatever
  their other areas say. Someone in two areas with different users of their own
  for the same connection is refused until a lead leaves them in one: the
  platform does not choose for them.
- A new password or user applies to the next query.
- Imported files have no database users: an area reads them all, or has no
  access.
- Every change is in the activity log, without the password. The password is
  kept encrypted with the server's key, like the team's.

## Making the area's user

The user should be able to read only what the area may read: the tables it may
see, and within them the rows it may see. It must keep the team's databases (or
schemas) the dashboards read, or their queries fail for the area.

### ClickHouse

```sql
CREATE USER reader_brand_a IDENTIFIED BY 'a long password' SETTINGS readonly = 1;
GRANT SELECT ON sales.orders TO reader_brand_a;
GRANT SELECT ON sales.campaigns TO reader_brand_a;
-- Its rows of orders: only those of the brand.
CREATE ROW POLICY brand_a ON sales.orders FOR SELECT USING brand = 'Brand A' TO reader_brand_a;
```

Depending on the server's version and settings, users without a row policy on a
table may see none of its rows once it has one. Then give the team's user one
that keeps every row:

```sql
CREATE ROW POLICY team_all ON sales.orders FOR SELECT USING 1 TO reader_team;
```

Row policies only hold for users that cannot change tables: keep these users
read-only.

### PostgreSQL

```sql
CREATE ROLE reader_brand_a LOGIN PASSWORD 'a long password';
GRANT USAGE ON SCHEMA sales TO reader_brand_a;
GRANT SELECT ON sales.orders, sales.campaigns TO reader_brand_a;
ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_a ON sales.orders FOR SELECT TO reader_brand_a USING (brand = 'Brand A');
-- With row-level security on, a role without a policy sees no rows: the team's keeps them all.
CREATE POLICY team_all ON sales.orders FOR SELECT TO reader_team USING (true);
```

### MySQL and MariaDB

They have no row policies. An area's user can be limited to some tables
(`GRANT SELECT ON sales.campaigns TO ...`), not to some rows of a table.

## What it does not do

The platform does not filter rows itself: it never rewrites a query to add a
condition. A rule written in the platform could be got around by a query
written another way (a subquery, a dictionary, a view); one kept in the
database cannot.
