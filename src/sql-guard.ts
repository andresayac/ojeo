import { UserError } from './errors.js';

/**
 * Checks done before a query reaches a database. They are a second line of
 * defence: the real boundary is the connection's credential, which must be
 * read-only and limited to the team's databases.
 *
 * The SQL is split into tokens the way ClickHouse's own lexer splits it
 * (comments with --, #, // and nested block comments, strings with ', ‘’ and
 * $tag$ heredocs, names with `, " and “”), so that text the database reads as
 * code is never mistaken for a comment or a string here, and the other way
 * round. Where the text could be read two ways, the query is refused.
 */

export type SqlDialect = 'clickhouse' | 'duckdb' | 'postgres' | 'mysql';

const ALLOWED_START = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'EXISTS']);

/** Table functions a query may read from: they make rows, they reach no data. */
export const TABLE_FUNCTIONS = new Set(['numbers', 'numbers_mt', 'zeros', 'zeros_mt', 'generateseries', 'generate_series', 'values', 'view']);

/** Functions that read outside the connection (other servers, files, URLs, other databases), wherever they appear. */
const EXTERNAL_FN =
  /^(url|urlcluster|s3|s3cluster|gcs|file|filecluster|hdfs|hdfscluster|remote|remotesecure|cluster|clusterallreplicas|mysql|postgresql|mongodb|redis|sqlite|jdbc|odbc|executable|input|azureblobstorage\w*|iceberg\w*|deltalake\w*|hudi\w*|dictionary|merge|loop|mergetreeindex|mergetreeprojection|oss|cosn|hive|paimon\w*|arrowflight|ytsaurus|catboostevaluate|hascolumnintable)$/;

/** Names a merge() pattern may list: a database name has nothing that a regular expression reads otherwise. */
const PLAIN_NAME = /^[A-Za-z0-9_]+$/;
/** More databases than this behind one merge() is not a list the platform checks. */
const MAX_MERGE_DATABASES = 100;

/**
 * The databases a ClickHouse merge() database pattern matches, when it is a
 * closed list of names: '^sales$', '^(north|south)_sales$',
 * '^(?:north|south)$'. null for any other pattern (a wildcard, a class, a
 * repeat), whose databases cannot be known before the query runs.
 */
export function namesOfPattern(pattern: string): string[] | null {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return null;
  const body = pattern.slice(1, -1);
  let names = [''];
  for (let i = 0; i < body.length; ) {
    const c = body[i]!;
    if (PLAIN_NAME.test(c)) {
      names = names.map((n) => n + c);
      i += 1;
      continue;
    }
    if (c !== '(') return null;
    const start = body.startsWith('?:', i + 1) ? i + 3 : i + 1;
    const end = body.indexOf(')', start);
    if (end < 0) return null;
    const alternatives = body.slice(start, end).split('|');
    if (!alternatives.every((a) => PLAIN_NAME.test(a))) return null;
    names = names.flatMap((n) => alternatives.map((a) => n + a));
    if (names.length > MAX_MERGE_DATABASES) return null;
    i = end + 1;
  }
  return names[0] ? [...new Set(names)] : null;
}

/**
 * Checks the databases a merge() reads, named as 'database' or as
 * REGEXP('^(a|b)$'): each must be one of the team's. A pattern that is not a
 * closed list of names is refused, since it could match any database.
 */
function checkMergeDatabases(first: { name: string } | { pattern: string }, databases: readonly string[]): void {
  const names = 'name' in first ? [first.name] : namesOfPattern(first.pattern);
  if (!names) {
    throw refuse(
      `merge() reads the databases its pattern matches, so the pattern must list them: REGEXP('^(${databases.slice(0, 2).join('|') || 'db_a|db_b'})$'), or one database by name. Wildcards are not allowed: they could reach databases this team cannot read.`,
    );
  }
  for (const db of names) {
    if (SYSTEM_DATABASES.has(db.toLowerCase())) throw refuse(`Reading ${db} is not allowed. Use the list_tables and describe_table tools to explore the schema.`);
    if (!databases.includes(db)) throw notTeamDatabase(db, databases);
  }
}

/** System tables that only make rows. */
const SYSTEM_TABLES = new Set(['one', 'numbers', 'numbers_mt', 'zeros', 'zeros_mt']);
const SYSTEM_DATABASES = new Set(['system', 'information_schema']);

/** Functions whose first argument names a dictionary or a table: database.name. */
const NAMED_OBJECT_FN = /^(dict\w*|joinget|joingetornull)$/;
/** Functions that use FROM inside their parentheses: EXTRACT(YEAR FROM d), TRIM(BOTH ' ' FROM s), SUBSTRING(s FROM 2). */
const FROM_SYNTAX_FN = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'OVERLAY']);
/**
 * Keywords that end a list of tables after FROM. ClickHouse never takes them
 * as an alias without AS (checked on 26.9), so "FROM t where, db.x" cannot
 * hide a table. SELECT is not one: "FROM t select, db.x" reads db.x.
 */
const END_OF_TABLES = new Set([
  'WHERE', 'PREWHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'WINDOW', 'QUALIFY',
  'FORMAT', 'INTO', 'ARRAY', 'SETTINGS',
]);

// ---------------------------------------------------------------- tokens

type TokenKind = 'word' | 'ident' | 'string' | 'number' | 'symbol' | 'param';

interface Token {
  kind: TokenKind;
  /** The token as written. */
  text: string;
  /** A word in upper case, a quoted name without its quotes, a parameter's name. */
  value: string;
  start: number;
  end: number;
  /** The type of a {name:Type} parameter. */
  type?: string;
}

const refuse = (message: string) => new UserError(message);
const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_$]/;
const DUCK_WORD_START = /[\p{L}_]/u;
const DUCK_WORD_CHAR = /[\p{L}\p{N}_$]/u;
const TWO_CHAR_SYMBOLS = new Set(['::', '==', '!=', '<>', '<=', '>=', '||', '->']);

/** End (exclusive) of a quoted token that starts at `i`, or -1 when it is not closed. */
function quotedEnd(sql: string, i: number, quote: string, backslash: boolean): number {
  let j = i + 1;
  while (j < sql.length) {
    const c = sql[j];
    if (backslash && c === '\\') {
      j += 2;
      continue;
    }
    if (c === quote) {
      if (sql[j + 1] === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return -1;
}

/** The $tag$ that starts at `p` ($$, $a$, $x_1$), if one does. */
function tagAt(sql: string, p: number): string | undefined {
  let k = p + 1;
  while (k < sql.length && /[A-Za-z0-9_]/.test(sql[k]!)) k += 1;
  return sql[k] === '$' ? sql.slice(p, k + 1) : undefined;
}

/**
 * $tag$...$tag$ strings (ClickHouse's heredocs, DuckDB's dollar quoting): a
 * tag opens one when the same tag appears again anywhere after it. Where each
 * tag appears is indexed once, so a query full of unclosed tags is still read
 * in time that grows with its length.
 */
class Heredocs {
  readonly #sql: string;
  #where: Map<string, number[]> | undefined;

  constructor(sql: string) {
    this.#sql = sql;
  }

  /** End of the string that starts at `i`, or -1. */
  end(i: number): number {
    const tag = tagAt(this.#sql, i);
    if (!tag) return -1;
    if (!this.#where) {
      this.#where = new Map();
      for (let p = this.#sql.indexOf('$'); p >= 0; p = this.#sql.indexOf('$', p + 1)) {
        const found = tagAt(this.#sql, p);
        if (found) {
          const list = this.#where.get(found);
          if (list) list.push(p);
          else this.#where.set(found, [p]);
        }
      }
    }
    const list = this.#where.get(tag)!;
    // The first appearance that starts after the opening tag ends.
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]! < i + tag.length) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length ? list[lo]! + tag.length : -1;
  }
}

function numberEnd(sql: string, i: number): number {
  let j = i;
  const digits = (re: RegExp) => {
    while (j < sql.length && re.test(sql[j]!)) j += 1;
  };
  if (sql[i] === '0' && /[xX]/.test(sql[i + 1] ?? '')) {
    j = i + 2;
    digits(/[0-9A-Fa-f]/);
    if (sql[j] === '.') {
      j += 1;
      digits(/[0-9A-Fa-f]/);
    }
    if (/[pP]/.test(sql[j] ?? '')) {
      j += 1;
      if (/[+-]/.test(sql[j] ?? '')) j += 1;
      digits(/[0-9]/);
    }
    return j;
  }
  if (sql[i] === '0' && /[bB]/.test(sql[i + 1] ?? '') && /[01]/.test(sql[i + 2] ?? '')) {
    j = i + 2;
    digits(/[01]/);
    return j;
  }
  digits(/[0-9]/);
  if (sql[j] === '.') {
    j += 1;
    digits(/[0-9]/);
  }
  if (/[eE]/.test(sql[j] ?? '')) {
    j += 1;
    if (/[+-]/.test(sql[j] ?? '')) j += 1;
    digits(/[0-9]/);
  }
  return j;
}

/** The text inside quotes: a doubled quote is one quote; with backslash escapes, \x is x (approximately). */
function unquote(raw: string, quote: string, backslash: boolean): string {
  const inner = raw.slice(1, -1);
  let out = '';
  for (let k = 0; k < inner.length; k++) {
    const c = inner[k]!;
    if (backslash && c === '\\' && k + 1 < inner.length) {
      out += inner[k + 1];
      k += 1;
    } else if (c === quote && inner[k + 1] === quote) {
      out += quote;
      k += 1;
    } else out += c;
  }
  return out;
}

/**
 * The tokens of a query, without comments and spaces. ClickHouse's rules:
 * comments --, # and // to the end of the line, /* nested *\/; strings in
 * '…' (with \ escapes), ‘…’ and $tag$…$tag$; names in `…`, "…" and “…”.
 * DuckDB's and PostgreSQL's: comments -- and /* nested *\/; strings '…'
 * (backslashes as written, except in E'…') and $tag$…$tag$; names "…".
 * MySQL's: comments -- followed by a space, # and /* *\/ that do not nest;
 * strings '…' and "…" with \ escapes; names `…`.
 */
function lex(sql: string, dialect: SqlDialect): Token[] {
  const ch = dialect === 'clickhouse';
  const my = dialect === 'mysql';
  const tokens: Token[] = [];
  const n = sql.length;
  const heredocs = new Heredocs(sql);
  let i = 0;
  const push = (kind: TokenKind, end: number, value?: string) => {
    const text = sql.slice(i, end);
    tokens.push({ kind, text, value: value ?? text, start: i, end });
    i = end;
  };
  while (i < n) {
    const c = sql[i]!;
    const d = sql[i + 1];
    if (c === '\0') throw refuse('The SQL contains a NUL character. Remove it and send the query again.');
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    // MySQL reads -- as a comment only before a space or a control character; "--1" is minus minus one.
    if (my && c === '-' && d === '-' && i + 2 < n && !/[\s\u0000-\u001f]/.test(sql[i + 2]!)) {
      throw refuse('Write a space after -- to start a comment, or use /* … */.');
    }
    if ((c === '-' && d === '-') || ((ch || my) && c === '#') || (ch && c === '/' && d === '/')) {
      let j = sql.indexOf('\n', i);
      if (j < 0) j = n;
      const cr = sql.slice(i, j).indexOf('\r');
      if (cr >= 0 && i + cr < j - 1) {
        throw refuse('A comment in the SQL contains a carriage return (\\r) that does not end the line. Use \\n or \\r\\n line breaks.');
      }
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      // MySQL runs what is inside /*! … */ (and /*M! … */ on MariaDB): it is code, not a comment.
      if (my && (sql[i + 2] === '!' || (sql[i + 2] === 'M' && sql[i + 3] === '!'))) {
        throw refuse('Comments that MySQL runs as code (/*! … */) are not allowed. Write the SQL itself.');
      }
      if (my) {
        // MySQL's comments do not nest: the first */ ends them.
        const close = sql.indexOf('*/', i + 2);
        if (close < 0) throw refuse('A /* comment in the SQL is not closed with */.');
        i = close + 2;
        continue;
      }
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      if (depth > 0) throw refuse('A /* comment in the SQL is not closed with */.');
      i = j;
      continue;
    }
    if (c === "'" || (my && c === '"')) {
      // DuckDB and PostgreSQL read backslashes literally, except in E'…' strings; MySQL escapes with them.
      const prev = tokens.at(-1);
      const escapes = ch || my || (prev?.end === i && prev.kind === 'word' && prev.value.toUpperCase() === 'E');
      const j = quotedEnd(sql, i, c, escapes);
      if (j < 0) throw refuse(`A string in the SQL is not closed: a quote (${c}) is missing.`);
      push('string', j, unquote(sql.slice(i, j), c, escapes));
      continue;
    }
    if (my && c === '`') {
      // MySQL's quoted names take no backslash escapes; a doubled ` is one.
      const j = quotedEnd(sql, i, c, false);
      if (j < 0) throw refuse('A name in the SQL is not closed: a ` is missing.');
      push('ident', j, unquote(sql.slice(i, j), c, false));
      continue;
    }
    if (c === '"' || (ch && c === '`')) {
      const j = quotedEnd(sql, i, c, ch);
      if (j < 0) throw refuse(`A name in the SQL is not closed: a ${c} is missing.`);
      const raw = sql.slice(i, j);
      // ClickHouse turns \x into other characters, and a line break in a name could pass for a new line of its parsed query.
      if (ch && /[\u0000-\u001f\\]/.test(raw)) {
        throw refuse(`The quoted name ${raw.slice(0, 60)} contains a backslash or a control character. Write names without them.`);
      }
      push('ident', j, unquote(raw, c, false));
      continue;
    }
    if (ch && (c === '‘' || c === '“')) {
      const close = c === '‘' ? '’' : '”';
      const j = sql.indexOf(close, i + 1);
      if (j < 0) throw refuse(`A ${c}…${close} quote in the SQL is not closed. Use plain quotes: '…' for text, \`…\` for names.`);
      const inner = sql.slice(i + 1, j);
      if (c === '“' && /[\u0000-\u001f]/.test(inner)) throw refuse('A quoted name in the SQL contains a control character. Write names without them.');
      push(c === '‘' ? 'string' : 'ident', j + 1, inner);
      continue;
    }
    if (c === '$') {
      // MySQL has no $tag$ strings: $name is a name there.
      const j = my ? -1 : heredocs.end(i);
      if (j >= 0) {
        const tag = sql.indexOf('$', i + 1) - i + 1;
        push('string', j, sql.slice(i + tag, j - tag));
        continue;
      }
      if (d !== undefined && /[A-Za-z0-9_]/.test(d)) {
        let k = i + 1;
        while (k < n && WORD_CHAR.test(sql[k]!)) k += 1;
        push('word', k);
        continue;
      }
      push('symbol', i + 1);
      continue;
    }
    if (/[0-9]/.test(c)) {
      push('number', numberEnd(sql, i));
      continue;
    }
    if (ch ? WORD_START.test(c) : DUCK_WORD_START.test(c)) {
      let k = i + 1;
      while (k < n && (ch ? WORD_CHAR : DUCK_WORD_CHAR).test(sql[k]!)) k += 1;
      const text = sql.slice(i, k);
      push('word', k, text);
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (TWO_CHAR_SYMBOLS.has(two)) {
      push('symbol', i + 2);
      continue;
    }
    // Code points outside the BMP come as two halves: keep them together.
    push('symbol', i + (c.codePointAt(0)! > 0xffff ? 2 : 1));
  }
  return tokens;
}

const isWord = (t: Token | undefined, ...words: string[]) => t?.kind === 'word' && words.includes(t.value.toUpperCase());
const isSymbol = (t: Token | undefined, s: string) => t?.kind === 'symbol' && t.text === s;
const isName = (t: Token | undefined): t is Token => t?.kind === 'word' || t?.kind === 'ident';
const upper = (t: Token | undefined) => (t?.kind === 'word' ? t.value.toUpperCase() : '');

// ---------------------------------------------------------------- parameter types

/** Value types, with the SQL names ClickHouse also takes for them (INT is Int32, TEXT is String, TIMESTAMP is DateTime…). */
const SIMPLE_VALUE_TYPES =
  /^(string|uuid|bool|boolean|date|date32|datetime|datetime64|float32|float64|u?int(8|16|32|64|128|256)|decimal(32|64|128|256)?|int|integer|bigint|smallint|tinyint|float|double|real|varchar|text|timestamp)$/;
const TIME_ZONE = "'[A-Za-z0-9_/+\\-]{1,64}'";

/**
 * Whether a {name:Type} placeholder carries a value. Parameters never carry
 * names (Identifier) or anything else ClickHouse would put into the query as code.
 */
export function isValueType(type: string): boolean {
  const t = type.replace(/\s+/g, '');
  const m = /^([A-Za-z][A-Za-z0-9]*)(?:\((.*)\))?$/.exec(t);
  if (!m) return false;
  const name = m[1]!.toLowerCase();
  const args = m[2];
  if (args === undefined) return SIMPLE_VALUE_TYPES.test(name) && !/^decimal(32|64|128|256)$/.test(name);
  switch (name) {
    case 'nullable':
    case 'lowcardinality':
    case 'array':
      return isValueType(args);
    case 'fixedstring':
      return /^\d{1,5}$/.test(args);
    case 'decimal':
      return /^\d{1,2}(,\d{1,2})?$/.test(args);
    case 'decimal32':
    case 'decimal64':
    case 'decimal128':
    case 'decimal256':
      return /^\d{1,2}$/.test(args);
    case 'datetime':
      return new RegExp(`^${TIME_ZONE}$`).test(args);
    case 'datetime64':
      return new RegExp(`^\\d(,${TIME_ZONE})?$`).test(args);
    default:
      return false;
  }
}

interface Placeholder {
  name: string;
  type: string;
  /** Index of the first and last token of {name:Type}. */
  from: number;
  to: number;
  start: number;
  end: number;
}

/** Every {name:Type} in the tokens: a name, a colon, a type with balanced parentheses, a closing brace. */
function placeholderShapes(sql: string, tokens: Token[]): Placeholder[] {
  const out: Placeholder[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!isSymbol(tokens[i], '{') || !isName(tokens[i + 1]) || !isSymbol(tokens[i + 2], ':')) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[i + 1]!.value)) continue;
    let depth = 0;
    let j = i + 3;
    for (; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (isSymbol(t, '(')) depth += 1;
      else if (isSymbol(t, ')')) depth -= 1;
      else if (isSymbol(t, '{') || isSymbol(t, ';') || depth < 0) {
        j = tokens.length;
        break;
      } else if (isSymbol(t, '}') && depth === 0) break;
    }
    if (j >= tokens.length || j === i + 3) continue;
    const type = sql.slice(tokens[i + 2]!.end, tokens[j]!.start).trim();
    // A type starts with a letter: {a: 1} or {a: 'x'} is a DuckDB struct, not a parameter.
    if (!/^[A-Za-z]/.test(type)) continue;
    out.push({ name: tokens[i + 1]!.value, type, from: i, to: j, start: tokens[i]!.start, end: tokens[j]!.end });
  }
  return out;
}

/** Replaces each {name:Type} by one 'param' token. ClickHouse placeholders must carry values. */
function collapseParams(sql: string, tokens: Token[], strict: boolean): Token[] {
  const shapes = placeholderShapes(sql, tokens);
  if (!shapes.length) return tokens;
  const out: Token[] = [];
  let next = 0;
  for (const p of shapes) {
    if (strict && !isValueType(p.type)) {
      throw refuse(
        `The parameter {${p.name}:${p.type}} has the type ${p.type}. Parameters can only carry values (String, Int64, Float64, Decimal, Date, DateTime, Bool, UUID, or these in Nullable(…) or Array(…)), never the name of a table, column or database. Write names in the SQL itself.`,
      );
    }
    if (!isValueType(p.type)) continue;
    out.push(...tokens.slice(next, p.from));
    out.push({ kind: 'param', text: sql.slice(p.start, p.end), value: p.name, start: p.start, end: p.end, type: p.type });
    next = p.to + 1;
  }
  out.push(...tokens.slice(next));
  return out;
}

/** A saved dataset a query selects from, written {{dataset:name}}: where it is in the SQL. */
export interface DatasetRef {
  name: string;
  start: number;
  end: number;
}

/**
 * The saved datasets a query is built on, written {{dataset:name}} outside
 * strings and comments, read with the dialect's rules. The name is as written:
 * whoever expands it says when there is no such dataset.
 */
export function findDatasetRefs(sql: string, dialect: SqlDialect = 'clickhouse'): DatasetRef[] {
  const tokens = lex(sql, dialect);
  const out: DatasetRef[] = [];
  for (let i = 0; i + 6 < tokens.length; i++) {
    const [a, b, word, colon, name, c, d] = tokens.slice(i, i + 7);
    if (!isSymbol(a, '{') || !isSymbol(b, '{') || upper(word) !== 'DATASET' || !isSymbol(colon, ':') || !isName(name) || !isSymbol(c, '}') || !isSymbol(d, '}')) continue;
    out.push({ name: name.kind === 'word' ? name.text : name.value, start: a!.start, end: d!.end });
    i += 6;
  }
  return out;
}

/** An argument of an application's tool read as a table: a value as written, or a parameter of the dataset. */
export type AppArg = { value: string | number | boolean | null } | { param: string; type: string };

/** A tool of one of the team's applications a query reads as a table: {{app:application.tool(argument = value, …)}}. */
export interface AppRef {
  app: string;
  tool: string;
  args: Record<string, AppArg>;
  start: number;
  end: number;
}

const APP_REF_HELP = 'Write {{app:application.tool}}, or {{app:application.tool(argument = value, other = {parameter:Type})}} with values as texts in quotes, numbers, true, false or null.';

/** The application, tool and arguments of a reference, as written between "{{app:" and "}}". */
function parseAppCall(text: string): Omit<AppRef, 'start' | 'end'> {
  const bad = (why: string) =>
    new UserError(`The reference {{app:${text.trim().slice(0, 120)}}} cannot be read: ${why} ${APP_REF_HELP}`, 'invalid', 'dataset.app_ref', { p1: text.trim().slice(0, 120), p2: why });
  const m = /^\s*([a-z][a-z0-9_]*)\.([A-Za-z0-9_.-]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(text);
  if (!m) throw bad('it names no application and tool.');
  const args: Record<string, AppArg> = {};
  const body = m[3] ?? '';
  const n = body.length;
  let i = 0;
  const skip = () => {
    while (i < n && /\s/.test(body[i]!)) i++;
  };
  skip();
  while (i < n) {
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i))?.[0];
    if (!name) throw bad('an argument has no name.');
    if (Object.hasOwn(args, name)) throw bad(`the argument ${name} is given twice.`);
    i += name.length;
    skip();
    if (body[i] !== '=') throw bad(`write ${name} = value.`);
    i += 1;
    skip();
    if (body[i] === "'") {
      let j = i + 1;
      let s = '';
      for (; j < n; j++) {
        if (body[j] !== "'") s += body[j];
        else if (body[j + 1] === "'") {
          s += "'";
          j += 1;
        } else break;
      }
      if (j >= n) throw bad(`the text of ${name} is not closed.`);
      args[name] = { value: s };
      i = j + 1;
    } else if (body[i] === '{') {
      const p = /^\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z][^{}]*?)\s*\}/.exec(body.slice(i));
      if (!p) throw bad(`the parameter of ${name} is not written {name:Type}.`);
      args[name] = { param: p[1]!, type: p[2]! };
      i += p[0].length;
    } else {
      const lit = /^(-?\d+(?:\.\d+)?|true|false|null)(?![A-Za-z0-9_])/i.exec(body.slice(i));
      if (!lit) throw bad(`the value of ${name} is not a text in quotes, a number, true, false, null or a parameter.`);
      const w = lit[1]!.toLowerCase();
      args[name] = { value: w === 'true' ? true : w === 'false' ? false : w === 'null' ? null : Number(lit[1]) };
      i += lit[0].length;
    }
    skip();
    if (i < n) {
      if (body[i] !== ',') throw bad('separate the arguments with commas.');
      i += 1;
      skip();
    }
  }
  return { app: m[1]!, tool: m[2]!, args };
}

/**
 * The tools of the team's applications a query reads as tables, written
 * {{app:application.tool(…)}} outside strings and comments. Whether the
 * application and tool exist, and may be read, is said by whoever runs it.
 */
export function findAppRefs(sql: string, dialect: SqlDialect = 'duckdb'): AppRef[] {
  const tokens = lex(sql, dialect);
  const out: AppRef[] = [];
  for (let i = 0; i + 3 < tokens.length; i++) {
    const [a, b, word, colon] = tokens.slice(i, i + 4);
    if (!isSymbol(a, '{') || !isSymbol(b, '{') || upper(word) !== 'APP' || !isSymbol(colon, ':')) continue;
    let depth = 0;
    let j = i + 4;
    for (; j + 1 < tokens.length; j++) {
      const t = tokens[j]!;
      if (isSymbol(t, '(')) depth += 1;
      else if (isSymbol(t, ')')) depth -= 1;
      else if (depth === 0 && isSymbol(t, '}') && isSymbol(tokens[j + 1], '}')) break;
    }
    if (j + 1 >= tokens.length) throw new UserError(`A reference to an application is not closed with }}. ${APP_REF_HELP}`, 'invalid', 'dataset.app_ref_open');
    out.push({ ...parseAppCall(sql.slice(colon!.end, tokens[j]!.start)), start: a!.start, end: tokens[j + 1]!.end });
    i = j + 1;
  }
  return out;
}

/**
 * Query parameters written as {name:Type} that carry a value, outside strings
 * and comments, read with the dialect's rules. A struct literal such as
 * DuckDB's {a: 1} is not one.
 */
export function findPlaceholders(sql: string, dialect: SqlDialect = 'clickhouse'): Map<string, string> {
  const found = new Map<string, string>();
  for (const p of placeholderShapes(sql, lex(sql, dialect))) {
    if (isValueType(p.type) && !found.has(p.name)) found.set(p.name, p.type);
  }
  return found;
}

/** {name:Type} placeholders whose type is not a value type, such as {t:Identifier}. */
export function findNameParameters(sql: string, dialect: SqlDialect = 'clickhouse'): { name: string; type: string }[] {
  return placeholderShapes(sql, lex(sql, dialect))
    .filter((p) => !isValueType(p.type))
    .map(({ name, type }) => ({ name, type }));
}

/**
 * The SQL with each {name:Type} that carries a value replaced, for connectors
 * that bind parameters their own way (DuckDB). Text in strings and comments
 * is left alone.
 */
export function replacePlaceholders(sql: string, dialect: SqlDialect, replace: (name: string, type: string) => string): string {
  let out = '';
  let at = 0;
  for (const p of placeholderShapes(sql, lex(sql, dialect))) {
    if (!isValueType(p.type)) continue;
    out += sql.slice(at, p.start) + replace(p.name, p.type);
    at = p.end;
  }
  return out + sql.slice(at);
}

// ---------------------------------------------------------------- read-only checks

function databaseList(databases: readonly string[]): string {
  return databases.map((d) => `"${d}"`).join(', ') || '(none)';
}

function notTeamDatabase(db: string, databases: readonly string[]): UserError {
  return refuse(`This team can only read the databases ${databaseList(databases)}. "${db}" is not one of them.`);
}

/** A table named database.table: the database must be one of the team's, or a system table that only makes rows. */
function checkTable(db: string, table: string, databases: readonly string[], rules: Rules = CLICKHOUSE_RULES): void {
  const lower = db.toLowerCase();
  if (rules.systemDatabases.has(lower)) {
    if (lower === 'system' && rules.systemTables.has(table)) return;
    throw refuse(`Reading ${db}.${table} is not allowed. Use the list_tables and describe_table tools to explore the schema.`);
  }
  if (!databases.includes(db)) throw notTeamDatabase(db, databases);
}

/** A name written as 'database.name' in a string, as dictGet and joinGet take it. */
function splitQualified(text: string): string[] | null {
  if (/[`"\\\s]/.test(text) || !text) return null;
  const parts = text.split('.');
  return parts.length <= 2 && parts.every(Boolean) ? parts : null;
}

/** Leading "(" and a trailing ";" are fine; any other ";" starts a second statement. */
function prepare(sql: string, dialect: SqlDialect): { text: string; tokens: Token[] } {
  let text = sql.trim();
  if (!text) throw refuse('The SQL is empty.');
  let tokens = lex(text, dialect);
  const last = tokens.at(-1);
  if (isSymbol(last, ';')) {
    text = (text.slice(0, last!.start) + text.slice(last!.end)).trim();
    tokens = lex(text, dialect);
  }
  if (!tokens.length) throw refuse('The SQL is empty: it only has comments.');
  if (tokens.some((t) => isSymbol(t, ';'))) throw refuse('Send one statement at a time: remove the ";" between statements.');
  return { text, tokens };
}

interface Frame {
  /** The function whose parentheses these are (upper case), or '' for a subquery or a group. */
  fn: string;
  /** FROM words seen directly inside. */
  froms: number;
  select: boolean;
  /** Inside a list of tables after FROM or JOIN, where a comma starts another table. */
  tables: boolean;
  /** A SAMPLE clause of the last table, whose OFFSET does not end the list. */
  sampled?: boolean;
  /** These parentheses are a table (a subquery, joined tables, a table function's arguments): an alias may follow. */
  table: boolean;
  /** Names and aliases of the tables read directly inside. */
  aliases: Set<string>;
  parent: Frame | undefined;
}

/** Words ClickHouse never takes as an alias written without AS. */
const NOT_ALIAS = new Set([
  'ALL', 'ANTI', 'ANY', 'ARRAY', 'AS', 'ASOF', 'BETWEEN', 'CROSS', 'FINAL', 'FORMAT', 'FROM', 'FULL', 'GLOBAL', 'GROUP', 'HAVING',
  'ILIKE', 'INNER', 'INTO', 'JOIN', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'OFFSET', 'ON', 'ONLY', 'ORDER', 'PREWHERE', 'RIGHT', 'SAMPLE',
  'SEMI', 'SETTINGS', 'UNION', 'USING', 'WHERE', 'WINDOW', 'QUALIFY', 'WITH', 'INTERSECT', 'EXCEPT', 'PASTE', 'LOCAL', 'NATURAL', 'OUTER',
]);

/**
 * What the table check knows of a database's language: how a statement may
 * start, which databases are its catalog, which table functions only make
 * rows, which functions reach outside the connection, and the words around
 * tables. ClickHouse's are the ones the check was written for.
 */
interface Rules {
  start: ReadonlySet<string>;
  /** The statements allowed, for the message that refuses another. */
  startList: string;
  systemDatabases: ReadonlySet<string>;
  /** Tables of the system database that only make rows (ClickHouse's system.one). */
  systemTables: ReadonlySet<string>;
  tableFunctions: ReadonlySet<string>;
  tableFunctionList: string;
  externalFn: RegExp;
  /** Functions whose first argument names a dictionary or a table (ClickHouse's dictGet). */
  namedObjectFn: RegExp | null;
  notAlias: ReadonlySet<string>;
  endOfTables: ReadonlySet<string>;
  /** Words written before a table without being one: PostgreSQL's LATERAL and ONLY. */
  beforeTable: ReadonlySet<string>;
  /** Words that join tables as JOIN does: MySQL's STRAIGHT_JOIN. */
  joins: ReadonlySet<string>;
  /** ClickHouse's SHOW, DESCRIBE, EXISTS and EXPLAIN, and its SETTINGS clause. */
  clickhouse: boolean;
  /** Unqualified table names with this beginning are the catalog's (PostgreSQL's pg_ views reached through the search path). */
  catalogPrefix?: string;
  /** A function named database.function must be in one of these databases, or the team's. */
  functionSchemas?: ReadonlySet<string>;
}

const CLICKHOUSE_RULES: Rules = {
  start: ALLOWED_START,
  startList: 'SELECT, WITH, SHOW, DESCRIBE, EXPLAIN',
  systemDatabases: SYSTEM_DATABASES,
  systemTables: SYSTEM_TABLES,
  tableFunctions: TABLE_FUNCTIONS,
  tableFunctionList: 'numbers, zeros, generateSeries, values, view',
  externalFn: EXTERNAL_FN,
  namedObjectFn: NAMED_OBJECT_FN,
  notAlias: NOT_ALIAS,
  endOfTables: END_OF_TABLES,
  beforeTable: new Set(),
  joins: new Set(['JOIN']),
  clickhouse: true,
};

/** Words that never alias a table without AS in PostgreSQL and MySQL. */
const SQL_NOT_ALIAS = new Set([
  'ALL', 'AS', 'CROSS', 'EXCEPT', 'FETCH', 'FOR', 'FORCE', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IGNORE', 'INNER', 'INTERSECT', 'INTO', 'JOIN',
  'LATERAL', 'LEFT', 'LIMIT', 'LOCK', 'NATURAL', 'NOT', 'OFFSET', 'ON', 'ORDER', 'OUTER', 'PARTITION', 'RETURNING', 'RIGHT', 'STRAIGHT_JOIN',
  'TABLESAMPLE', 'UNION', 'USE', 'USING', 'WHERE', 'WINDOW', 'WITH',
]);
const SQL_END_OF_TABLES = new Set(['WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'WINDOW', 'FETCH', 'FOR', 'INTO', 'QUALIFY', 'LOCK']);

/**
 * PostgreSQL: one SELECT, WITH or VALUES, tables in the team's schemas (and
 * the catalog never), set-returning functions that work on values, and none
 * of the functions that read files, other servers or run SQL written in a
 * string (query_to_xml), or change settings.
 */
const POSTGRES_RULES: Rules = {
  start: new Set(['SELECT', 'WITH', 'VALUES']),
  startList: 'SELECT, WITH, VALUES',
  systemDatabases: new Set(['pg_catalog', 'information_schema', 'pg_toast']),
  systemTables: new Set(),
  tableFunctions: new Set([
    'generate_series', 'generate_subscripts', 'unnest', 'regexp_matches', 'regexp_split_to_table', 'string_to_table',
    'json_each', 'json_each_text', 'jsonb_each', 'jsonb_each_text', 'json_array_elements', 'json_array_elements_text',
    'jsonb_array_elements', 'jsonb_array_elements_text', 'json_to_record', 'json_to_recordset', 'jsonb_to_record', 'jsonb_to_recordset',
    'json_object_keys', 'jsonb_object_keys', 'jsonb_path_query',
  ]),
  tableFunctionList: 'generate_series, unnest, regexp_split_to_table, json(b)_each, json(b)_array_elements, json(b)_to_recordset',
  externalFn:
    /^(dblink\w*|pg_read_\w+|pg_ls_\w+|pg_stat_file|pg_file_\w+|pg_logdir_ls|lo_\w+|set_config|query_to_xml\w*|table_to_xml\w*|schema_to_xml\w*|database_to_xml\w*|cursor_to_xml\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_promote|pg_import_system_collations|pg_create_\w+|pg_drop_\w+|pg_replication_\w+|txid_current|pg_current_xact_id|nextval|setval)$/,
  namedObjectFn: null,
  notAlias: SQL_NOT_ALIAS,
  endOfTables: SQL_END_OF_TABLES,
  beforeTable: new Set(['LATERAL', 'ONLY']),
  joins: new Set(['JOIN']),
  clickhouse: false,
  catalogPrefix: 'pg_',
  functionSchemas: new Set(['pg_catalog']),
};

/**
 * MySQL and MariaDB: one SELECT or WITH, tables in the team's databases (the
 * catalogs never), JSON_TABLE as the only table function, no LOAD_FILE, and
 * functions of the team's databases only.
 */
const MYSQL_RULES: Rules = {
  start: new Set(['SELECT', 'WITH']),
  startList: 'SELECT, WITH',
  systemDatabases: new Set(['information_schema', 'mysql', 'performance_schema', 'sys']),
  systemTables: new Set(),
  tableFunctions: new Set(['json_table']),
  tableFunctionList: 'JSON_TABLE',
  externalFn: /^(load_file|sys_exec|sys_eval|sys_get|sys_set|lib_mysqludf_\w+|get_lock|release_lock|release_all_locks|is_used_lock|is_free_lock|master_pos_wait|source_pos_wait)$/,
  namedObjectFn: null,
  notAlias: SQL_NOT_ALIAS,
  endOfTables: SQL_END_OF_TABLES,
  beforeTable: new Set(['LATERAL']),
  joins: new Set(['JOIN', 'STRAIGHT_JOIN']),
  clickhouse: false,
  functionSchemas: new Set(),
};

class ClickHouseCheck {
  readonly #t: Token[];
  readonly #databases: readonly string[];
  readonly #r: Rules;
  readonly #tablePositions = new Set<number>();
  /** Opening parentheses that belong to a table. */
  readonly #tableParens = new Set<number>();
  /** Tokens where a merge() read as a table starts, its databases checked. */
  readonly #merges = new Set<number>();
  /** "IN x.y": a table, unless x names a table of the query in scope (then y is its column). */
  readonly #inNames: { db: string; table: string; frame: Frame }[] = [];

  constructor(tokens: Token[], databases: readonly string[], rules: Rules = CLICKHOUSE_RULES) {
    this.#t = tokens;
    this.#databases = databases;
    this.#r = rules;
  }

  run(): void {
    this.#statement();
    this.#walk();
    for (const { db, table, frame } of this.#inNames) {
      if (!this.#r.systemDatabases.has(db.toLowerCase()) && !this.#databases.includes(db)) {
        let scope: Frame | undefined = frame;
        while (scope && !scope.aliases.has(db)) scope = scope.parent;
        if (scope) continue;
      }
      checkTable(db, table, this.#databases, this.#r);
    }
  }

  /** The alias after a table that ends before token k, recorded in the frame that reads it. */
  #alias(k: number, frame: Frame | undefined): void {
    if (!frame) return;
    const t = this.#t;
    const a = isWord(t[k], 'AS') ? t[k + 1] : t[k];
    if (a && (a.kind === 'ident' || (a.kind === 'word' && (isWord(t[k], 'AS') || !this.#r.notAlias.has(upper(a)))))) frame.aliases.add(a.value);
  }

  #mustBeTeamDatabase(t: Token | undefined): void {
    if (!t) return;
    if (t.kind === 'param') throw refuse('A database cannot come from a parameter. Write its name in the SQL.');
    if (!isName(t)) return;
    const db = t.value;
    if (this.#r.systemDatabases.has(db.toLowerCase())) throw refuse(`Reading ${db} is not allowed. Use the list_tables and describe_table tools to explore the schema.`);
    if (!this.#databases.includes(db)) throw notTeamDatabase(db, this.#databases);
  }

  /** The kind of statement, and the places where SHOW, DESCRIBE and EXISTS name a database or a table. */
  #statement(): void {
    const t = this.#t;
    let s = 0;
    while (isSymbol(t[s], '(')) s += 1;
    const first = t[s];
    const word = upper(first);
    if (!this.#r.start.has(word)) {
      throw refuse(`Only read queries are allowed (${this.#r.startList}). This one starts with "${first?.text.slice(0, 20) ?? ''}".`);
    }
    if (this.#r.clickhouse) this.#statementAt(s);
  }

  #statementAt(s: number): void {
    const t = this.#t;
    switch (upper(t[s])) {
      case 'SHOW':
        this.#show(s + 1);
        return;
      case 'DESCRIBE':
      case 'DESC': {
        const k = isWord(t[s + 1], 'TABLE') ? s + 2 : s + 1;
        this.#tablePositions.add(k);
        return;
      }
      case 'EXISTS': {
        let k = s + 1;
        if (isWord(t[k], 'TEMPORARY')) k += 1;
        if (isWord(t[k], 'DATABASE')) {
          this.#mustBeTeamDatabase(t[k + 1]);
          return;
        }
        if (isWord(t[k], 'TABLE', 'VIEW', 'DICTIONARY')) k += 1;
        this.#tablePositions.add(k);
        return;
      }
      case 'EXPLAIN': {
        let k = s + 1;
        while (isWord(t[k], 'AST', 'SYNTAX', 'QUERY', 'TREE', 'PLAN', 'PIPELINE', 'ESTIMATE', 'TABLE', 'OVERRIDE', 'CURRENT', 'TRANSACTION')) k += 1;
        // EXPLAIN's own options: name = value, …
        while (isName(t[k]) && isSymbol(t[k + 1], '=')) {
          k += 3;
          if (isSymbol(t[k], ',')) k += 1;
        }
        while (isSymbol(t[k], '(')) k += 1;
        if (!t[k]) return;
        const inner = upper(t[k]);
        if (inner === 'SELECT' || inner === 'WITH') return;
        if (inner === 'SHOW' || inner === 'DESCRIBE' || inner === 'DESC' || inner === 'EXISTS') {
          this.#statementAt(k);
          return;
        }
        throw refuse('EXPLAIN only explains read queries (SELECT, WITH, SHOW, DESCRIBE).');
      }
    }
  }

  #show(k: number): void {
    const t = this.#t;
    while (isWord(t[k], 'FULL', 'EXTENDED')) k += 1;
    const what = upper(t[k]);
    if (what === 'TABLES') {
      if (isWord(t[k + 1], 'FROM', 'IN')) this.#mustBeTeamDatabase(t[k + 2]);
      return;
    }
    if (['COLUMNS', 'FIELDS', 'INDEX', 'INDEXES', 'INDICES', 'KEYS'].includes(what)) {
      if (!isWord(t[k + 1], 'FROM', 'IN')) return;
      const end = this.#tableAt(k + 2);
      if (isWord(t[end], 'FROM', 'IN')) this.#mustBeTeamDatabase(t[end + 1]);
      return;
    }
    if (what === 'CREATE') {
      let j = k + 1;
      if (isWord(t[j], 'TEMPORARY')) j += 1;
      if (isWord(t[j], 'DATABASE')) {
        this.#mustBeTeamDatabase(t[j + 1]);
        return;
      }
      if (isWord(t[j], 'TABLE', 'VIEW', 'DICTIONARY')) j += 1;
      else if (!(isName(t[j]) && (t[j + 1] === undefined || isSymbol(t[j + 1], '.')))) {
        throw refuse('Only SHOW CREATE TABLE, VIEW or DICTIONARY is allowed.');
      }
      this.#tablePositions.add(j);
      return;
    }
    if (what === 'DATABASES') {
      throw refuse(`SHOW DATABASES is not allowed: this team reads the databases ${databaseList(this.#databases)}. Use list_tables to see their tables.`);
    }
    throw refuse('Only SHOW TABLES, SHOW COLUMNS and SHOW CREATE TABLE are allowed. To explore the data use list_tables and describe_table.');
  }

  /**
   * A table where the query reads one: a name, database.name, a table
   * function from the allowed list, or parentheses (a subquery or joined
   * tables). Returns the index after it.
   */
  #tableAt(j: number, frame?: Frame): number {
    const t = this.#t;
    const tok = t[j];
    if (!tok) return j;
    if (isSymbol(tok, '(')) {
      // (SELECT …) is a subquery; (a JOIN b ON …) starts with a table.
      if (!isWord(t[j + 1], 'SELECT', 'WITH', 'EXPLAIN')) this.#tablePositions.add(j + 1);
      this.#tableParens.add(j);
      return j;
    }
    if (tok.kind === 'param') throw refuse('A table cannot come from a parameter. Write its name in the SQL.');
    if (tok.kind === 'string') throw refuse(`Name a table, not a string: ${tok.text.slice(0, 60)} cannot be read as a table.`);
    if (!isName(tok)) return j;
    if (tok.kind === 'word' && ['SELECT', 'WITH'].includes(upper(tok))) return j;
    // LATERAL (SELECT …), ONLY t: the table comes after the word.
    if (tok.kind === 'word' && this.#r.beforeTable.has(upper(tok)) && t[j + 1] && !isSymbol(t[j + 1], '.') && !isSymbol(t[j + 1], ',')) {
      return this.#tableAt(j + 1, frame);
    }
    if (isSymbol(t[j + 1], '(')) {
      const fn = tok.value.toLowerCase();
      // ClickHouse's merge() reads tables of several databases at once: allowed when it names only the team's.
      if (fn === 'merge' && this.#r.clickhouse && this.#merge(j)) {
        this.#merges.add(j);
        this.#tableParens.add(j + 1);
        return j + 1;
      }
      if (!this.#r.tableFunctions.has(fn)) {
        throw refuse(
          `The table function ${tok.value}() is not allowed: queries may only read the databases of this connection. Table functions that only make rows are allowed: ${this.#r.tableFunctionList}.`,
        );
      }
      this.#tableParens.add(j + 1);
      return j + 1;
    }
    const parts: string[] = [tok.value];
    let k = j + 1;
    while (isSymbol(t[k], '.')) {
      const part = t[k + 1];
      if (part?.kind === 'param') throw refuse('A table cannot come from a parameter. Write its name in the SQL.');
      if (!isName(part)) break;
      parts.push(part.value);
      k += 2;
    }
    if (isSymbol(t[k], '(')) throw refuse(`${parts.join('.')}(…) cannot be read as a table: table functions are written without a database.`);
    if (parts.length > 2) throw refuse(`${parts.join('.')} is not a table name: write tables as table or database.table.`);
    if (parts.length === 2) checkTable(parts[0]!, parts[1]!, this.#databases, this.#r);
    // PostgreSQL finds its catalog's views (pg_user, pg_stat_activity…) without a schema.
    const prefix = this.#r.catalogPrefix;
    if (parts.length === 1 && prefix && parts[0]!.toLowerCase().startsWith(prefix)) {
      throw refuse(`Reading ${parts[0]} is not allowed: it belongs to the database's catalog. Use the list_tables and describe_table tools to explore the schema.`);
    }
    frame?.aliases.add(parts.at(-1)!);
    this.#alias(k, frame);
    return k;
  }

  #walk(): void {
    const t = this.#t;
    const root: Frame = { fn: '', froms: 0, select: false, tables: false, table: false, aliases: new Set(), parent: undefined };
    const frames: Frame[] = [root];
    for (let i = 0; i < t.length; i++) {
      const tok = t[i]!;
      const frame = frames.at(-1)!;
      const prev = t[i - 1];
      if (this.#tablePositions.has(i)) this.#tableAt(i, frame);

      if (tok.kind === 'symbol') {
        if (tok.text === '(') {
          frames.push({
            fn: isName(prev) && !isSymbol(t[i - 2], '.') ? prev.value.toUpperCase() : '',
            froms: 0,
            select: false,
            tables: false,
            table: this.#tableParens.has(i),
            aliases: new Set(),
            parent: frame,
          });
        } else if (tok.text === ')') {
          if (frames.length > 1) {
            const closed = frames.pop()!;
            // (SELECT …) AS s, numbers(10) n: the alias belongs to the query around them.
            if (closed.table) this.#alias(i + 1, frames.at(-1));
          }
        } else if (tok.text === ',' && frame.tables) {
          this.#tablePositions.add(i + 1);
        }
        continue;
      }

      // A word after "." or "AS" is a name (db.settings, x AS from), not a keyword.
      if (tok.kind === 'word' && !isSymbol(prev, '.') && !isWord(prev, 'AS')) {
        const w = upper(tok);
        // SAMPLE 1/10 OFFSET 1/2 belongs to the table before it: "FROM t SAMPLE 1/10 OFFSET 1/2, db.x" goes on listing tables.
        if (this.#r.clickhouse && w === 'SAMPLE' && frame.tables) frame.sampled = true;
        else if (w === 'OFFSET' && frame.sampled) frame.sampled = false;
        else if (this.#r.endOfTables.has(w)) frame.tables = false;
        // MySQL's STRAIGHT_JOIN joins tables as JOIN does; "SELECT STRAIGHT_JOIN …" is a hint, not a join.
        if (w !== 'JOIN' && this.#r.joins.has(w) && !isWord(prev, 'SELECT')) {
          frame.tables = true;
          this.#tablePositions.add(i + 1);
        }
        switch (w) {
          case 'FROM': {
            const distinct = isWord(prev, 'DISTINCT') && (isWord(t[i - 2], 'IS') || (isWord(t[i - 2], 'NOT') && isWord(t[i - 3], 'IS')));
            if (distinct) break;
            if (FROM_SYNTAX_FN.has(frame.fn) && frame.froms === 0 && !frame.select) {
              frame.froms += 1;
              break;
            }
            frame.froms += 1;
            frame.tables = true;
            this.#tablePositions.add(i + 1);
            break;
          }
          case 'JOIN':
            if (this.#r.clickhouse && isWord(prev, 'ARRAY')) {
              // ARRAY JOIN takes columns, not tables.
              frame.tables = false;
            } else {
              frame.tables = true;
              this.#tablePositions.add(i + 1);
            }
            break;
          case 'SELECT':
            frame.select = true;
            break;
          case 'SETTINGS':
            // The clause is SETTINGS name = value; a column named settings is not followed by "name =".
            if (this.#r.clickhouse && isName(t[i + 1]) && (isSymbol(t[i + 2], '=') || isSymbol(t[i + 2], '=='))) {
              throw refuse('The SETTINGS clause is not allowed: limits and settings belong to the connection. Remove it and try again.');
            }
            break;
          case 'INTO':
            if (isWord(t[i + 1], 'OUTFILE')) throw refuse('INTO OUTFILE is not allowed: results are returned to you, not written to files.');
            // SELECT … INTO makes a table (PostgreSQL) or writes to variables and files (MySQL).
            if (!this.#r.clickhouse) throw refuse('SELECT … INTO is not allowed: results are returned to you, never stored.');
            break;
          case 'IN': {
            // The right side of IN is a list, a subquery or a table: "IN db.t" and "IN (db.t)" read a table.
            if (frame.fn === 'POSITION') break;
            let k = i + 1;
            let open = 0;
            while (isSymbol(t[k], '(')) {
              k += 1;
              open += 1;
            }
            if (isName(t[k]) && isSymbol(t[k + 1], '.') && isName(t[k + 2]) && !isSymbol(t[k + 3], '(') && !isSymbol(t[k + 3], '.')) {
              if (open === 0 || isSymbol(t[k + 3], ')')) this.#inNames.push({ db: t[k]!.value, table: t[k + 2]!.value, frame });
            }
            break;
          }
        }
      }

      if (isName(tok)) {
        // system.x and information_schema.x anywhere: as a table, after IN, in a function.
        if (!isSymbol(prev, '.') && this.#r.systemDatabases.has(tok.value.toLowerCase()) && isSymbol(t[i + 1], '.') && isName(t[i + 2])) {
          // pg_catalog.now() is a built-in function, not a table of the catalog.
          const builtIn = isSymbol(t[i + 3], '(') && this.#r.functionSchemas?.has(tok.value.toLowerCase());
          if (!builtIn) checkTable(tok.value, t[i + 2]!.value, this.#databases, this.#r);
        }
        if (isSymbol(t[i + 1], '(') && !isSymbol(prev, '.')) this.#functionCall(i);
        // schema.function(…): a function of another schema could read what the team cannot.
        const schemas = this.#r.functionSchemas;
        if (schemas && !isSymbol(prev, '.') && isSymbol(t[i + 1], '.') && isName(t[i + 2]) && isSymbol(t[i + 3], '(')) {
          if (!schemas.has(tok.value.toLowerCase()) && !this.#databases.includes(tok.value)) {
            throw refuse(`The function ${tok.value}.${t[i + 2]!.value}() is not allowed: only functions of this team's ${this.#databases.length === 1 ? 'schema' : 'schemas'} and built-in functions can be called.`);
          }
        }
      }
    }
  }

  /**
   * merge(first, 'tables') at token j, read as a table: true when its
   * databases were checked, false when it has another shape (refused as any
   * other table function). first is 'database' or REGEXP('^(a|b)$'); strings
   * with escapes are not read here.
   */
  #merge(j: number): boolean {
    const t = this.#t;
    const plain = (k: number) => t[k]?.kind === 'string' && !t[k]!.text.includes('\\');
    let k = j + 2;
    let first: { name: string } | { pattern: string };
    if (plain(k)) {
      first = { name: t[k]!.value };
      k += 1;
    } else if (isWord(t[k], 'REGEXP') && isSymbol(t[k + 1], '(') && plain(k + 2) && isSymbol(t[k + 3], ')')) {
      first = { pattern: t[k + 2]!.value };
      k += 4;
    } else return false;
    if (!isSymbol(t[k], ',') || !plain(k + 1) || !isSymbol(t[k + 2], ')')) return false;
    checkMergeDatabases(first, this.#databases);
    return true;
  }

  /** A function call at token i: external functions are refused; dictGet and joinGet must name a team's database. */
  #functionCall(i: number): void {
    const t = this.#t;
    const fn = t[i]!.value;
    const lower = fn.toLowerCase();
    // A merge() read as a table, whose databases #merge checked.
    if (this.#merges.has(i)) return;
    if (this.#r.externalFn.test(lower)) {
      throw refuse(`The function ${fn}() is not allowed: queries may only read the databases of this connection.`);
    }
    if (!this.#r.namedObjectFn?.test(lower)) return;
    // The first argument: everything up to the first comma or the closing parenthesis.
    // A name is at most three tokens: a longer argument is an expression, refused below.
    const arg: Token[] = [];
    let depth = 0;
    for (let k = i + 2; k < t.length && arg.length <= 3; k++) {
      const a = t[k]!;
      if (depth === 0 && (isSymbol(a, ',') || isSymbol(a, ')'))) break;
      if (isSymbol(a, '(')) depth += 1;
      if (isSymbol(a, ')')) depth -= 1;
      arg.push(a);
    }
    let parts: string[] | null = null;
    // A backslash in the string could turn into a dot: \x2E.
    if (arg.length === 1 && arg[0]!.kind === 'string') parts = arg[0]!.text.includes('\\') ? null : splitQualified(arg[0]!.value);
    else if (arg.length === 1 && isName(arg[0])) parts = [arg[0]!.value];
    else if (arg.length === 3 && isName(arg[0]) && isSymbol(arg[1], '.') && isName(arg[2])) parts = [arg[0]!.value, arg[2]!.value];
    if (!parts) {
      throw refuse(`${fn}() must name its ${lower.startsWith('dict') ? 'dictionary' : 'table'} directly, as 'name' or 'database.name', not with an expression or a parameter.`);
    }
    if (parts.length === 2) checkTable(parts[0]!, parts[1]!, this.#databases, this.#r);
  }
}

/**
 * Validates that `sql` is a single read-only statement that only names the
 * given databases. Returns the SQL ready to run (trimmed, no trailing `;`).
 */
export function checkReadOnlySql(sql: string, databases: readonly string[]): string {
  const { text, tokens } = prepare(sql, 'clickhouse');
  new ClickHouseCheck(collapseParams(text, tokens, true), databases).run();
  return text;
}

/**
 * A query for imported files (DuckDB): one statement that starts as a read.
 * DuckDB's parser checks it again before it runs, and its database cannot read
 * anything outside the team's own tables.
 */
export function checkFileSql(sql: string): string {
  const { text, tokens } = prepare(sql, 'duckdb');
  let s = 0;
  while (isSymbol(tokens[s], '(')) s += 1;
  const first = upper(tokens[s]);
  if (!['SELECT', 'WITH', 'FROM'].includes(first)) {
    throw refuse(`Only read queries are allowed on imported files (SELECT, WITH or FROM). This one starts with "${tokens[s]?.text.slice(0, 20) ?? ''}".`);
  }
  return text;
}

/**
 * What a read in PostgreSQL or MySQL must not hold even inside it: a change in
 * a WITH or a subquery (WITH d AS (DELETE …)), or a read that locks rows
 * (FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE). The read-only transaction the
 * connector opens refuses them too.
 */
function onlyReads(tokens: Token[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isSymbol(t, '(') && isWord(tokens[i + 1], 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'CALL', 'DO', 'COPY')) {
      throw refuse(`Only read queries are allowed: ${upper(tokens[i + 1])} cannot run inside a query.`);
    }
    if (isWord(t, 'FOR') && (isWord(tokens[i + 1], 'UPDATE', 'SHARE') || (isWord(tokens[i + 1], 'NO', 'KEY') && isWord(tokens[i + 2], 'KEY', 'UPDATE', 'SHARE')))) {
      throw refuse('Reads that lock rows (FOR UPDATE, FOR SHARE) are not allowed.');
    }
    if (isWord(t, 'LOCK') && isWord(tokens[i + 1], 'IN') && isWord(tokens[i + 2], 'SHARE')) {
      throw refuse('Reads that lock rows (LOCK IN SHARE MODE) are not allowed.');
    }
  }
}

/**
 * A query for a PostgreSQL connection: one SELECT, WITH or VALUES that reads
 * tables of the team's schemas only (`schemas`), with {name:Type} parameters
 * that carry values. The connector checks again how the server planned it
 * (checkPostgresPlan) and runs it in a read-only transaction.
 */
export function checkPostgresSql(sql: string, schemas: readonly string[]): string {
  const { text, tokens } = prepare(sql, 'postgres');
  const collapsed = collapseParams(text, tokens, true);
  new ClickHouseCheck(collapsed, schemas, POSTGRES_RULES).run();
  onlyReads(collapsed);
  return text;
}

/**
 * A query for a MySQL or MariaDB connection: one SELECT or WITH that reads
 * tables of the team's databases only, with {name:Type} parameters that carry
 * values. The connector runs it in a read-only transaction.
 */
export function checkMysqlSql(sql: string, databases: readonly string[]): string {
  const { text, tokens } = prepare(sql, 'mysql');
  const collapsed = collapseParams(text, tokens, true);
  new ClickHouseCheck(collapsed, databases, MYSQL_RULES).run();
  onlyReads(collapsed);
  return text;
}

/**
 * Checks the plan PostgreSQL made for a query (EXPLAIN (VERBOSE, FORMAT JSON),
 * which names the schema of every table and function it reads): every table
 * in one of the team's schemas, never the catalog, and functions read as
 * tables only from the team's schemas or the built-in ones. It sees the query
 * as the server does, views and search path included.
 */
export function checkPostgresPlan(plan: unknown, schemas: readonly string[]): void {
  const seen = new Set<unknown>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const n = node as Record<string, unknown>;
    const schema = typeof n['Schema'] === 'string' ? n['Schema'] : undefined;
    const relation = typeof n['Relation Name'] === 'string' ? n['Relation Name'] : undefined;
    const fn = typeof n['Function Name'] === 'string' ? n['Function Name'] : undefined;
    if (relation) {
      if (!schema) throw refuse(`The plan reads ${relation} without saying its schema: the query cannot be checked.`);
      if (POSTGRES_RULES.systemDatabases.has(schema.toLowerCase())) {
        throw refuse(`Reading ${schema}.${relation} is not allowed. Use the list_tables and describe_table tools to explore the schema.`);
      }
      if (!schemas.includes(schema)) throw notTeamDatabase(schema, schemas);
    }
    if (fn && schema && schema !== 'pg_catalog' && !schemas.includes(schema)) {
      throw refuse(`The function ${schema}.${fn}() is not allowed: only functions of this team's schemas and built-in functions can be read as tables.`);
    }
    for (const value of Object.values(n)) if (value && typeof value === 'object') visit(value);
  };
  visit(plan);
}

// ---------------------------------------------------------------- the parsed query

/**
 * Checks the tree ClickHouse parsed (the lines of `EXPLAIN AST <query>`, run
 * with the query's parameters): one read statement, no SETTINGS clause,
 * tables only in the team's databases, table functions from the allowed
 * list, and dictionaries and IN tables in the team's databases. It sees the
 * query exactly as the server does, parameters included, so it backs the
 * text checks above where they could be read another way.
 */
export function checkParsedQuery(lines: readonly string[], databases: readonly string[]): void {
  interface Node {
    type: string;
    detail: string;
    alias?: string;
    declared: number;
    children: Node[];
    parent?: Node;
  }
  const unreadable = () => refuse('The query could not be checked: ClickHouse read it in a way the platform does not expect. Simplify it and try again.');
  const roots: Node[] = [];
  const stack: { depth: number; node: Node }[] = [];
  for (const line of lines) {
    const m = /^( *)([A-Za-z][A-Za-z0-9_]*)(.*)$/.exec(line);
    if (!m) throw unreadable();
    const depth = m[1]!.length;
    let rest = m[3]!;
    let declared = 0;
    const children = / \(children (\d+)\)$/.exec(rest);
    if (children) {
      declared = Number(children[1]);
      rest = rest.slice(0, children.index);
    }
    let alias: string | undefined;
    const at = rest.lastIndexOf(' (alias ');
    if (at >= 0 && rest.endsWith(')')) {
      alias = rest.slice(at + 8, -1);
      rest = rest.slice(0, at);
    }
    const node: Node = { type: m[2]!, detail: rest.replace(/^ /, ''), declared, children: [], ...(alias !== undefined ? { alias } : {}) };
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = stack.at(-1);
    if (parent) {
      if (depth !== parent.depth + 1) throw unreadable();
      node.parent = parent.node;
      parent.node.children.push(node);
    } else {
      if (depth !== 0) throw unreadable();
      roots.push(node);
    }
    stack.push({ depth, node });
  }
  if (roots.length !== 1) throw unreadable();
  const root = roots[0]!;
  // Every node has the children it says it has: a name holding a line break cannot add lines.
  const counts = (n: Node): void => {
    if (n.children.length !== n.declared) throw unreadable();
    n.children.forEach(counts);
  };
  counts(root);

  const allowedRoot = /^(SelectWithUnionQuery|SelectQuery|Explain|DescribeQuery|Show[A-Za-z]*|Exists[A-Za-z]*)$/;
  if (!allowedRoot.test(root.type)) throw refuse('Only read queries are allowed (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN).');

  const all: Node[] = [];
  const collect = (n: Node) => {
    all.push(n);
    n.children.forEach(collect);
  };
  collect(root);

  // ClickHouse prints database.table with the names as they are: with a dot inside a name, the parts cannot be told apart.
  const qualified = (name: string): string[] => {
    const parts = name.split('.');
    if (parts.length > 2 || parts.some((p) => !p)) {
      throw refuse(`The name ${name} has more than one dot, so the platform cannot tell its database from its table. Use names without dots.`);
    }
    return parts;
  };
  /** Whether a SELECT around node n reads a table named or aliased `name`. */
  const inScope = (n: Node, name: string): boolean => {
    for (let p = n.parent; p; p = p.parent) {
      if (p.type !== 'SelectQuery') continue;
      for (const list of p.children.filter((c) => c.type === 'TablesInSelectQuery')) {
        for (const element of list.children) {
          for (const expression of element.children.filter((c) => c.type === 'TableExpression')) {
            for (const table of expression.children) {
              if (table.alias === name) return true;
              if (table.type === 'TableIdentifier' && table.detail.split('.').at(-1) === name) return true;
            }
          }
        }
      }
    }
    return false;
  };
  /** A string literal as printed; with escapes in it, its exact value is not checked and the caller refuses it. */
  const literal = (n: Node | undefined): string | undefined => {
    if (n?.type !== 'Literal' || n.detail.includes('\\')) return undefined;
    const m = /^'([^']*)'$/.exec(n.detail);
    return m?.[1];
  };
  /** merge() calls read as tables whose databases were checked (the tree is walked parents first). */
  const merges = new Set<Node>();

  for (const n of all) {
    switch (n.type) {
      case 'Set':
        // EXPLAIN's own options are a Set directly under it; anywhere else it is a SETTINGS clause.
        if (!(n.parent === root && root.type === 'Explain')) {
          throw refuse('The SETTINGS clause is not allowed: limits and settings belong to the connection. Remove it and try again.');
        }
        break;
      case 'TableIdentifier': {
        const parts = qualified(n.detail);
        if (parts.length === 2) checkTable(parts[0]!, parts[1]!, databases);
        break;
      }
      case 'TableExpression':
        for (const c of n.children) {
          if (c.type !== 'Function') continue;
          // merge('database', 'tables') or merge(REGEXP('^(a|b)$'), 'tables'): the databases are checked.
          if (c.detail.toLowerCase() === 'merge') {
            const args = c.children.find((x) => x.type === 'ExpressionList')?.children ?? [];
            const [db, tables] = args;
            const regexp = db?.type === 'Function' && db.detail.toLowerCase() === 'regexp' ? db.children.find((x) => x.type === 'ExpressionList')?.children ?? [] : null;
            const pattern = regexp?.length === 1 ? literal(regexp[0]) : undefined;
            const name = db?.type === 'Literal' ? literal(db) : undefined;
            if (args.length === 2 && literal(tables) !== undefined && (name !== undefined || pattern !== undefined)) {
              checkMergeDatabases(name !== undefined ? { name } : { pattern: pattern! }, databases);
              merges.add(c);
              continue;
            }
          }
          if (!TABLE_FUNCTIONS.has(c.detail.toLowerCase())) {
            throw refuse(`The table function ${c.detail}() is not allowed: queries may only read the databases of this connection.`);
          }
        }
        break;
      case 'Function': {
        const fn = n.detail.toLowerCase();
        if (EXTERNAL_FN.test(fn) && !merges.has(n)) throw refuse(`The function ${n.detail}() is not allowed: queries may only read the databases of this connection.`);
        const args = n.children.find((c) => c.type === 'ExpressionList')?.children ?? [];
        if (NAMED_OBJECT_FN.test(fn)) {
          const first = args[0];
          const name = first?.type === 'Identifier' ? first.detail : literal(first);
          const parts = name === undefined ? null : splitQualified(name);
          if (!parts) throw refuse(`${n.detail}() must name its dictionary or table directly, as 'name' or 'database.name'.`);
          if (parts.length === 2) checkTable(parts[0]!, parts[1]!, databases);
        }
        // "IN x.y" reads the table y of the database x, unless x names a table of the query in scope (then y is its column).
        if (/^(global)?(not)?(null)?in$/.test(fn) && args[1]?.type === 'Identifier' && args[1].detail.includes('.')) {
          const db = args[1].detail.split('.')[0]!;
          if (SYSTEM_DATABASES.has(db.toLowerCase()) || !(databases.includes(db) || inScope(n, db))) {
            const parts = qualified(args[1].detail);
            checkTable(parts[0]!, parts[1]!, databases);
          }
        }
        break;
      }
    }
  }
}
