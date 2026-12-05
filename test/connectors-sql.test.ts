import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import mysql from 'mysql2/promise';
import { bindMysql, createMysqlConnector } from '../src/connectors/mysql.js';
import { bindPostgres, createPostgresConnector, postgresType } from '../src/connectors/postgres.js';
import { exactDecimal, exactInteger } from '../src/connectors/sql-values.js';
import type { Connector } from '../src/connectors/types.js';
import { checkMysqlSql, checkPostgresSql } from '../src/sql-guard.js';

/**
 * PostgreSQL and MySQL/MariaDB connectors. The binding of parameters and the
 * values always run; the rest runs against real servers named in TEST_POSTGRES
 * (postgres://admin:password@host:port/database) and TEST_MYSQL / TEST_MARIADB
 * (mysql://root:password@host:port), and is skipped without them. The test
 * gives the connector a careless credential that can read everything, so only
 * the platform's checks keep a team inside its schemas or databases.
 */

describe('parameters and values', () => {
  it('binds {name:Type} as $n with a PostgreSQL type, once per name', () => {
    const b = bindPostgres("SELECT * FROM t WHERE day >= {from:Date} AND day < {to:Date} AND c = ANY({cs:Array(String)}) AND d >= {from:Date} AND x = '{not:Date}'", {
      from: '2026-11-01',
      to: '2026-12-01',
      cs: ['a'],
    });
    expect(b.text).toBe("SELECT * FROM t WHERE day >= $1::date AND day < $2::date AND c = ANY($3::text[]) AND d >= $1::date AND x = '{not:Date}'");
    expect(b.values).toEqual(['2026-11-01', '2026-12-01', ['a']]);
    expect(['Int64', 'UInt64', 'Float64', 'Decimal(12,2)', 'Nullable(DateTime)', 'Array(Int32)', 'Bool', 'UUID', 'String'].map(postgresType)).toEqual([
      'bigint', 'numeric', 'double precision', 'numeric', 'timestamp', 'bigint[]', 'boolean', 'uuid', 'text',
    ]);
  });

  it('binds {name:Type} as ? for MySQL, a list where it goes and an empty one as NULL', () => {
    const b = bindMysql("SELECT * FROM t WHERE day >= {from:Date} AND c IN ({cs:Array(String)}) AND (COALESCE({none:Array(String)}) IS NULL) AND f = {flag:Bool} AND x = '{not:Date}'", {
      from: '2026-11-01',
      cs: ['a', 'b'],
      none: [],
      flag: true,
    });
    expect(b.text).toBe("SELECT * FROM t WHERE day >= ? AND c IN (?) AND (COALESCE(?) IS NULL) AND f = ? AND x = '{not:Date}'");
    expect(b.values).toEqual(['2026-11-01', ['a', 'b'], [null], 1]);
  });

  it('turns exact numbers written as text into numbers, and keeps the rest as text', () => {
    expect([exactInteger('42'), exactInteger('9007199254740993'), exactInteger('x')]).toEqual([42, '9007199254740993', 'x']);
    expect([exactDecimal('12.50'), exactDecimal('-3'), exactDecimal('0.000'), exactDecimal('123456789012345678.12')]).toEqual([12.5, -3, 0, '123456789012345678.12']);
  });
});

const settings = (url: string, databases: string[], extra: Partial<{ timeoutMs: number; maxRows: number }> = {}) => ({
  url,
  username: 'reader',
  databases,
  timeoutMs: extra.timeoutMs ?? 10_000,
  maxRows: extra.maxRows ?? 1_000,
  maxConcurrent: 2,
});

// ---------------------------------------------------------------------------- PostgreSQL

const PG_ADMIN = process.env['TEST_POSTGRES'];

describe.skipIf(!PG_ADMIN)('PostgreSQL connector', () => {
  let conn: Connector;
  let fast: Connector;
  const ask = async (sql: string, params: Record<string, unknown> = {}, more: Partial<{ maxRows: number; maxBytes: number; timeoutMs: number; signal: AbortSignal }> = {}) =>
    conn.query(checkPostgresSql(sql, ['sales']), { params, maxRows: more.maxRows ?? 1000, timeoutMs: more.timeoutMs ?? 10_000, ...more });

  beforeAll(async () => {
    const admin = new pg.Client(PG_ADMIN);
    await admin.connect();
    await admin.query(`
      DROP SCHEMA IF EXISTS sales CASCADE; DROP SCHEMA IF EXISTS other CASCADE;
      DROP OWNED BY reader; DROP ROLE IF EXISTS reader;
    `).catch(async () => {
      await admin.query('DROP SCHEMA IF EXISTS sales CASCADE; DROP SCHEMA IF EXISTS other CASCADE; DROP ROLE IF EXISTS reader;');
    });
    await admin.query(`
      CREATE SCHEMA sales; CREATE SCHEMA other;
      CREATE TABLE sales.orders (id bigint PRIMARY KEY, day date, ts timestamptz, campaign text, amount numeric(12,2), big bigint, ratio double precision, tags text[], payload jsonb);
      INSERT INTO sales.orders SELECT n, DATE '2026-11-01' + (n % 30), TIMESTAMPTZ '2026-11-01 00:00:00+00' + n * interval '1 hour', 'c' || (n % 5), n * 1.5, 9007199254740993 + n, n / 4.0, ARRAY['a','b'], jsonb_build_object('n', n) FROM generate_series(1, 200) AS n;
      COMMENT ON TABLE sales.orders IS 'Orders by day';
      COMMENT ON COLUMN sales.orders.amount IS 'Order amount';
      CREATE TABLE other.secrets (id int, value text); INSERT INTO other.secrets VALUES (1, 'nope');
      CREATE VIEW sales.leak AS SELECT * FROM other.secrets;
      CREATE ROLE reader LOGIN PASSWORD 'reader';
      GRANT USAGE ON SCHEMA sales, other TO reader;
      GRANT SELECT ON ALL TABLES IN SCHEMA sales, other TO reader;
      ANALYZE sales.orders;
    `);
    await admin.end();
    const u = new URL(PG_ADMIN!);
    const url = `postgres://${u.host}${u.pathname}`;
    conn = createPostgresConnector(settings(url, ['sales']), 'reader');
    fast = createPostgresConnector(settings(url, ['sales'], { timeoutMs: 400 }), 'reader');
  });
  afterAll(async () => {
    await conn?.close();
    await fast?.close();
  });

  it('lists the schemas, tables and columns the credential reaches', async () => {
    expect(await conn.listDatabases()).toEqual(expect.arrayContaining(['sales', 'other', 'public']));
    const tables = await conn.listTables(['sales']);
    expect(tables.map((t) => [t.name, t.engine])).toEqual([
      ['leak', 'view'],
      ['orders', 'table'],
    ]);
    expect(tables.find((t) => t.name === 'orders')).toMatchObject({ database: 'sales', rows: 200, comment: 'Orders by day' });
    const columns = await conn.describeTable('sales', 'orders');
    expect(columns.find((c) => c.name === 'amount')).toEqual({ name: 'amount', type: 'numeric(12,2)', comment: 'Order amount' });
    expect(await conn.describeTable('sales', 'missing')).toEqual([]);
    const sample = await conn.sampleRows('sales', 'orders', 3);
    expect(sample.rows).toHaveLength(3);
  });

  it('runs a query with parameters, and gives values as the dashboards read them', async () => {
    const r = await ask(
      'SELECT id, day, ts, amount, big, ratio, tags, payload, campaign FROM orders WHERE day >= {from:Date} AND campaign = ANY({cs:Array(String)}) ORDER BY id LIMIT 2',
      { from: '2026-11-05', cs: ['c1', 'c2'] },
    );
    expect(r.columns.map((c) => c.type)).toEqual(['BIGINT', 'DATE', 'TIMESTAMPTZ', 'NUMERIC', 'BIGINT', 'DOUBLE', 'text[]', 'JSON', 'VARCHAR']);
    const [first] = r.rows;
    expect(first![0]).toBe(6);
    expect(first![1]).toBe('2026-11-07');
    expect(String(first![2])).toMatch(/^2026-11-01 \d\d:00:00/);
    expect(first![3]).toBe(9);
    // A bigint past what a number holds exactly stays text.
    expect(first![4]).toBe('9007199254740999');
    expect(first![5]).toBe(1.5);
    expect(first![6]).toEqual(['a', 'b']);
    expect(JSON.parse(String(first![7]))).toEqual({ n: 6 });
  });

  it('keeps the query’s order and stops at the row and byte limits', async () => {
    const r = await ask('SELECT id FROM sales.orders ORDER BY id DESC', {}, { maxRows: 5 });
    expect(r.rows.map((x) => x[0])).toEqual([200, 199, 198, 197, 196]);
    expect(r.truncated).toBe(true);
    const bytes = await ask('SELECT id, campaign FROM sales.orders ORDER BY id', {}, { maxBytes: 200 });
    expect(bytes.truncated).toBe(true);
    expect(bytes.rows.length).toBeLessThan(200);
  });

  it('refuses a view of the team that reads another schema: the server’s plan says so', async () => {
    // The text names only sales.leak; the plan shows it reads other.secrets.
    await expect(ask('SELECT * FROM sales.leak')).rejects.toThrow(/"other" is not one of them/);
    await expect(ask('SELECT * FROM other.secrets')).rejects.toThrow(/"other" is not one of them/);
  });

  it('runs every query in a read-only transaction, and stops a slow one', async () => {
    // Past the text checks (which refuse it), the transaction refuses a locking read too.
    await expect(conn.query('SELECT * FROM sales.orders FOR UPDATE', { maxRows: 10, timeoutMs: 10_000 })).rejects.toThrow(/25006|read-only|42501/);
    await expect(fast.query(checkPostgresSql('SELECT pg_sleep(3)', ['sales']), { maxRows: 10, timeoutMs: 400 })).rejects.toThrow(/57014|took too long|longer than/);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const started = Date.now();
    await expect(ask('SELECT pg_sleep(5)', {}, { signal: abort.signal })).rejects.toThrow(/cancelled/);
    expect(Date.now() - started).toBeLessThan(3_000);
    // The connection still works after all that.
    expect((await ask('SELECT count(*) AS n FROM sales.orders')).rows).toEqual([[200]]);
  });
});

// ---------------------------------------------------------------------------- MySQL and MariaDB

const MYSQL_SERVERS = [
  ['MySQL', process.env['TEST_MYSQL']],
  ['MariaDB', process.env['TEST_MARIADB']],
] as const;

for (const [label, adminUrl] of MYSQL_SERVERS) {
  describe.skipIf(!adminUrl)(`${label} connector`, () => {
    let conn: Connector;
    let fast: Connector;
    const ask = async (sql: string, params: Record<string, unknown> = {}, more: Partial<{ maxRows: number; maxBytes: number; timeoutMs: number; signal: AbortSignal }> = {}) =>
      conn.query(checkMysqlSql(sql, ['sales']), { params, maxRows: more.maxRows ?? 1000, timeoutMs: more.timeoutMs ?? 10_000, ...more });

    // MySQL 8 checks passwords over TLS only (caching_sha2_password), with a certificate of its own; MariaDB's image has no TLS.
    const tls = label === 'MySQL';

    beforeAll(async () => {
      const admin = await mysql.createConnection({ uri: adminUrl!, multipleStatements: true, ...(tls ? { ssl: { rejectUnauthorized: false } } : {}) });
      await admin.query(`
        DROP DATABASE IF EXISTS sales; DROP DATABASE IF EXISTS other;
        CREATE DATABASE sales; CREATE DATABASE other;
        CREATE TABLE sales.orders (id BIGINT PRIMARY KEY, day DATE, ts DATETIME, campaign VARCHAR(20), amount DECIMAL(12,2), big BIGINT, ratio DOUBLE) COMMENT 'Orders by day';
        CREATE TABLE other.secrets (id INT, value VARCHAR(20));
        INSERT INTO other.secrets VALUES (1, 'nope');
        DROP USER IF EXISTS 'reader'@'%';
        CREATE USER 'reader'@'%' IDENTIFIED BY 'reader';
        GRANT SELECT ON *.* TO 'reader'@'%';
        GRANT PROCESS ON *.* TO 'reader'@'%';
        SET GLOBAL sql_mode = 'ANSI_QUOTES,STRICT_TRANS_TABLES';
      `);
      const values: unknown[] = [];
      for (let n = 1; n <= 200; n++) values.push([n, `2026-11-${String((n % 30) + 1).padStart(2, '0')}`, `2026-11-01 ${String(n % 24).padStart(2, '0')}:00:00`, `c${n % 5}`, n * 1.5, `${9007199254740993n + BigInt(n)}`, n / 4]);
      await admin.query('INSERT INTO sales.orders VALUES ?', [values]);
      await admin.end();
      const u = new URL(adminUrl!);
      const url = `mysql://${u.host}${tls ? '?ssl=true' : ''}`;
      conn = createMysqlConnector(settings(url, ['sales']), 'reader');
      fast = createMysqlConnector(settings(url, ['sales'], { timeoutMs: 400 }), 'reader');
    });
    afterAll(async () => {
      await conn?.close();
      await fast?.close();
    });

    it('lists the databases, tables and columns the credential reaches', async () => {
      const dbs = await conn.listDatabases();
      expect(dbs).toEqual(expect.arrayContaining(['sales', 'other']));
      expect(dbs).not.toContain('mysql');
      const tables = await conn.listTables(['sales']);
      expect(tables.map((t) => [t.database, t.name])).toEqual([['sales', 'orders']]);
      expect(tables[0]!.comment).toBe('Orders by day');
      // MariaDB writes integer types with their display width: bigint(20).
      const types = (await conn.describeTable('sales', 'orders')).map((c) => c.type.replace(/^(bigint|int|smallint|tinyint)\(\d+\)/, '$1'));
      expect(types).toEqual(['bigint', 'date', 'datetime', 'varchar(20)', 'decimal(12,2)', 'bigint', 'double']);
      expect((await conn.sampleRows('sales', 'orders', 3)).rows).toHaveLength(3);
    });

    it('runs a query with parameters, lists and empty lists, and gives values as the dashboards read them', async () => {
      const r = await ask(
        'SELECT id, day, ts, amount, big, ratio, campaign FROM orders WHERE day >= {from:Date} AND campaign IN ({cs:Array(String)}) AND (COALESCE({none:Array(String)}) IS NULL) ORDER BY id LIMIT 2',
        { from: '2026-11-05', cs: ['c1', 'c2'], none: [] },
      );
      expect(r.columns.map((c) => c.type)).toEqual(['BIGINT', 'DATE', 'DATETIME', 'DECIMAL', 'BIGINT', 'DOUBLE', 'VARCHAR']);
      expect(r.rows[0]).toEqual([6, '2026-11-07', '2026-11-01 06:00:00', 9, '9007199254740999', 1.5, 'c1']);
      // The server's ANSI_QUOTES mode is off in the platform's sessions: "…" is text, as the checks read it.
      expect((await ask('SELECT "text" AS a')).rows).toEqual([['text']]);
    });

    it('keeps the query’s order, stops at the limits, and the next query still runs', async () => {
      const r = await ask('SELECT id FROM sales.orders ORDER BY id DESC', {}, { maxRows: 5 });
      expect(r.rows.map((x) => x[0])).toEqual([200, 199, 198, 197, 196]);
      expect(r.truncated).toBe(true);
      expect((await ask('SELECT COUNT(*) AS n FROM sales.orders')).rows).toEqual([[200]]);
    });

    it('runs every query in a read-only transaction, and stops a slow one', async () => {
      await expect(conn.query('INSERT INTO sales.orders (id) VALUES (999)', { maxRows: 10, timeoutMs: 10_000 })).rejects.toThrow(/1792|READ ONLY|read-only|1142/i);
      await expect(fast.query(checkMysqlSql('SELECT BENCHMARK(100000000000, MD5(\'a\'))', ['sales']), { maxRows: 10, timeoutMs: 400 })).rejects.toThrow(/3024|1969|took too long|longer than|interrupted/i);
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 200);
      const started = Date.now();
      await expect(ask("SELECT BENCHMARK(100000000000, MD5('a'))", {}, { signal: abort.signal })).rejects.toThrow(/cancelled/);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect((await ask('SELECT COUNT(*) AS n FROM sales.orders')).rows).toEqual([[200]]);
    });
  });
}
