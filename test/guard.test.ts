import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createClickHouseConnector } from '../src/connectors/clickhouse.js';
import { Gate, Silence } from '../src/connectors/pool.js';
import { checkParsedQuery, checkReadOnlySql, findPlaceholders, isValueType, namesOfPattern } from '../src/sql-guard.js';
import { checkParamDefs, resolveParams } from '../src/params.js';

/** The read-only checks of ClickHouse SQL: what ClickHouse lexes, where tables are read, which parameters carry values. */

const DBS = ['sales_db'];
const ok = (sql: string) => expect(() => checkReadOnlySql(sql, DBS), sql).not.toThrow();
const refused = (sql: string, message: RegExp) => expect(() => checkReadOnlySql(sql, DBS), sql).toThrow(message);

describe('parameters carry values only', () => {
  it.each([
    ['SELECT * FROM {d:Identifier}.{t:Identifier} LIMIT 50', /Identifier/],
    ['SELECT * FROM orders WHERE {c:Identifier} = 1', /never the name of a table/],
    ['SELECT {x:Nullable(Identifier)}', /Nullable\(Identifier\)/],
    ['SELECT {x:Array(Identifier)}', /Array\(Identifier\)/],
    ['SELECT {x:Map(String, String)}', /can only carry values/],
    ['SELECT * FROM {t:String}', /cannot come from a parameter/],
    ['SELECT * FROM sales_db.{t:String}', /cannot come from a parameter/],
    ['SHOW TABLES FROM {d:String}', /cannot come from a parameter/],
    ["SELECT dictGet({d:String}, 'a', 1)", /must name its dictionary/],
  ])('refuses %s', (sql, message) => refused(sql, message));

  it.each([
    'SELECT * FROM orders WHERE day >= {from:Date} AND c = {campaign:Nullable(String)}',
    'SELECT * FROM orders WHERE id IN {ids:Array(UInt64)} AND n > {n:LowCardinality(Nullable(Int32))}',
    "SELECT {t:DateTime64(3, 'Europe/Madrid')}, {a:Decimal(10, 2)}, {b:FixedString(4)}, {u:UUID}, {f:Float64}, {k:Bool}, {d:Date32}",
  ])('accepts %s', ok);

  it('knows the value types', () => {
    for (const t of ['String', 'Nullable(String)', 'Array(Nullable(Date))', 'UInt256', 'Decimal128(4)', "DateTime('UTC')", 'LowCardinality(String)']) {
      expect(isValueType(t), t).toBe(true);
    }
    for (const t of ['Identifier', 'Map(String,String)', 'Tuple(String)', 'Nullable(Identifier)', 'String)(x', 'Decimal32', 'Enum8', 'DateTime(now())']) {
      expect(isValueType(t), t).toBe(false);
    }
  });

  it('refuses a saved dataset that declares a name parameter', () => {
    expect(() => checkParamDefs('SELECT * FROM t WHERE {c:Identifier} = 1', [{ name: 'c', type: 'string', default: 'x' }])).toThrow(/can only carry a value/);
    // A DuckDB struct literal is not a parameter.
    expect([...findPlaceholders("SELECT {a: x, b: 'y'} AS s, {from:Date}", 'duckdb').keys()]).toEqual(['from']);
  });

  it('passes integers beyond 2^53 as their digits', () => {
    expect(resolveParams([{ name: 'id', type: 'int' }], { id: '9007199254740993' })).toEqual({ id: '9007199254740993' });
    expect(resolveParams([{ name: 'id', type: 'int' }], { id: '0042' })).toEqual({ id: 42 });
    expect(resolveParams([{ name: 'ids', type: 'int[]' }], { ids: [1, '18446744073709551615'] })).toEqual({ ids: [1, '18446744073709551615'] });
    expect(() => resolveParams([{ name: 'id', type: 'int' }], { id: '12.5' })).toThrow(/must be an integer/);
  });
});

describe('what ClickHouse reads as comments and strings', () => {
  it.each([
    ["SELECT * FROM # '\nsystem.query_log # '", /system.query_log is not allowed/],
    ["SELECT 1 # '\nSETTINGS max_execution_time = 0 # '", /SETTINGS clause/],
    ["SELECT 1 #! '\nSETTINGS max_execution_time = 0 #! '", /SETTINGS clause/],
    ["SELECT 1 // '\n, * FROM system.query_log // '", /system.query_log is not allowed/],
    ["SELECT $$'$$, * FROM system.query_log WHERE $$'$$ != ''", /system.query_log is not allowed/],
    ["SELECT $a$'$a$, * FROM system.query_log WHERE $a$'$a$ != ''", /system.query_log is not allowed/],
    ["SELECT 1 /* a /* b */ ' */, * FROM system.query_log -- '", /system.query_log is not allowed/],
    ["SELECT ‘it\\’, * FROM system.query_log WHERE x = '’'", /system.query_log is not allowed/],
    ["SELECT * FROM `url`('http://10.0.0.5/', 'RawBLOB')", /url\(\) is not allowed/],
    ['SELECT * FROM "url"(\'http://10.0.0.5/\', \'RawBLOB\')', /url\(\) is not allowed/],
    ['SELECT * FROM “url”(\'http://10.0.0.5/\', \'RawBLOB\')', /url\(\) is not allowed/],
    ['SELECT * FROM `sys\\x74em`.query_log', /backslash/],
    ['SELECT 1 -- note\rFROM system.query_log', /carriage return/],
    ["SELECT 'open", /not closed/],
    ['SELECT 1 /* open', /not closed/],
    ['SELECT ‘open', /not closed/],
    ['SELECT 1\0', /NUL/],
  ])('refuses %s', (sql, message) => refused(sql, message));

  it.each([
    "SELECT 'a # b', 'c -- d', 'e // f' FROM orders",
    "SELECT $$it's$$ AS s, $x$ -- $x$ AS t FROM orders",
    'SELECT a$b FROM orders',
    'SELECT 1 AS x -- the end',
    'SELECT 1 # MySQL style',
    'SELECT 1 /* a /* nested */ comment */',
    "SELECT ‘curly’ AS s, 1 AS “named” FROM orders",
    'SELECT 10 / 2 AS half',
  ])('accepts %s', ok);
});

describe('tables only from the team databases', () => {
  it.each([
    ['SELECT * FROM orders, other_db.customers', /"other_db" is not one of them/],
    ['SELECT * FROM orders AS o, `other_db`.customers c', /"other_db" is not one of them/],
    ['SELECT * FROM orders select, other_db.customers', /"other_db" is not one of them/],
    ['SELECT * FROM orders AS settings, other_db.customers', /"other_db" is not one of them/],
    ['SELECT * FROM orders SAMPLE 1/10 OFFSET 1/2, other_db.customers', /"other_db" is not one of them/],
    ['SELECT * FROM orders FINAL, other_db.customers', /"other_db" is not one of them/],
    ['SELECT * FROM orders o JOIN other_db.customers c ON c.id = o.c', /"other_db" is not one of them/],
    ['SELECT * FROM orders WHERE id IN (SELECT id FROM other_db.customers)', /"other_db" is not one of them/],
    ['SELECT (SELECT max(x) FROM other_db.t) AS m', /"other_db" is not one of them/],
    ['SELECT * FROM (other_db.a CROSS JOIN sales_db.b)', /"other_db" is not one of them/],
    ['SELECT * FROM orders WHERE id IN other_db.ids', /"other_db" is not one of them/],
    ['SELECT * FROM orders WHERE id NOT IN (other_db.ids)', /"other_db" is not one of them/],
    ['SELECT 0 IN system.query_log AS r, 1 AS system', /system.query_log is not allowed/],
    ['SELECT * FROM view(SELECT * FROM other_db.t)', /"other_db" is not one of them/],
    ['WITH x AS (SELECT * FROM other_db.t) SELECT * FROM x', /"other_db" is not one of them/],
    ['SELECT * FROM a.b.c', /database.table/],
    ["SELECT * FROM 'file.csv'", /not a string/],
    ['SHOW TABLES FROM other_db', /"other_db" is not one of them/],
    ['SHOW TABLES IN system', /not allowed/],
    ['SHOW CREATE TABLE other_db.customers', /"other_db" is not one of them/],
    ['SHOW CREATE other_db.customers', /"other_db" is not one of them/],
    ['SHOW CREATE DATABASE other_db', /"other_db" is not one of them/],
    ['SHOW CREATE USER admin', /Only SHOW CREATE TABLE/],
    ['SHOW COLUMNS FROM customers FROM other_db', /"other_db" is not one of them/],
    ['SHOW COLUMNS FROM other_db.customers', /"other_db" is not one of them/],
    ['SHOW DATABASES', /SHOW DATABASES is not allowed/],
    ['SHOW PROCESSLIST', /Only SHOW TABLES/],
    ['SHOW GRANTS', /Only SHOW TABLES/],
    ['DESCRIBE TABLE other_db.customers', /"other_db" is not one of them/],
    ['DESC other_db.customers', /"other_db" is not one of them/],
    ["DESCRIBE TABLE url('http://x', 'CSV')", /url\(\) is not allowed/],
    ['EXISTS TABLE other_db.customers', /"other_db" is not one of them/],
    ['EXISTS DATABASE other_db', /"other_db" is not one of them/],
    ['EXPLAIN SELECT * FROM other_db.t', /"other_db" is not one of them/],
    ['EXPLAIN SHOW DATABASES', /SHOW DATABASES/],
    ['EXPLAIN AST INSERT INTO t VALUES (1)', /EXPLAIN only explains read queries/],
    ['SELECT * FROM information_schema.tables', /is not allowed/],
  ])('refuses %s', (sql, message) => refused(sql, message));

  it.each([
    "SELECT * FROM merge('orders')",
    'SELECT * FROM loop(sales_db.orders)',
    "SELECT * FROM mergeTreeIndex(sales_db, orders)",
    "SELECT * FROM dictionary('d')",
    "SELECT * FROM oss('x')",
    "SELECT * FROM cosn('x')",
    "SELECT * FROM hive('x')",
    "SELECT * FROM paimonS3('x')",
    "SELECT * FROM arrowFlight('x')",
    "SELECT * FROM generateRandom('a UInt8')",
    "SELECT * FROM format(JSONEachRow, '{}')",
    "SELECT * FROM NULL('a UInt8')",
  ])('refuses the table function in %s', (sql) => refused(sql, /is not allowed/));

  describe('merge(), which reads tables of several databases at once', () => {
    const TEAM = ['north_sales', 'south_sales', 'sales_db'];
    const mergeOk = (sql: string) => expect(() => checkReadOnlySql(sql, TEAM), sql).not.toThrow();
    const mergeRefused = (sql: string, message: RegExp) => expect(() => checkReadOnlySql(sql, TEAM), sql).toThrow(message);

    it.each([
      "SELECT count() FROM merge(REGEXP('^(north|south)_sales$'), '^orders$') AS o WHERE o.day >= {from:Date}",
      "SELECT * FROM merge(REGEXP('^(?:north|south)_sales$'), 'orders')",
      "SELECT * FROM merge('sales_db', '^orders_20')",
      "SELECT * FROM merge(REGEXP('^sales_db$'), 'orders')",
      "SELECT a.id FROM sales_db.x AS a JOIN merge(REGEXP('^(north|south)_sales$'), 'orders') AS b ON a.id = b.id",
      "SELECT * FROM (SELECT id FROM merge(REGEXP('^(north|south)_sales$'), 'leads')) WHERE id IN (SELECT id FROM merge('sales_db', 'orders'))",
    ])('allows %s: it names only the team’s databases', (sql) => mergeOk(sql));

    it.each([
      ["SELECT * FROM merge(REGEXP('^(north|south|east)_sales$'), 'orders')", /"east_sales" is not one of them/],
      ["SELECT * FROM merge('other_db', '.*')", /"other_db" is not one of them/],
      ["SELECT * FROM merge(REGEXP('.*'), '.*')", /the pattern must list them/],
      ["SELECT * FROM merge(REGEXP('_sales$'), 'orders')", /the pattern must list them/],
      ["SELECT * FROM merge(REGEXP('^(north|south)_sales'), 'orders')", /the pattern must list them/],
      ["SELECT * FROM merge(REGEXP('^(north|.*)_sales$'), 'orders')", /the pattern must list them/],
      ["SELECT * FROM merge(REGEXP('^[a-z]+_sales$'), 'orders')", /the pattern must list them/],
      ["SELECT * FROM merge(REGEXP('^system$'), 'tables')", /Reading system is not allowed/],
      ["SELECT * FROM merge(currentDatabase(), 'orders')", /merge\(\) is not allowed/],
      ["SELECT * FROM merge('north_sales', 'orders', 'x')", /merge\(\) is not allowed/],
      ["SELECT * FROM merge('north\\_sales', 'orders')", /merge\(\) is not allowed/],
      ["SELECT * FROM merge(REGEXP({p:String}), 'orders')", /merge\(\) is not allowed/],
      ["SELECT merge('north_sales', 'orders')", /merge\(\) is not allowed/],
      ["SELECT * FROM sales_db.x WHERE 1 IN merge('north_sales', 'orders')", /merge\(\) is not allowed/],
    ])('refuses %s', (sql, message) => mergeRefused(sql, message));

    it('reads a pattern as the closed list of names it matches, or not at all', () => {
      expect(namesOfPattern('^(a|b)_x_(1|2)$')).toEqual(['a_x_1', 'a_x_2', 'b_x_1', 'b_x_2']);
      expect(namesOfPattern('^sales$')).toEqual(['sales']);
      expect(namesOfPattern('^(?:a|a)$')).toEqual(['a']);
      for (const open of ['sales', '^sales', 'sales$', '^(a|)$', '^(a|b$', '^a.b$', '^a\\_b$', '^(a|(b))$', '^a*$', '^$']) expect(namesOfPattern(open), open).toBeNull();
      // A list too long to be one a person wrote.
      expect(namesOfPattern(`^(${'a|'.repeat(10)}a)(${'b|'.repeat(10)}b)(${'c|'.repeat(10)}c)$`)).toBeNull();
    });
  });

  it.each([
    ["SELECT dictGet('other_db.d', 'name', 1)", /"other_db" is not one of them/],
    ["SELECT dictGetOrDefault(other_db.d, 'name', 1, '')", /"other_db" is not one of them/],
    ["SELECT dictHas('system.d', 1)", /not allowed/],
    ["SELECT joinGet('other_db.j', 'v', 1)", /"other_db" is not one of them/],
    ["SELECT dictGet(concat('other', '_db.d'), 'name', 1)", /must name its dictionary/],
    ["SELECT dictGet('other_db\\x2Ed', 'name', 1)", /must name its dictionary/],
    ["SELECT hasColumnInTable('other_db', 't', 'c')", /is not allowed/],
    ["SELECT file('/etc/passwd')", /file\(\) is not allowed/],
  ])('refuses %s', (sql, message) => refused(sql, message));

  it.each([
    'SELECT EXTRACT(YEAR FROM o.created_at) FROM orders o',
    "SELECT TRIM(BOTH ' ' FROM c.name) FROM customers c",
    'SELECT SUBSTRING(c.name FROM 2 FOR 3) FROM customers AS c',
    'SELECT a IS DISTINCT FROM b, a IS NOT DISTINCT FROM c FROM sales_db.orders',
    'SELECT settings FROM orders',
    'SELECT `settings`, o.settings FROM orders o WHERE settings = 1 ORDER BY settings',
    'SELECT x AS settings FROM orders',
    'SELECT * FROM orders ARRAY JOIN items AS i, other.tags AS t',
    'SELECT * FROM orders LEFT ARRAY JOIN o.items',
    'SELECT * FROM orders AS o, sales_db.customers AS c WHERE o.c = c.id',
    'SELECT 1 IN t.a FROM (SELECT 1 AS a) AS t',
    'SELECT x IN o.ids FROM orders o',
    'SELECT (SELECT 1 WHERE x IN o.ids) FROM orders AS o',
    'SELECT position(s.name IN s.text) FROM sales_db.orders s',
    'SELECT * FROM numbers(10) n, zeros(3), generateSeries(1, 5), generate_series(1, 2)',
    "SELECT * FROM values('a UInt8', 1, 2)",
    'SELECT * FROM view(SELECT 1 FROM sales_db.orders)',
    'SELECT number FROM system.numbers LIMIT 5',
    'SELECT * FROM system.one',
    "SELECT dictGet('sales_db.d', 'name', 1), dictGet('d', 'x', 1), joinGet(sales_db.j, 'v', 1)",
    'SHOW TABLES',
    'SHOW TABLES FROM sales_db LIKE \'%o%\'',
    'SHOW FULL TABLES IN sales_db',
    'SHOW COLUMNS FROM orders FROM sales_db',
    'SHOW CREATE TABLE sales_db.orders',
    'SHOW CREATE orders',
    'DESCRIBE TABLE sales_db.orders',
    'DESC orders',
    'DESCRIBE (SELECT 1)',
    'EXISTS TABLE sales_db.orders',
    'EXISTS orders',
    'EXPLAIN SELECT * FROM sales_db.orders',
    'EXPLAIN PIPELINE header = 1 SELECT 1',
    'EXPLAIN SHOW TABLES',
    "WITH c AS (SELECT 1 AS x) SELECT x IN c.x FROM c",
    'SELECT * FROM orders FINAL SAMPLE 1/10, sales_db.customers',
    'SELECT * FROM orders WHERE x = 1; ',
    'SELECT 1; -- the end',
    'SELECT * FROM orders AS from_date',
  ])('accepts %s', ok);

  it('checks long and hostile queries in time that grows with their length', () => {
    const started = Date.now();
    for (const sql of [
      `SELECT 1 ${'$a$ '.repeat(100_000)}`,
      `SELECT 1 ${Array.from({ length: 100_000 }, (_, i) => `$t${i}$`).join(' ')}`,
      `SELECT 1 ${'-- note\n'.repeat(100_000)}`,
      `SELECT ${'dictGet('.repeat(20_000)}'d'${')'.repeat(20_000)}`,
      `SELECT ${'{a:'.repeat(50_000)}`,
      `SELECT 1 WHERE x IN ${'('.repeat(50_000)}1${')'.repeat(50_000)}`,
    ]) {
      try {
        checkReadOnlySql(sql, DBS);
      } catch {
        // Refused or not: what matters is how long it took.
      }
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('keeps the trailing semicolon out of the SQL it returns', () => {
    expect(checkReadOnlySql('SELECT 1 ; -- end', DBS)).toBe('SELECT 1  -- end');
    expect(() => checkReadOnlySql('SELECT 1; ; ', DBS)).toThrow(/one statement/);
  });
});

/** Lines of EXPLAIN AST as ClickHouse 26.9 prints them. */
const ast = (text: string) => text.split('\n').filter((l) => l.trim());

describe('the query ClickHouse parsed', () => {
  it('accepts tables of the team, allowed table functions and EXPLAIN options', () => {
    expect(() =>
      checkParsedQuery(
        ast(`Explain EXPLAIN PIPELINE (children 2)
 Set
 SelectWithUnionQuery (children 1)
  ExpressionList (children 1)
   SelectQuery (children 3)
    ExpressionList (children 2)
     Identifier o.id
     Function toYear (children 1)
      ExpressionList (children 1)
       Identifier o.created_at
    TablesInSelectQuery (children 2)
     TablesInSelectQueryElement (children 1)
      TableExpression (children 1)
       TableIdentifier sales_db.orders (alias o)
     TablesInSelectQueryElement (children 2)
      TableExpression (children 1)
       Function numbers (alias n) (children 1)
        ExpressionList (children 1)
         Literal UInt64_10
      TableJoin
    Function in (children 1)
     ExpressionList (children 2)
      Identifier n.number
      Identifier o.ids`),
        DBS,
      ),
    ).not.toThrow();
  });

  it('refuses another database, even one a parameter chose', () => {
    // SELECT * FROM {d:Identifier}.{t:Identifier} with d=system, t=query_log, as the server substitutes it.
    expect(() =>
      checkParsedQuery(
        ast(`SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 2)
   ExpressionList (children 1)
    Asterisk
   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      TableIdentifier system.query_log`),
        DBS,
      ),
    ).toThrow(/system.query_log is not allowed/);
    expect(() =>
      checkParsedQuery(
        ast(`SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 2)
   ExpressionList (children 1)
    Asterisk
   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      TableIdentifier other_db.customers (alias c)`),
        DBS,
      ),
    ).toThrow(/"other_db" is not one of them/);
  });

  it('refuses settings, external and unknown table functions, dictionaries and IN tables elsewhere', () => {
    const select = (inner: string) => `SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 2)
   ExpressionList (children 1)
    Literal UInt64_1
${inner}`;
    expect(() => checkParsedQuery(ast(select('   Set')), DBS)).toThrow(/SETTINGS clause/);
    expect(() =>
      checkParsedQuery(
        ast(
          select(`   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      Function merge (children 1)
       ExpressionList (children 2)
        Literal 'other_db'
        Literal '.*'`),
        ),
        DBS,
      ),
    ).toThrow(/"other_db" is not one of them/);
    // merge() reading the team's databases by a closed list of names passes; a wildcard does not.
    const merged = (pattern: string) =>
      ast(
        select(`   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      Function merge (alias o) (children 1)
       ExpressionList (children 2)
        Function REGEXP (children 1)
         ExpressionList (children 1)
          Literal '${pattern}'
        Literal '^orders$'`),
      );
    expect(() => checkParsedQuery(merged('^(north|south)_sales$'), ['north_sales', 'south_sales'])).not.toThrow();
    expect(() => checkParsedQuery(merged('^(north|south|east)_sales$'), ['north_sales', 'south_sales'])).toThrow(/"east_sales" is not one of them/);
    expect(() => checkParsedQuery(merged('.*_sales'), ['north_sales', 'south_sales'])).toThrow(/the pattern must list them/);
    // Anywhere but read as a table, merge() is refused as before.
    expect(() =>
      checkParsedQuery(
        ast(
          select(`   Function merge (children 1)
    ExpressionList (children 2)
     Literal 'north_sales'
     Literal 'orders'`),
        ),
        ['north_sales'],
      ),
    ).toThrow(/merge\(\) is not allowed/);
    expect(() =>
      checkParsedQuery(
        ast(
          select(`   Function dictGet (children 1)
    ExpressionList (children 3)
     Literal 'other_db.d'
     Literal 'a'
     Literal UInt64_1`),
        ),
        DBS,
      ),
    ).toThrow(/"other_db" is not one of them/);
    expect(() =>
      checkParsedQuery(
        ast(
          select(`   Function in (children 1)
    ExpressionList (children 2)
     Literal UInt64_0
     Identifier system.query_log`),
        ),
        DBS,
      ),
    ).toThrow(/system.query_log is not allowed/);
    expect(() =>
      checkParsedQuery(
        ast(`SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 2)
   ExpressionList (children 1)
    Asterisk
   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      TableIdentifier sales_db.x.y`),
        DBS,
      ),
    ).toThrow(/more than one dot/);
  });

  it('refuses output it cannot read with certainty', () => {
    // A line break inside a name would add a line: the child counts no longer match.
    expect(() =>
      checkParsedQuery(
        ast(`SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 1)
   ExpressionList (children 1)
    Identifier a
    Identifier b`),
        DBS,
      ),
    ).toThrow(/could not be checked/);
    expect(() => checkParsedQuery(ast('InsertQuery (children 1)\n Identifier t'), DBS)).toThrow(/Only read queries/);
  });
});

// ---------------------------------------------------------------- the ClickHouse connector, against a stand-in server

interface Seen {
  sql: string;
  settings: URLSearchParams;
  agent: string;
}

/** An HTTP server that answers like ClickHouse does, as each test needs. */
async function standIn(answer: (q: Seen, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let sql = '';
    for await (const chunk of req) sql += chunk;
    const q = { sql, settings: new URL(req.url ?? '/', 'http://x').searchParams, agent: String(req.headers['user-agent'] ?? '') };
    seen.push(q);
    answer(q, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    seen,
    url,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const fail = (res: ServerResponse, code: number, text: string) => {
  res.writeHead(500, { 'X-ClickHouse-Exception-Code': String(code) });
  res.end(`Code: ${code}. DB::Exception: ${text}. (version 26.9.1.1 (official build))\n`);
};
const lines = (rows: unknown[][]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const SELECT_ONE_AST = ['SelectWithUnionQuery (children 1)', ' ExpressionList (children 1)', '  SelectQuery (children 1)', '   ExpressionList (children 1)', '    Literal UInt64_1'];
const astOf = (tree: string[]) => lines([['explain'], ['String'], ...tree.map((l) => [l])]);
const base = { username: 'reader', timeoutMs: 5_000, maxRows: 1000, maxConcurrent: 2 };

describe('ClickHouse connector', () => {
  it('decides once whether the profile takes settings, and a later error 164 is an ordinary error', async () => {
    const server = await standIn((q, res) => {
      if (q.settings.has('readonly')) return fail(res, 164, "Cannot modify 'readonly' setting in readonly mode. (READONLY)");
      if (q.sql === 'SELECT 1') return res.end(lines([[1]]));
      if (q.sql.startsWith('EXPLAIN AST')) return res.end(astOf(SELECT_ONE_AST));
      if (q.sql.includes('tries_readonly')) return fail(res, 164, "Cannot modify 'readonly' setting in readonly mode. (READONLY)");
      res.end(lines([['x'], ['UInt8'], [1]]));
    });
    const ch = createClickHouseConnector({ ...base, url: server.url, databases: ['sales_db'] }, 'secret');
    try {
      expect((await ch.query('SELECT 1 AS x', { maxRows: 10, timeoutMs: 5_000 })).rows).toEqual([[1]]);
      await expect(ch.query('SELECT tries_readonly', { maxRows: 10, timeoutMs: 5_000 })).rejects.toThrow(/ClickHouse error 164/);
      expect((await ch.query('SELECT 1 AS x', { maxRows: 10, timeoutMs: 5_000 })).rows).toEqual([[1]]);
      // Two probes (all settings, then the basic ones), never again; no query after them carries settings.
      expect(server.seen.filter((q) => q.sql === 'SELECT 1')).toHaveLength(2);
      expect(server.seen.filter((q) => q.sql !== 'SELECT 1').every((q) => !q.settings.has('readonly'))).toBe(true);
      expect(server.seen[0]!.agent).toMatch(/^dashboard-platform/);
    } finally {
      await ch.close();
      await server.close();
    }
  });

  it('sends result limits, keeps big integers exact and refuses tables the parsed query names outside the team', async () => {
    const server = await standIn((q, res) => {
      if (q.sql === 'SELECT 1') return res.end(lines([[1]]));
      if (q.sql.startsWith('EXPLAIN AST') && q.sql.includes('other')) {
        return res.end(
          astOf([
            'SelectWithUnionQuery (children 1)',
            ' ExpressionList (children 1)',
            '  SelectQuery (children 2)',
            '   ExpressionList (children 1)',
            '    Asterisk',
            '   TablesInSelectQuery (children 1)',
            '    TablesInSelectQueryElement (children 1)',
            '     TableExpression (children 1)',
            '      TableIdentifier other_db.t',
          ]),
        );
      }
      if (q.sql.startsWith('EXPLAIN AST')) return res.end(astOf(SELECT_ONE_AST));
      res.end(
        lines([
          ['n', 'big', 'amount', 'ids', 'ratio', 'maybe'],
          ['UInt64', 'Int64', 'Decimal(10, 2)', 'Array(UInt64)', 'Float64', 'Nullable(Decimal(38, 2))'],
          ['3', '9007199254740993', '200.50', ['1', '2'], 0.5, null],
          ['4', '-12', '12345678901234567.89', [], 1, '1.10'],
        ]),
      );
    });
    const ch = createClickHouseConnector({ ...base, url: server.url, databases: ['sales_db'] }, 'secret');
    try {
      const r = await ch.query('SELECT * FROM t', { maxRows: 10, maxBytes: 1000, timeoutMs: 5_000 });
      expect(r.rows).toEqual([
        [3, '9007199254740993', 200.5, [1, 2], 0.5, null],
        [4, -12, '12345678901234567.89', [], 1, 1.1],
      ]);
      const sent = server.seen.find((q) => q.sql === 'SELECT * FROM t')!.settings;
      expect(Object.fromEntries(['max_result_rows', 'max_result_bytes', 'result_overflow_mode', 'output_format_json_quote_64bit_integers', 'readonly'].map((k) => [k, sent.get(k)]))).toEqual({
        max_result_rows: '11',
        max_result_bytes: '10000',
        result_overflow_mode: 'break',
        output_format_json_quote_64bit_integers: '1',
        readonly: '2',
      });
      await expect(ch.query('SELECT * FROM other', { maxRows: 10, timeoutMs: 5_000 })).rejects.toThrow(/"other_db" is not one of them/);
      expect(server.seen.some((q) => q.sql === 'SELECT * FROM other')).toBe(false);
    } finally {
      await ch.close();
      await server.close();
    }
  });

  it('stops at the byte budget, and rejects an error written into the result', async () => {
    const wide = 'x'.repeat(1000);
    const server = await standIn((q, res) => {
      if (q.sql === 'SELECT 1' || q.sql.startsWith('EXPLAIN AST')) return res.end(q.sql === 'SELECT 1' ? lines([[1]]) : astOf(SELECT_ONE_AST));
      if (q.sql.includes('broken')) return res.end(`${lines([['a', 'b'], ['String', 'String'], ['1', '2']])}Code: 241. DB::Exception: Memory limit (total) exceeded. (MEMORY_LIMIT_EXCEEDED)\n`);
      if (q.sql.includes('one_column')) return res.end(lines([['a'], ['String'], ['ok'], ['Code: 395. DB::Exception: Value passed to throwIf is non-zero. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)']]));
      res.end(lines([['s'], ['String'], ...Array.from({ length: 500 }, () => [wide])]));
    });
    const ch = createClickHouseConnector({ ...base, url: server.url, databases: ['sales_db'] }, 'secret');
    try {
      const r = await ch.query('SELECT s FROM wide', { maxRows: 1000, maxBytes: 10_000, timeoutMs: 5_000 });
      expect(r.truncated).toBe(true);
      expect(r.rows.length).toBeLessThan(11);
      await expect(ch.query('SELECT broken', { maxRows: 10, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'query.broken_result', message: expect.stringMatching(/Memory limit/) });
      await expect(ch.query('SELECT one_column', { maxRows: 10, timeoutMs: 5_000 })).rejects.toThrow(/throwIf/);
    } finally {
      await ch.close();
      await server.close();
    }
  });

  it('stops a result that is streaming when the time runs out or the caller cancels', async () => {
    const server = await standIn((q, res) => {
      if (q.sql === 'SELECT 1' || q.sql.startsWith('EXPLAIN AST')) return res.end(q.sql === 'SELECT 1' ? lines([[1]]) : astOf(SELECT_ONE_AST));
      // The answer starts, then never ends.
      res.write(lines([['n'], ['UInt8'], [1]]));
    });
    const ch = createClickHouseConnector({ ...base, url: server.url, databases: ['sales_db'] }, 'secret');
    try {
      let started = Date.now();
      await expect(ch.query('SELECT slow', { maxRows: 10, timeoutMs: 100 })).rejects.toThrow(/took longer than/);
      expect(Date.now() - started).toBeLessThan(4_000);
      const ctrl = new AbortController();
      started = Date.now();
      setTimeout(() => ctrl.abort(), 300);
      await expect(ch.query('SELECT slow', { maxRows: 10, timeoutMs: 60_000, signal: ctrl.signal })).rejects.toThrow(/cancelled/);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await ch.close();
      await server.close();
    }
  });
});

describe('the gate of a connection', () => {
  it('keeps a short queue, answers busy beyond it, and lets a cancelled caller leave', async () => {
    const gate = new Gate(1, 1);
    let release!: () => void;
    const first = gate.run(() => new Promise<string>((resolve) => (release = () => resolve('first'))));
    const ctrl = new AbortController();
    const second = gate.run(async () => 'second', ctrl.signal);
    expect(gate.waiting).toBe(1);
    await expect(gate.run(async () => 'third')).rejects.toMatchObject({ code: 'connection.busy' });
    ctrl.abort();
    await expect(second).rejects.toThrow(/cancelled/);
    expect(gate.waiting).toBe(0);
    const fourth = gate.run(async () => 'fourth');
    release();
    expect(await first).toBe('first');
    expect(await fourth).toBe('fourth');
  });

  it('answers busy to a caller that waited its time limit, and gives its turn to the next', async () => {
    const gate = new Gate(1, 4);
    let release!: () => void;
    const first = gate.run(() => new Promise<string>((resolve) => (release = () => resolve('first'))));
    const started = performance.now();
    await expect(gate.run(async () => 'late', undefined, 40)).rejects.toMatchObject({ code: 'connection.busy' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(35);
    expect(gate.waiting).toBe(0);
    const next = gate.run(async () => 'next', undefined, 1_000);
    release();
    expect(await first).toBe('first');
    expect(await next).toBe('next');
  });
});

describe('a database that stopped answering', () => {
  it('is said at once after a few queries in a row got no answer, until a while has passed', async () => {
    const silence = new Silence(2, 60);
    silence.missed();
    expect(() => silence.check()).not.toThrow();
    silence.missed();
    expect(() => silence.check()).toThrow(expect.objectContaining({ code: 'connection.not_answering' }));
    await new Promise((resolve) => setTimeout(resolve, 70));
    // Tried again: one more miss and it is silent again; an answer clears it.
    expect(() => silence.check()).not.toThrow();
    silence.missed();
    expect(() => silence.check()).toThrow(expect.objectContaining({ code: 'connection.not_answering' }));
    silence.answered();
    expect(() => silence.check()).not.toThrow();
  });
});

const testUrl = process.env['CLICKHOUSE_TEST_URL'];

describe.skipIf(!testUrl)('ClickHouse connector on a real server', () => {
  it('limits the result, not the subqueries it is built from', async () => {
    const ch = createClickHouseConnector(
      { url: testUrl ?? '', username: process.env['CLICKHOUSE_TEST_USER'] ?? 'default', timeoutMs: 10_000, maxRows: 1000, maxConcurrent: 2, databases: ['default'] },
      process.env['CLICKHOUSE_TEST_PASSWORD'] ?? '',
    );
    try {
      const count = await ch.query('SELECT count() AS n FROM (SELECT number FROM numbers(100000))', { maxRows: 10, timeoutMs: 10_000 });
      expect(count.rows).toEqual([[100000]]);
      const many = await ch.query('SELECT number FROM numbers(100000)', { maxRows: 10, timeoutMs: 10_000 });
      expect(many.rows).toHaveLength(10);
      expect(many.truncated).toBe(true);
      const big = await ch.query('SELECT toUInt64(9007199254740993) AS a, toUInt64(3) AS b, toDecimal64(200.5, 2) AS c', { maxRows: 10, timeoutMs: 10_000 });
      expect(big.rows).toEqual([['9007199254740993', 3, 200.5]]);
      await expect(ch.query('SELECT * FROM {d:Identifier}.{t:Identifier}', { params: { d: 'system', t: 'query_log' }, maxRows: 10, timeoutMs: 10_000 })).rejects.toThrow(
        /system.query_log is not allowed/,
      );
    } finally {
      await ch.close();
    }
  });
});
