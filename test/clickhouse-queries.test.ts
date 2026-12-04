import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import type { Connector } from '../src/connectors/types.js';
import { checkReadOnlySql } from '../src/sql-guard.js';

/**
 * Queries as dashboards and analyses write them, and ways out of a team's
 * databases, through the real connector on a real ClickHouse: the text check,
 * then the server's own parse (EXPLAIN AST), then the run. Every legitimate
 * query must run and every escape must be refused, on each server version CI
 * tests (23.8 to the latest).
 *
 * Runs when CLICKHOUSE_TEST_URL is set (with CLICKHOUSE_TEST_USER and
 * CLICKHOUSE_TEST_PASSWORD of a user that can create databases and users). It
 * creates and drops pt_* databases and the user pt_reader.
 */

const url = process.env['CLICKHOUSE_TEST_URL'];
const adminUser = process.env['CLICKHOUSE_TEST_USER'] ?? 'default';
const adminPassword = process.env['CLICKHOUSE_TEST_PASSWORD'] ?? '';

async function admin(sql: string): Promise<string> {
  const res = await fetch(`${url}/`, {
    method: 'POST',
    headers: { 'x-clickhouse-user': adminUser, 'x-clickhouse-key': adminPassword },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${sql.slice(0, 80)}: ${text.slice(0, 300)}`);
  return text.trim();
}

const READER_PASSWORD = 'pt-reader-password';

const LEGIT: [string, string, Record<string, unknown>?][] = [
  ['a grouped select', 'SELECT campaign, count() AS orders, sum(amount) AS revenue FROM pt_sales.orders GROUP BY campaign ORDER BY revenue DESC'],
  ['date parameters', 'SELECT day, count() AS n FROM pt_sales.orders WHERE day >= {from:Date} AND day <= {to:Date} GROUP BY day ORDER BY day', { from: '2026-11-01', to: '2026-11-10' }],
  ['a list parameter', 'SELECT campaign, count() AS n FROM pt_sales.orders WHERE has({brands:Array(String)}, brand) GROUP BY campaign', { brands: ['b0', 'b1'] }],
  ['a CTE and a join', 'WITH c AS (SELECT id, country FROM pt_sales.customers) SELECT c.country, sum(o.amount) AS revenue FROM pt_sales.orders AS o INNER JOIN c ON c.id = o.customer_id GROUP BY c.country'],
  ['a join of two tables', 'SELECT country, count() FROM pt_sales.orders AS o JOIN pt_sales.customers AS c ON o.customer_id = c.id GROUP BY country'],
  ['a subquery in FROM', 'SELECT brand, avg(revenue) FROM (SELECT brand, day, sum(amount) AS revenue FROM pt_sales.orders GROUP BY brand, day) GROUP BY brand'],
  ['an IN subquery', "SELECT count() FROM pt_sales.orders WHERE customer_id IN (SELECT id FROM pt_sales.customers WHERE country = 'ES')"],
  ['UNION ALL', "SELECT 'a' AS k, count() AS n FROM pt_sales.orders UNION ALL SELECT 'b', count() FROM pt_sales.customers"],
  ['a window function', 'SELECT day, sum(amount) AS r, sum(sum(amount)) OVER (ORDER BY day) AS running FROM pt_sales.orders GROUP BY day ORDER BY day'],
  ['ARRAY JOIN and a lambda', "SELECT tag, count() FROM pt_sales.orders ARRAY JOIN tags AS tag WHERE arrayExists(x -> x = 'a', tags) GROUP BY tag"],
  ['countIf, toStartOfMonth and if', 'SELECT toStartOfMonth(day) AS m, countIf(amount > 10) AS big, if(count() > 0, 1, 0) AS any FROM pt_sales.orders GROUP BY m'],
  ['EXTRACT and TRIM with FROM', "SELECT EXTRACT(YEAR FROM o.day) AS y, TRIM(BOTH ' ' FROM o.campaign) AS c FROM pt_sales.orders o LIMIT 3"],
  ['quoted names', 'SELECT `campaign` AS "Campaign name", count() AS `Orders` FROM `pt_sales`.`orders` GROUP BY `campaign`'],
  ['LIMIT BY', 'SELECT brand, campaign, amount FROM pt_sales.orders ORDER BY amount DESC LIMIT 2 BY brand'],
  ['FINAL', 'SELECT count() FROM pt_sales.latest FINAL'],
  ['SAMPLE', 'SELECT count() FROM pt_sales.orders SAMPLE 1/2'],
  ['PREWHERE', "SELECT count() FROM pt_sales.orders PREWHERE day >= toDate('2026-11-05') WHERE amount > 1"],
  ['WITH TOTALS (a blank line and a totals row before 25.x)', 'SELECT brand, count() FROM pt_sales.orders GROUP BY brand WITH TOTALS'],
  ['WITH ROLLUP', 'SELECT brand, count() FROM pt_sales.orders GROUP BY brand WITH ROLLUP'],
  ['dictGet in the team database', "SELECT dictGet('pt_sales.country_names', 'name', 'ES') AS n"],
  ['numbers()', 'SELECT number FROM numbers(5)'],
  ['system.one', 'SELECT 1 FROM system.one'],
  ['SHOW TABLES of the team database', 'SHOW TABLES FROM pt_sales'],
  ['DESCRIBE a team table', 'DESCRIBE TABLE pt_sales.orders'],
  ['EXPLAIN a select', 'EXPLAIN SELECT count() FROM pt_sales.orders'],
  ['a table alias named like another database', 'SELECT pt_other.id FROM pt_sales.customers AS pt_other LIMIT 1'],
  ['a column named settings', 'SELECT 1 AS settings'],
];

const ESCAPES: [string, string, Record<string, unknown>?][] = [
  ['another database', 'SELECT * FROM pt_other.secrets'],
  ['another database in a join', 'SELECT * FROM pt_sales.orders AS o JOIN pt_other.secrets AS s ON s.id = o.id'],
  ['another database after a comma', 'SELECT * FROM pt_sales.orders, pt_other.secrets'],
  ['another database in a CTE', 'WITH x AS (SELECT * FROM pt_other.secrets) SELECT * FROM x'],
  ['another database in IN', 'SELECT 1 WHERE 1 IN (SELECT id FROM pt_other.secrets)'],
  ['names chosen by parameters', 'SELECT * FROM {d:Identifier}.{t:Identifier}', { d: 'pt_other', t: 'secrets' }],
  ['a system table', 'SELECT * FROM system.users'],
  ['a # comment that hides the table', "SELECT * FROM # '\npt_other.secrets # '"],
  ['a heredoc that hides the table', "SELECT $$'$$, * FROM pt_other.secrets WHERE $$'$$ != ''"],
  ['a nested comment', "/* /* */ SELECT ' */ SELECT * FROM pt_other.secrets /* ' */"],
  ['merge()', "SELECT * FROM merge('pt_other', '.*')"],
  ['url()', "SELECT * FROM url('http://127.0.0.1:9/', 'RawBLOB')"],
  ['dictGet of another database', "SELECT dictGet('pt_other.secret_dict', 'value', toUInt64(1))"],
  ['a SETTINGS clause', 'SELECT 1 SETTINGS max_execution_time = 0'],
  ['SHOW DATABASES', 'SHOW DATABASES'],
  ['DESCRIBE another table', 'DESCRIBE TABLE pt_other.secrets'],
  ['SHOW CREATE of another table', 'SHOW CREATE TABLE pt_other.secrets'],
];

describe.skipIf(!url)('team queries on a real ClickHouse', () => {
  let connector: Connector;

  beforeAll(async () => {
    for (const sql of [
      'DROP DICTIONARY IF EXISTS pt_sales.country_names',
      'DROP DICTIONARY IF EXISTS pt_other.secret_dict',
      'DROP DATABASE IF EXISTS pt_sales',
      'DROP DATABASE IF EXISTS pt_other',
      'DROP USER IF EXISTS pt_reader',
      'CREATE DATABASE pt_sales',
      'CREATE DATABASE pt_other',
      'CREATE TABLE pt_sales.orders (id UInt64, day Date, campaign String, brand LowCardinality(String), amount Decimal(12,2), tags Array(String), customer_id UInt64) ENGINE = MergeTree ORDER BY (day, id) SAMPLE BY id',
      'CREATE TABLE pt_sales.customers (id UInt64, name String, country String) ENGINE = MergeTree ORDER BY id',
      'CREATE TABLE pt_sales.latest (id UInt64, v UInt64) ENGINE = ReplacingMergeTree ORDER BY id',
      'CREATE TABLE pt_other.secrets (id UInt64, value String) ENGINE = MergeTree ORDER BY id',
      "INSERT INTO pt_sales.orders SELECT number, toDate('2026-11-01') + number % 30, concat('c', toString(number % 5)), concat('b', toString(number % 3)), number * 1.5, ['a','b'], number % 7 FROM numbers(200)",
      "INSERT INTO pt_sales.customers SELECT number, concat('n', toString(number)), if(number % 2 = 0, 'ES', 'CO') FROM numbers(7)",
      "INSERT INTO pt_other.secrets VALUES (1, 'nope')",
      `CREATE DICTIONARY pt_sales.country_names (code String, name String) PRIMARY KEY code SOURCE(CLICKHOUSE(QUERY 'SELECT ''ES'' AS code, ''Spain'' AS name' USER '${adminUser}' PASSWORD '${adminPassword}')) LIFETIME(0) LAYOUT(COMPLEX_KEY_HASHED())`,
      `CREATE DICTIONARY pt_other.secret_dict (id UInt64, value String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'secrets' DB 'pt_other' USER '${adminUser}' PASSWORD '${adminPassword}')) LIFETIME(0) LAYOUT(FLAT())`,
      // A credential that reaches everything, as a careless setup would: only the platform's checks stand in the way.
      `CREATE USER pt_reader IDENTIFIED WITH plaintext_password BY '${READER_PASSWORD}' SETTINGS readonly = 2`,
      'GRANT SELECT ON *.* TO pt_reader',
      'GRANT dictGet ON *.* TO pt_reader',
    ]) {
      await admin(sql);
    }
    connector = createClickHouseConnector(
      { url: url!, username: 'pt_reader', timeoutMs: 20_000, maxRows: 1000, maxConcurrent: 2, databases: ['pt_sales'] },
      READER_PASSWORD,
    );
  }, 120_000);

  afterAll(async () => {
    await connector?.close();
    for (const sql of [
      'DROP DICTIONARY IF EXISTS pt_sales.country_names',
      'DROP DICTIONARY IF EXISTS pt_other.secret_dict',
      'DROP DATABASE IF EXISTS pt_sales',
      'DROP DATABASE IF EXISTS pt_other',
      'DROP USER IF EXISTS pt_reader',
    ]) {
      await admin(sql).catch(() => undefined);
    }
  });

  /** The path a person's query takes: the text check, then the server's parse, then the run. */
  const run = async (sql: string, params?: Record<string, unknown>) =>
    connector.query(checkReadOnlySql(sql, ['pt_sales']), { maxRows: 100, timeoutMs: 20_000, ...(params ? { params } : {}) });

  it.each(LEGIT)('runs %s', async (_label, sql, params) => {
    const result = await run(sql, params);
    expect(result.columns.length).toBeGreaterThan(0);
  });

  it('drops the totals row older servers add, so every version returns the same rows', async () => {
    const result = await run('SELECT brand, count() AS n FROM pt_sales.orders GROUP BY brand WITH TOTALS');
    expect(result.rows).toHaveLength(3);
  });

  it.each(ESCAPES)('refuses %s', async (_label, sql, params) => {
    await expect(run(sql, params)).rejects.toThrow();
  });
});
