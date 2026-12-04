import { describe, expect, it } from 'vitest';
import { checkParsedQuery, checkReadOnlySql, findPlaceholders, isValueType } from '../src/sql-guard.js';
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
    "SELECT * FROM merge('other_db', '.*')",
    "SELECT * FROM merge(REGEXP('.*'), '.*')",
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
