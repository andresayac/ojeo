import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@clickhouse/client';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import type { Connector } from '../src/connectors/types.js';

/**
 * Runs against a real ClickHouse when CLICKHOUSE_TEST_URL is set, with an
 * administrator account to prepare two team databases and two read-only users:
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:18123 CLICKHOUSE_TEST_USER=admin CLICKHOUSE_TEST_PASSWORD=... npm test
 * Never point it at a production server: it creates and drops pt_* objects.
 */

const url = process.env['CLICKHOUSE_TEST_URL'];
const adminUser = process.env['CLICKHOUSE_TEST_USER'] ?? 'default';
const adminPassword = process.env['CLICKHOUSE_TEST_PASSWORD'] ?? '';

describe.skipIf(!url)('ClickHouse connector', () => {
  const admin = createClient({ url: url ?? 'http://127.0.0.1:1', username: adminUser, password: adminPassword });
  const base = { url: url ?? '', timeoutMs: 10_000, maxRows: 1000, maxConcurrent: 2 };
  let a: Connector;
  let b: Connector;

  const cleanup = [
    'DROP DATABASE IF EXISTS pt_team_a',
    'DROP DATABASE IF EXISTS pt_team_b',
    'DROP USER IF EXISTS pt_reader_a',
    'DROP USER IF EXISTS pt_reader_b',
  ];

  beforeAll(async () => {
    for (const query of [
      ...cleanup,
      'CREATE DATABASE pt_team_a',
      'CREATE DATABASE pt_team_b',
      `CREATE TABLE pt_team_a.orders (day Date, campaign String, sales UInt32, amount Decimal(10, 2), _deleted UInt8 DEFAULT 0)
         ENGINE = MergeTree ORDER BY day COMMENT 'Orders of team A'`,
      `INSERT INTO pt_team_a.orders (day, campaign, sales, amount) VALUES
         ('2026-11-01', 'Home Fiber', 12, 120.5), ('2026-11-02', 'Home Fiber', 8, 80),
         ('2026-11-02', 'Mobile Plus', 5, 50.25), ('2026-10-30', 'Safe Alarm', 3, 30)`,
      'CREATE TABLE pt_team_b.orders (day Date, campaign String, sales UInt32) ENGINE = MergeTree ORDER BY day',
      "INSERT INTO pt_team_b.orders VALUES ('2026-11-01', 'Secret B', 99)",
      "CREATE USER pt_reader_a IDENTIFIED WITH sha256_password BY 'secret_a'",
      'GRANT SELECT ON pt_team_a.* TO pt_reader_a',
      "CREATE USER pt_reader_b IDENTIFIED WITH sha256_password BY 'secret_b' SETTINGS readonly = 1",
      'GRANT SELECT ON pt_team_b.* TO pt_reader_b',
    ]) {
      await admin.command({ query });
    }
    a = createClickHouseConnector({ ...base, username: 'pt_reader_a', defaultDatabase: 'pt_team_a' }, 'secret_a');
    b = createClickHouseConnector({ ...base, username: 'pt_reader_b', defaultDatabase: 'pt_team_b' }, 'secret_b');
  });

  afterAll(async () => {
    await a?.close();
    await b?.close();
    for (const query of cleanup) await admin.command({ query }).catch(() => undefined);
    await admin.close();
  });

  it('only sees the databases its credential reaches', async () => {
    const dbs = await a.listDatabases();
    expect(dbs).toContain('pt_team_a');
    expect(dbs).not.toContain('pt_team_b');
  });

  it('lists and describes tables', async () => {
    const tables = await a.listTables(['pt_team_a']);
    expect(tables).toEqual([
      { database: 'pt_team_a', name: 'orders', engine: 'MergeTree', rows: 4, comment: 'Orders of team A' },
    ]);
    const columns = await a.describeTable('pt_team_a', 'orders');
    expect(columns.map((c) => `${c.name} ${c.type}`)).toEqual([
      'day Date',
      'campaign String',
      'sales UInt32',
      'amount Decimal(10, 2)',
      '_deleted UInt8',
    ]);
    const sample = await a.sampleRows('pt_team_a', 'orders', 2);
    expect(sample.rows).toHaveLength(2);
  });

  it('binds typed parameters and returns numbers as numbers', async () => {
    const sql = `SELECT campaign, sum(sales) AS sales, sum(amount) AS amount
                   FROM orders
                  WHERE day >= {from:Date} AND ({campaign:Nullable(String)} IS NULL OR campaign = {campaign:Nullable(String)})
                  GROUP BY campaign ORDER BY campaign`;
    const all = await a.query(sql, { params: { from: '2026-11-01', campaign: null }, maxRows: 100, timeoutMs: 10_000 });
    expect(all.columns.map((c) => c.name)).toEqual(['campaign', 'sales', 'amount']);
    expect(all.rows).toEqual([
      ['Home Fiber', 20, 200.5],
      ['Mobile Plus', 5, 50.25],
    ]);
    const one = await a.query(sql, { params: { from: '2026-10-01', campaign: 'Safe Alarm' }, maxRows: 100, timeoutMs: 10_000 });
    expect(one.rows).toEqual([['Safe Alarm', 3, 30]]);
    const list = await a.query('SELECT count() FROM orders WHERE campaign IN {cs:Array(String)}', {
      params: { cs: ['Home Fiber', 'Safe Alarm'] },
      maxRows: 10,
      timeoutMs: 10_000,
    });
    expect(list.rows).toEqual([[3]]);
  });

  it('returns the columns of an empty result', async () => {
    const r = await a.query("SELECT day, sales FROM orders WHERE campaign = 'nobody'", { maxRows: 10, timeoutMs: 10_000 });
    expect(r.rows).toEqual([]);
    expect(r.columns).toEqual([
      { name: 'day', type: 'Date' },
      { name: 'sales', type: 'UInt32' },
    ]);
  });

  it('stops reading at the row cap', async () => {
    const r = await a.query('SELECT number FROM numbers(50000000)', { maxRows: 50, timeoutMs: 10_000 });
    expect(r.rows).toHaveLength(50);
    expect(r.truncated).toBe(true);
    expect(r.elapsedMs).toBeLessThan(5_000);
  });

  it('stops queries that run too long', async () => {
    await expect(
      a.query('SELECT count() FROM numbers_mt(100000000000)', { maxRows: 10, timeoutMs: 1_000 }),
    ).rejects.toThrow(/took longer|TIMEOUT_EXCEEDED|159/);
  });

  it('cannot write, even when the SQL guard is bypassed', async () => {
    await expect(
      a.query('CREATE TABLE pt_team_a.intruder (x UInt8) ENGINE = Memory', { maxRows: 10, timeoutMs: 10_000 }),
    ).rejects.toThrow(/ClickHouse error/);
    const exists = await admin.query({ query: "EXISTS TABLE pt_team_a.intruder", format: 'JSONEachRow' });
    expect(await exists.json()).toEqual([{ result: 0 }]);
  });

  it('works with a readonly=1 profile and keeps teams apart', async () => {
    const own = await b.query('SELECT sum(sales) FROM orders', { maxRows: 10, timeoutMs: 10_000 });
    expect(own.rows).toEqual([[99]]);
    await expect(b.query('SELECT * FROM pt_team_a.orders', { maxRows: 10, timeoutMs: 10_000 })).rejects.toThrow(
      /ACCESS_DENIED|497/,
    );
  });

  it('explains unknown tables', async () => {
    await expect(a.query('SELECT * FROM missing_table', { maxRows: 10, timeoutMs: 10_000 })).rejects.toThrow(/list_tables/);
  });
});
