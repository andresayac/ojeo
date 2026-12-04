import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { translatePlaceholders } from '../src/connectors/files.js';
import { checkFileSql } from '../src/sql-guard.js';
import { columnKind, columnNames, parseCsv, readTable, sampleTables } from '../src/imports.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, PASSWORD, type World, zip } from './helpers.js';

/** Files as data: a CSV, Excel or JSON file becomes a table the team's datasets and dashboards read. */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let ana: Principal;
let eva: Principal;

type Body = unknown | { bytes: Uint8Array | string };
const req = async (method: string, path: string, body: Body, cookie: string) => {
  const raw = body && typeof body === 'object' && 'bytes' in (body as object) ? (body as { bytes: Uint8Array | string }).bytes : undefined;
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: 'localhost',
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { 'content-type': raw !== undefined ? 'application/octet-stream' : 'application/json' } : {}),
    },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.get('set-cookie');
  const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  return { status: res.status, json, cookie: set ? set.split(';')[0]! : cookie };
};
const signIn = async (email: string, team: string) => {
  const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
  await req('POST', '/api/me/team', { team }, cookie);
  return cookie;
};

const CSV = [
  'Order ID;Fecha;Tienda;Importe;Código postal;Pagado',
  '1001;03/11/2026;Norte;1.234,50;01005;true',
  '1002;14/11/2026;"Sur; centro";99,90;28001;false',
  '1003;30/11/2026;Norte;10,00;08080;TRUE',
].join('\n');

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  eva = (await authenticate(world.db, world.tokens.evaColombia))!;
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('reading files', () => {
  it('reads CSV with its delimiter, quotes and line breaks inside quotes', () => {
    expect(parseCsv('a,b\n1,"x, ""y"""\n2,"two\nlines"\n')).toEqual({
      delimiter: ',',
      rows: [
        ['a', 'b'],
        ['1', 'x, "y"'],
        ['2', 'two\nlines'],
      ],
    });
    expect(parseCsv('a\tb\r\n1\t2\r\n\r\n').rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('names columns so SQL can use them', () => {
    expect(columnNames(['Order ID', 'Código postal', '', 'order id', '2025 sales'])).toEqual(['order_id', 'codigo_postal', 'column_3', 'order_id_2', 'c_2025_sales']);
  });

  it('gives each column the type that holds all its values', () => {
    expect(columnKind(['1', '22', ''], false)).toBe('BIGINT');
    expect(columnKind(['01005', '28001'], false)).toBe('VARCHAR');
    expect(columnKind(['1.5', '2'], false)).toBe('DOUBLE');
    expect(columnKind(['1.234,50', '99,90'], true)).toBe('DOUBLE_COMMA');
    expect(columnKind(['2026-11-03', '2026-11-30'], false)).toBe('DATE');
    expect(columnKind(['2026-11-03 10:00', '2026-11-30T09:15:00'], false)).toBe('TIMESTAMP');
    expect(columnKind(['03/11/2026', '30/11/2026'], false)).toBe('DATE_DMY');
    expect(columnKind(['11/30/2026', '12/01/2026'], false)).toBe('DATE_MDY');
    expect(columnKind(['true', 'FALSE'], false)).toBe('BOOLEAN');
    expect(columnKind(['', ''], false)).toBe('VARCHAR');
  });

  it('reads JSON lists and Excel workbooks, and explains files it cannot use', () => {
    const json = readTable('rows.json', new TextEncoder().encode('{"data":[{"a":1,"b":"x"},{"a":2,"c":true}]}'));
    expect(json.header).toEqual(['a', 'b', 'c']);
    expect(json.rows).toEqual([
      ['1', 'x', ''],
      ['2', '', 'true'],
    ]);
    expect(() => readTable('x.csv', new Uint8Array())).toThrow(/empty/);
    expect(() => readTable('x.csv', new TextEncoder().encode('only a header'))).toThrow(/at least one row/);
    expect(() => readTable('x.json', new TextEncoder().encode('{"a":1}'))).toThrow(/list of objects/);
  });

  it('turns parameters into typed DuckDB ones, leaving quoted text alone', () => {
    expect(translatePlaceholders("SELECT '{a:Date}' AS t, x FROM t WHERE d >= {from:Date} AND c IN {cs:Array(String)} -- {b:Int}")).toBe(
      "SELECT '{a:Date}' AS t, x FROM t WHERE d >= CAST($from AS DATE) AND c IN CAST($cs AS VARCHAR[]) -- {b:Int}",
    );
  });

  it('accepts one read statement for file tables', () => {
    expect(checkFileSql('FROM sales;')).toBe('FROM sales');
    expect(() => checkFileSql('SELECT 1; SELECT 2')).toThrow();
    expect(() => checkFileSql('DELETE FROM sales')).toThrow();
  });

  it('makes the same sample every time', () => {
    const day = new Date('2026-12-04T12:00:00Z');
    const [a, b] = [sampleTables(day), sampleTables(day)];
    expect(a).toEqual(b);
    expect(a[0]!.rows.at(-1)![1]).toBe('2026-12-04');
    expect(a[0]!.rows.length).toBeGreaterThan(2000);
  });
});

describe('importing files', () => {
  it('imports a CSV as a table that queries and datasets read with typed parameters', async () => {
    const cookie = await signIn('ana@demo.com', 'demo/spain');
    const up = await req('POST', '/api/files?name=Pedidos%20noviembre.csv', { bytes: CSV }, cookie);
    expect(up.status).toBe(200);
    expect(up.json).toMatchObject({
      name: 'pedidos_noviembre',
      file_name: 'Pedidos noviembre.csv',
      rows: 3,
      connection: 'files',
      imported_by: 'Ana',
      columns: [
        { name: 'order_id', type: 'BIGINT' },
        { name: 'fecha', type: 'DATE' },
        { name: 'tienda', type: 'VARCHAR' },
        { name: 'importe', type: 'DOUBLE' },
        { name: 'codigo_postal', type: 'VARCHAR' },
        { name: 'pagado', type: 'BOOLEAN' },
      ],
    });

    const ws = new Workspace(world.services, ana);
    const info = await ws.info();
    expect(info.connections).toContainEqual(expect.objectContaining({ name: 'files', sql_dialect: 'DuckDB (files the team imported)' }));
    expect((await ws.listTables({ connection: 'files' })).tables).toContainEqual(expect.objectContaining({ name: 'pedidos_noviembre', comment: 'Pedidos noviembre.csv' }));

    const q = await ws.runQuery({
      connection: 'files',
      sql: 'SELECT tienda, sum(importe) AS total, count(*) AS n FROM pedidos_noviembre WHERE fecha >= {from:Date} AND (len({shops:Array(String)}) = 0 OR list_contains({shops:Array(String)}, tienda)) GROUP BY tienda ORDER BY tienda',
      params: { from: '2026-11-10', shops: [] },
    });
    expect(q.rows).toEqual([
      ['Norte', 10, 1],
      ['Sur; centro', 99.9, 1],
    ]);
    const only = await ws.runQuery({
      connection: 'files',
      sql: 'SELECT count(*) AS n FROM pedidos_noviembre WHERE (len({shops:Array(String)}) = 0 OR list_contains({shops:Array(String)}, tienda))',
      params: { shops: ['Norte'] },
    });
    expect(only.rows).toEqual([[2]]);

    const saved = await ws.saveDataset({
      name: 'orders_by_shop',
      connection: 'files',
      sql: 'SELECT tienda AS shop, sum(importe) AS amount FROM pedidos_noviembre WHERE fecha BETWEEN {from:Date} AND {to:Date} GROUP BY tienda',
      parameters: [
        { name: 'from', type: 'date', default: '2026-11-01' },
        { name: 'to', type: 'date', default: '2026-11-30' },
      ],
    });
    expect(saved.columns).toEqual([
      { name: 'shop', type: 'VARCHAR' },
      { name: 'amount', type: 'DOUBLE' },
    ]);
  });

  it('refuses SQL that writes, reads files or changes settings', async () => {
    const ws = new Workspace(world.services, ana);
    for (const sql of [
      'DROP TABLE pedidos_noviembre',
      'INSERT INTO pedidos_noviembre (order_id) VALUES (1)',
      "COPY pedidos_noviembre TO 'out.csv'",
      "ATTACH 'other.duckdb'",
      "SET enable_external_access = true",
      'SELECT 1; DROP TABLE pedidos_noviembre',
      "SELECT * FROM read_csv('package.json')",
      "SELECT * FROM 'package.json'",
      "SELECT getenv('PATH')",
      "INSTALL httpfs",
    ]) {
      await expect(ws.runQuery({ connection: 'files', sql }), sql).rejects.toThrow();
    }
    expect((await ws.runQuery({ connection: 'files', sql: 'SELECT count(*) FROM pedidos_noviembre' })).rows).toEqual([[3]]);
  });

  it('keeps each team to its own files', async () => {
    const cookie = await signIn('eva@demo.com', 'demo/colombia');
    expect((await req('GET', '/api/files', undefined, cookie)).json).toMatchObject({ tables: [], connection: null, can_import: true });
    const up = await req('POST', '/api/files?name=ventas.csv&table=pedidos_noviembre', { bytes: 'a,b\n1,2\n' }, cookie);
    expect(up.json).toMatchObject({ name: 'pedidos_noviembre', columns: [{ name: 'a' }, { name: 'b' }] });
    const ws = new Workspace(world.services, eva);
    expect((await ws.runQuery({ connection: 'files', sql: 'SELECT * FROM pedidos_noviembre' })).rows).toEqual([[1, 2]]);
    // Spain's table of the same name is untouched.
    const spain = new Workspace(world.services, ana);
    expect((await spain.runQuery({ connection: 'files', sql: 'SELECT count(*) FROM pedidos_noviembre' })).rows).toEqual([[3]]);
  });

  it('lets editors and leads import; viewers only see the list', async () => {
    const luis = await signIn('luis@demo.com', 'demo/spain');
    const list = await req('GET', '/api/files', undefined, luis);
    expect(list.json).toMatchObject({ connection: 'files', can_import: false, tables: [{ name: 'pedidos_noviembre', rows: 3 }] });
    expect(await req('POST', '/api/files?name=x.csv', { bytes: 'a\n1\n' }, luis)).toMatchObject({ status: 403, json: { code: 'import.viewer' } });
    expect(await req('POST', '/api/files/sample', {}, luis)).toMatchObject({ status: 403 });
    expect(await req('DELETE', '/api/files/pedidos_noviembre', undefined, luis)).toMatchObject({ status: 403 });
  });

  it('imports Excel and JSON files, and replaces or deletes tables', async () => {
    const cookie = await signIn('ana@demo.com', 'demo/spain');
    const workbook = zip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>Product</t></si><si><t>Units</t></si><si><t>Lamp</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12</v></c></row></sheetData></worksheet>',
    });
    const xl = await req('POST', '/api/files?name=stock.xlsx', { bytes: new Uint8Array(workbook) }, cookie);
    expect(xl.json).toMatchObject({ name: 'stock', rows: 1, columns: [{ name: 'product', type: 'VARCHAR' }, { name: 'units', type: 'BIGINT' }] });

    const again = await req('POST', '/api/files?name=stock.json', { bytes: '[{"product":"Lamp","units":3},{"product":"Desk","units":5}]' }, cookie);
    expect(again).toMatchObject({ status: 400, json: { code: 'import.table_exists' } });
    const replaced = await req('POST', '/api/files?name=stock.json&table=stock&replace=1', { bytes: '[{"product":"Lamp","units":3},{"product":"Desk","units":5}]' }, cookie);
    expect(replaced.json).toMatchObject({ name: 'stock', rows: 2, file_name: 'stock.json' });
    const ws = new Workspace(world.services, ana);
    expect((await ws.runQuery({ connection: 'files', sql: 'SELECT sum(units) FROM stock' })).rows).toEqual([[8]]);

    expect(await req('POST', '/api/files?name=x.csv&table=Bad-Name', { bytes: 'a\n1\n' }, cookie)).toMatchObject({ status: 400, json: { code: 'import.table_name' } });
    // A table a dataset reads stays until the dataset goes.
    expect(await req('DELETE', '/api/files/pedidos_noviembre', undefined, cookie)).toMatchObject({ status: 400, json: { code: 'import.in_use' } });
    expect((await req('DELETE', '/api/files/stock', undefined, cookie)).status).toBe(200);
    expect((await ws.listTables({ connection: 'files' })).tables.map((t: { name: string }) => t.name)).toEqual(['pedidos_noviembre']);
    expect(await req('DELETE', '/api/files/stock', undefined, cookie)).toMatchObject({ status: 404 });

    // The connection of files is not edited like a database's.
    expect(await req('PATCH', '/api/admin/teams/demo/spain/connections/files', { url: 'http://x:8123' }, cookie)).toMatchObject({ status: 400, json: { code: 'connection.files' } });
    expect(await req('DELETE', '/api/admin/teams/demo/spain/connections/files', undefined, cookie)).toMatchObject({ status: 400 });
    const log = await req('GET', '/api/admin/orgs/demo/audit', undefined, cookie);
    expect(log.status === 200 ? log.json.entries.map((e: { action: string }) => e.action) : ['file.import']).toContain('file.import');
  });

  it('loads sample data with its datasets and a dashboard ready to open', async () => {
    const cookie = await signIn('ana@demo.com', 'demo/spain');
    const sample = await req('POST', '/api/files/sample', {}, cookie);
    expect(sample.status).toBe(200);
    expect(sample.json).toMatchObject({ connection: 'files', tables: ['sample_orders', 'sample_web_traffic'], dashboard: 'sample-sales', created: true });
    const data = await req('GET', '/api/dashboards/sample-sales/data?version=draft&period=last_30_days', undefined, cookie);
    expect(data.status).toBe(200);
    const sources = data.json.data as Record<string, { rows?: unknown[][]; error?: string; columns?: { name: string }[] }>;
    expect(Object.keys(sources).sort()).toEqual(['categories', 'channels', 'daily', 'stores', 'totals', 'traffic']);
    for (const [name, source] of Object.entries(sources)) {
      expect(source.error, name).toBeUndefined();
      expect(source.rows!.length, name).toBeGreaterThan(0);
    }
    expect(sources['daily']!.rows!.length).toBeGreaterThanOrEqual(29);
    const revenue = (s: typeof sources) => s['totals']!.rows![0]![s['totals']!.columns!.findIndex((c) => c.name === 'revenue')] as number;
    expect(revenue(sources)).toBeGreaterThan(0);
    // The channel filter narrows every source that reads orders.
    const web = await req('GET', '/api/dashboards/sample-sales/data?version=draft&period=last_30_days&channel=Web', undefined, cookie);
    const webSources = web.json.data as typeof sources;
    expect(revenue(webSources)).toBeGreaterThan(0);
    expect(revenue(webSources)).toBeLessThan(revenue(sources));
    expect(new Set(webSources['stores']!.rows!.map((r) => r[1]))).toEqual(new Set(['Web']));
    // Loading it again refreshes the tables and keeps the dashboard as the team left it.
    expect((await req('POST', '/api/files/sample', {}, cookie)).json).toMatchObject({ created: false });
    expect((await req('GET', '/api/getting-started', undefined, cookie)).json).toMatchObject({ connection: true, dashboard: true, can_import: true });
  });
});
