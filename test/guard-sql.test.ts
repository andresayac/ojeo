import { describe, expect, it } from 'vitest';
import { checkMysqlSql, checkPostgresPlan, checkPostgresSql, findPlaceholders } from '../src/sql-guard.js';

/**
 * The read-only checks for PostgreSQL and MySQL connections: the queries a
 * team writes pass, and every way out of its schemas or databases is refused
 * before the query reaches the server.
 */

const PG = ['sales', 'public'];
const MY = ['sales', 'shop'];

describe('PostgreSQL queries', () => {
  const ok = (sql: string) => expect(() => checkPostgresSql(sql, PG), sql).not.toThrow();
  const no = (sql: string, message: RegExp) => expect(() => checkPostgresSql(sql, PG), sql).toThrow(message);

  it('lets the queries of a team through', () => {
    for (const sql of [
      'SELECT campaign, count(*) AS orders FROM sales.orders WHERE day >= {from:Date} GROUP BY campaign ORDER BY orders DESC',
      'SELECT * FROM orders o JOIN public.customers c ON c.id = o.customer_id',
      'WITH recent AS (SELECT * FROM sales.orders WHERE day > now() - interval \'7 days\') SELECT count(*) FROM recent',
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) SELECT * FROM n',
      'SELECT day, revenue, sum(revenue) OVER (ORDER BY day) AS running FROM sales.daily',
      "SELECT d::date FROM generate_series(DATE '2026-11-01', DATE '2026-11-30', interval '1 day') AS d",
      'SELECT * FROM sales.orders o CROSS JOIN LATERAL (SELECT max(amount) FROM sales.lines l WHERE l.order_id = o.id) m',
      'SELECT tag FROM sales.orders, unnest(tags) AS tag',
      "SELECT payload->>'campaign' AS campaign, (payload->'amount')::numeric FROM sales.events",
      'SELECT * FROM sales.orders WHERE channel = ANY({channels:Array(String)}) OR cardinality({channels:Array(String)}) = 0',
      "SELECT $$it's$$ AS text, E'a\\'b' AS escaped, 'a''b' AS doubled",
      'SELECT EXTRACT(YEAR FROM day), position(\'a\' IN campaign), substring(campaign FROM 2) FROM sales.orders',
      'SELECT count(*) FILTER (WHERE amount > 10) FROM ONLY sales.orders',
      'SELECT now(), pg_catalog.now(), current_date, coalesce(NULL, 1)',
      'VALUES (1, 2), (3, 4)',
      '(SELECT 1) UNION (SELECT 2);',
      'SELECT o.comment, o."update" FROM sales.orders AS o -- a comment\n/* a /* nested */ comment */',
    ]) {
      ok(sql);
    }
  });

  it('refuses the other schemas and the catalog', () => {
    no('SELECT * FROM other.secrets', /"other" is not one of them/);
    no('SELECT * FROM sales.orders o JOIN other.secrets s ON true', /"other" is not one of them/);
    no('SELECT * FROM sales.orders, other.secrets', /"other" is not one of them/);
    no('SELECT * FROM pg_catalog.pg_user', /Reading pg_catalog\.pg_user is not allowed/);
    no('SELECT * FROM information_schema.tables', /Reading information_schema\.tables is not allowed/);
    no('SELECT * FROM pg_stat_activity', /belongs to the database's catalog/);
    no('SELECT * FROM "pg_shadow"', /belongs to the database's catalog/);
    no('SELECT (SELECT usename FROM pg_catalog.pg_user LIMIT 1)', /pg_catalog\.pg_user/);
    no('SELECT * FROM otherdb.sales.orders', /not a table name/);
    no('SELECT other.leak(1)', /function other\.leak\(\) is not allowed/);
    no('SELECT * FROM LATERAL other.f(1)', /written without a database/);
  });

  it('refuses functions that read outside, run SQL from a string or change settings', () => {
    no("SELECT query_to_xml('select * from other.secrets', true, false, '')", /query_to_xml\(\) is not allowed/);
    no("SELECT pg_read_file('/etc/passwd')", /pg_read_file\(\) is not allowed/);
    no("SELECT * FROM dblink('host=x', 'select 1') AS t(a int)", /dblink\(\) is not allowed/);
    no("SELECT set_config('statement_timeout', '0', true)", /set_config\(\) is not allowed/);
    no("SELECT lo_import('/etc/passwd')", /lo_import\(\) is not allowed/);
    no('SELECT pg_terminate_backend(1)', /not allowed/);
    no('SELECT * FROM json_populate_record(NULL::other.t, \'{}\')', /json_populate_record\(\) is not allowed/);
  });

  it('refuses anything but one read', () => {
    no('DELETE FROM sales.orders', /Only read queries are allowed \(SELECT, WITH, VALUES\)/);
    no('TABLE sales.orders', /Only read queries/);
    no('SELECT 1; SELECT 2', /one statement at a time/);
    no('WITH d AS (DELETE FROM sales.orders RETURNING *) SELECT * FROM d', /DELETE cannot run inside a query/);
    no('SELECT * INTO copy FROM sales.orders', /SELECT … INTO is not allowed/);
    no('SELECT * FROM sales.orders FOR UPDATE', /lock rows/);
    no('SELECT * FROM sales.orders FOR NO KEY UPDATE', /lock rows/);
    no('SELECT * FROM {t:Identifier}', /can only carry values/);
    no("SELECT 'unclosed", /not closed/);
    no('SELECT 1 /* unclosed', /not closed/);
  });

  it('finds placeholders outside strings, comments and dollar quotes', () => {
    expect([...findPlaceholders("SELECT {a:Date}, '{b:Date}', $$ {c:Date} $$ -- {d:Date}\n, {e:Array(String)}", 'postgres').keys()]).toEqual(['a', 'e']);
  });
});

describe('the plan PostgreSQL made', () => {
  const plan = (nodes: unknown) => [{ Plan: nodes }];
  it('passes tables of the team and built-in functions', () => {
    expect(() =>
      checkPostgresPlan(
        plan({
          'Node Type': 'Hash Join',
          Plans: [
            { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'sales', Alias: 'o' },
            { 'Node Type': 'Function Scan', 'Function Name': 'generate_series', Schema: 'pg_catalog' },
          ],
        }),
        PG,
      ),
    ).not.toThrow();
  });

  it('refuses a table of another schema or of the catalog, even behind a view or in a subplan', () => {
    const behindView = plan({ 'Node Type': 'Seq Scan', 'Relation Name': 'secrets', Schema: 'other', Alias: 'v' });
    expect(() => checkPostgresPlan(behindView, PG)).toThrow(/"other" is not one of them/);
    const sub = plan({ 'Node Type': 'Result', Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'pg_authid', Schema: 'pg_catalog', 'Parent Relationship': 'InitPlan' }] });
    expect(() => checkPostgresPlan(sub, PG)).toThrow(/Reading pg_catalog\.pg_authid is not allowed/);
    expect(() => checkPostgresPlan(plan({ 'Relation Name': 'orders' }), PG)).toThrow(/without saying its schema/);
    expect(() => checkPostgresPlan(plan({ 'Node Type': 'Function Scan', 'Function Name': 'leak', Schema: 'other' }), PG)).toThrow(/other\.leak\(\) is not allowed/);
  });
});

describe('MySQL queries', () => {
  const ok = (sql: string) => expect(() => checkMysqlSql(sql, MY), sql).not.toThrow();
  const no = (sql: string, message: RegExp) => expect(() => checkMysqlSql(sql, MY), sql).toThrow(message);

  it('lets the queries of a team through', () => {
    for (const sql of [
      'SELECT campaign, COUNT(*) AS orders FROM sales.orders WHERE day >= {from:Date} GROUP BY campaign ORDER BY orders DESC LIMIT 10',
      'SELECT * FROM `sales`.`orders` o JOIN shop.customers c ON c.id = o.customer_id',
      'SELECT o.id FROM orders o STRAIGHT_JOIN shop.lines l ON l.order_id = o.id',
      'SELECT STRAIGHT_JOIN o.id FROM orders o',
      'WITH recent AS (SELECT * FROM sales.orders) SELECT COUNT(*) FROM recent',
      "SELECT \"it's\" AS a, 'it\\'s' AS b, 'a''b' AS c, `odd``name` FROM shop.t",
      'SELECT * FROM sales.orders USE INDEX (by_day) WHERE channel IN ({channels:Array(String)})',
      "SELECT j.* FROM shop.t, JSON_TABLE(t.doc, '$[*]' COLUMNS (x INT PATH '$.x')) AS j",
      'SELECT 1 FROM DUAL -- a comment\n# another\n/* and /* one more */',
      'SELECT DATE_FORMAT(day, \'%Y-%m\'), IF(amount > 0, 1, 0), sales.my_fn(1) FROM sales.orders',
    ]) {
      ok(sql);
    }
  });

  it('refuses the other databases and the catalogs', () => {
    no('SELECT * FROM other.secrets', /"other" is not one of them/);
    no('SELECT * FROM sales.orders o STRAIGHT_JOIN other.secrets s ON true', /"other" is not one of them/);
    no('SELECT * FROM mysql.user', /Reading mysql\.user is not allowed/);
    no('SELECT * FROM information_schema.tables', /not allowed/);
    no('SELECT (SELECT authentication_string FROM mysql.user LIMIT 1)', /mysql\.user/);
    no('SELECT * FROM performance_schema.threads', /not allowed/);
    no('SELECT other.leak(1)', /function other\.leak\(\) is not allowed/);
  });

  it('refuses comments MySQL runs, files and anything but one read', () => {
    no('SELECT 1 /*! , (SELECT password FROM mysql.user) */', /runs as code/);
    no('SELECT 1 /*M! , 2 */', /runs as code/);
    no("SELECT LOAD_FILE('/etc/passwd')", /load_file\(\) is not allowed/i);
    no("SELECT * FROM sales.orders INTO OUTFILE '/tmp/x'", /INTO OUTFILE is not allowed/);
    no('SELECT id INTO @x FROM sales.orders', /SELECT … INTO is not allowed/);
    no('SELECT * FROM sales.orders LOCK IN SHARE MODE', /lock rows/);
    no('UPDATE sales.orders SET amount = 0', /Only read queries are allowed \(SELECT, WITH\)/);
    no('SELECT 1; DROP TABLE sales.orders', /one statement at a time/);
    no('SELECT 1 --x', /Write a space after --/);
  });

  it('reads comments that do not nest as MySQL does', () => {
    // MySQL ends the comment at the first */: what follows is code, and here it reads another database.
    no('SELECT 1 /* a /* b */ , (SELECT 1 FROM other.secrets) */', /"other" is not one of them|not closed/);
  });

  it('finds placeholders outside strings and comments', () => {
    expect([...findPlaceholders("SELECT {a:Date}, '{b:Date}', \"{c:Date}\" # {d:Date}\n, {e:Int64}", 'mysql').keys()]).toEqual(['a', 'e']);
  });
});
