import { randomUUID } from 'node:crypto';
import type { Principal } from './auth.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { readWorkbook } from './files.js';
import { FILES_DATABASE, FILES_URL_PREFIX, type FileStore } from './connectors/files.js';
import type { ConnectorPool } from './connectors/pool.js';

/**
 * Files as data: a CSV, Excel or JSON file becomes a table the team's datasets
 * and dashboards read, like a table of any other connection. Tables live in the
 * team's own file store (DuckDB); the platform keeps who imported what and when.
 */

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 200_000;
export const MAX_IMPORT_COLUMNS = 100;
export const MAX_TABLES_PER_TEAM = 50;
export const TABLE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
/** The connection a team's imported files appear under. */
export const FILES_CONNECTION = 'files';

export interface ImportedTable {
  name: string;
  file_name: string;
  rows: number;
  columns: { name: string; type: string }[];
  imported_by: string | null;
  imported_at: string;
}

// ---------------------------------------------------------------- reading files

const unreadable = (why: string, code: string) => new UserError(`The file could not be read: ${why}`, 'invalid', code);

function decode(bytes: Uint8Array): string {
  if (bytes.includes(0)) throw unreadable('it is not a text file. Import a CSV, an Excel workbook (.xlsx) or a JSON file.', 'import.not_text');
  return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
}

/** The delimiter of a CSV file: the one that splits the first line most, outside quotes. */
function delimiterOf(text: string): string {
  const firstLine = text.slice(0, text.search(/\r?\n/) < 0 ? text.length : text.search(/\r?\n/));
  let best = ',';
  let most = 0;
  for (const d of [',', ';', '\t', '|']) {
    let n = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) n += 1;
    }
    if (n > most) {
      most = n;
      best = d;
    }
  }
  return best;
}

/** A CSV file as rows of cells: quoted cells may hold the delimiter, quotes ("") and line breaks. */
export function parseCsv(text: string): { rows: string[][]; delimiter: string } {
  const delimiter = delimiterOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      cell = '';
      if (rows.length > MAX_IMPORT_ROWS + 1) break;
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return { rows, delimiter };
}

/** A JSON array of objects (or {"data": [...]}) as rows, with the keys as headers. */
function parseJson(text: string): string[][] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable('it is not valid JSON.', 'import.bad_json');
  }
  const list = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { data?: unknown }).data) ? (value as { data: unknown[] }).data : null;
  if (!list) throw unreadable('JSON must be a list of objects, or an object with a "data" list.', 'import.json_shape');
  const keys: string[] = [];
  for (const item of list.slice(0, 1000)) {
    if (item && typeof item === 'object' && !Array.isArray(item)) for (const k of Object.keys(item)) if (!keys.includes(k)) keys.push(k);
  }
  if (!keys.length) throw unreadable('the JSON list has no objects.', 'import.json_shape');
  const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return [keys, ...list.map((item) => keys.map((k) => cell(item && typeof item === 'object' ? (item as Record<string, unknown>)[k] : undefined)))];
}

/** A file as a header row and rows of text cells, by what its bytes and name say it is. */
export function readTable(fileName: string, bytes: Uint8Array): { header: string[]; rows: string[][]; commaDecimals: boolean } {
  if (!bytes.length) throw new UserError('The file is empty.', 'invalid', 'file.empty');
  if (bytes.length > MAX_IMPORT_BYTES) throw new UserError('The file is too large (at most 25 MB).', 'invalid', 'file.too_large', { max: '25 MB' });
  let all: string[][];
  let commaDecimals = false;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const sheet = readWorkbook(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), MAX_IMPORT_ROWS + 1, 1)[0];
    if (!sheet || !sheet.rows.length) throw unreadable('the first sheet of the workbook is empty.', 'import.empty_sheet');
    all = sheet.rows;
  } else if (/\.json$/i.test(fileName) || /^\s*[[{]/.test(decode(bytes.slice(0, 64)))) {
    all = parseJson(decode(bytes));
  } else {
    const parsed = parseCsv(decode(bytes));
    all = parsed.rows;
    // In files that separate cells with ";" numbers usually have decimal commas.
    commaDecimals = parsed.delimiter !== ',';
  }
  if (all.length < 2) throw unreadable('it needs a first row with the column names and at least one row of data.', 'import.no_rows');
  if (all.length - 1 > MAX_IMPORT_ROWS) {
    throw new UserError(`The file has more than ${MAX_IMPORT_ROWS.toLocaleString('en')} rows. Split it, or load it into a database.`, 'invalid', 'import.too_many_rows', { max: MAX_IMPORT_ROWS });
  }
  const width = Math.max(...all.map((r) => r.length));
  if (width > MAX_IMPORT_COLUMNS) {
    throw new UserError(`The file has more than ${MAX_IMPORT_COLUMNS} columns.`, 'invalid', 'import.too_many_columns', { max: MAX_IMPORT_COLUMNS });
  }
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => (r[i] ?? '').trim());
  return { header: pad(all[0]!), rows: all.slice(1).map(pad), commaDecimals };
}

/** Column names as SQL can use them: lower case, letters, digits and underscores, each one different. */
export function columnNames(header: string[]): string[] {
  const used = new Set<string>();
  return header.map((raw, i) => {
    let name =
      raw
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || `column_${i + 1}`;
    if (/^[0-9]/.test(name)) name = `c_${name}`;
    let unique = name;
    for (let n = 2; used.has(unique); n++) unique = `${name}_${n}`;
    used.add(unique);
    return unique;
  });
}

// ---------------------------------------------------------------- column types

export type ColumnKind = 'BIGINT' | 'DOUBLE' | 'DOUBLE_COMMA' | 'BOOLEAN' | 'DATE' | 'DATE_DMY' | 'DATE_MDY' | 'TIMESTAMP' | 'VARCHAR';

const INT = /^-?(0|[1-9]\d{0,17})$/;
const DEC = /^-?\d*\.\d+$/;
const DEC_COMMA = /^-?\d{1,3}(\.\d{3})*,\d+$|^-?\d+,\d+$/;
const BOOL = /^(true|false)$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** The type that holds every value of a column. Codes with leading zeros stay text. */
export function columnKind(values: string[], commaDecimals: boolean): ColumnKind {
  const present = values.filter((v) => v !== '');
  if (!present.length) return 'VARCHAR';
  const all = (re: RegExp) => present.every((v) => re.test(v));
  if (all(BOOL)) return 'BOOLEAN';
  if (all(INT)) return 'BIGINT';
  if (present.every((v) => INT.test(v) || DEC.test(v)) && !commaDecimals) return 'DOUBLE';
  if (present.every((v) => INT.test(v) || DEC_COMMA.test(v)) && commaDecimals) return 'DOUBLE_COMMA';
  if (present.every((v) => INT.test(v) || DEC.test(v))) return 'DOUBLE';
  if (all(ISO_DATE)) return 'DATE';
  if (all(ISO_TS) || present.every((v) => ISO_DATE.test(v) || ISO_TS.test(v))) return 'TIMESTAMP';
  if (all(SLASH_DATE)) {
    // Day first unless some value can only be month first.
    const monthFirst = present.some((v) => Number(SLASH_DATE.exec(v)![2]) > 12) && present.every((v) => Number(SLASH_DATE.exec(v)![1]) <= 12);
    return monthFirst ? 'DATE_MDY' : 'DATE_DMY';
  }
  return 'VARCHAR';
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The SQL that turns a text column of the staging table into its type. */
function convert(column: string, kind: ColumnKind): string {
  const v = `NULLIF(trim(${quote(column)}), '')`;
  switch (kind) {
    case 'BIGINT':
      return `TRY_CAST(${v} AS BIGINT)`;
    case 'DOUBLE':
      return `TRY_CAST(${v} AS DOUBLE)`;
    case 'DOUBLE_COMMA':
      return `TRY_CAST(replace(replace(${v}, '.', ''), ',', '.') AS DOUBLE)`;
    case 'BOOLEAN':
      return `TRY_CAST(lower(${v}) AS BOOLEAN)`;
    case 'DATE':
      return `TRY_CAST(${v} AS DATE)`;
    case 'DATE_DMY':
      return `CAST(try_strptime(${v}, '%d/%m/%Y') AS DATE)`;
    case 'DATE_MDY':
      return `CAST(try_strptime(${v}, '%m/%d/%Y') AS DATE)`;
    case 'TIMESTAMP':
      return `TRY_CAST(${v} AS TIMESTAMP)`;
    default:
      return v;
  }
}

// ---------------------------------------------------------------- the store

/** The team's file connection, created with its first import. */
async function filesConnection(db: Db, pool: ConnectorPool, teamId: string): Promise<string> {
  const rows = await db.query<{ name: string }>("SELECT name FROM connections WHERE team_id = $1 AND kind = 'files'", [teamId]);
  if (rows[0]) return rows[0].name;
  const taken = await db.query('SELECT 1 FROM connections WHERE team_id = $1 AND name = $2', [teamId, FILES_CONNECTION]);
  const name = taken.length ? 'imported_files' : FILES_CONNECTION;
  const settings = { url: `${FILES_URL_PREFIX}${teamId}`, username: '', timeoutMs: 30_000, maxRows: 10_000, maxConcurrent: 2 };
  await db.query('INSERT INTO connections (id, team_id, name, kind, settings, secret, databases) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    randomUUID(),
    teamId,
    name,
    'files',
    JSON.stringify(settings),
    pool.box.seal(''),
    [FILES_DATABASE],
  ]);
  return name;
}

export async function listImports(db: Db, teamId: string): Promise<ImportedTable[]> {
  const rows = await db.query<{ name: string; file_name: string; rows: number; columns: { name: string; type: string }[]; imported_by: string | null; imported_at: Date | string }>(
    `SELECT f.name, f.file_name, f.rows, f.columns, u.name AS imported_by, f.imported_at
       FROM file_tables f LEFT JOIN users u ON u.id = f.imported_by
      WHERE f.team_id = $1 ORDER BY f.name`,
    [teamId],
  );
  return rows.map((r) => ({ ...r, imported_at: new Date(r.imported_at).toISOString() }));
}

/**
 * Imports a file as a table of the team. replace: a table with that name is
 * replaced (its datasets keep working if the columns they read are still there).
 */
export async function importTable(
  db: Db,
  store: FileStore,
  pool: ConnectorPool,
  who: Principal,
  input: { table: string; fileName: string; header: string[]; rows: string[][]; commaDecimals: boolean; replace: boolean },
): Promise<ImportedTable & { connection: string }> {
  if (who.role === 'viewer') throw new UserError('Viewers cannot import files. Ask an editor or a team lead.', 'forbidden', 'import.viewer');
  if (!TABLE_NAME.test(input.table)) {
    throw new UserError('Name the table with lowercase letters, digits and underscores, starting with a letter.', 'invalid', 'import.table_name');
  }
  const existing = await db.query('SELECT 1 FROM file_tables WHERE team_id = $1 AND name = $2', [who.teamId, input.table]);
  if (existing.length && !input.replace) {
    throw new UserError(`There is already a table "${input.table}". Replace it, or choose another name.`, 'invalid', 'import.table_exists', { p1: input.table });
  }
  if (!existing.length) {
    const count = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM file_tables WHERE team_id = $1', [who.teamId]);
    if (count[0]!.n >= MAX_TABLES_PER_TEAM) {
      throw new UserError(`A team can keep ${MAX_TABLES_PER_TEAM} imported tables. Delete one first.`, 'invalid', 'import.too_many_tables', { max: MAX_TABLES_PER_TEAM });
    }
  }
  const names = columnNames(input.header);
  const kinds = names.map((_, i) => columnKind(input.rows.map((r) => r[i] ?? ''), input.commaDecimals));
  const staging = `__import_${randomUUID().replace(/-/g, '')}`;
  const conn = await store.connect(who.teamId);
  let columns: { name: string; type: string }[];
  try {
    await conn.run(`CREATE TABLE ${quote(staging)} (${names.map((n) => `${quote(n)} VARCHAR`).join(', ')})`);
    try {
      const appender = await conn.createAppender(staging);
      for (const row of input.rows) {
        for (let i = 0; i < names.length; i++) {
          const v = row[i] ?? '';
          if (v === '') appender.appendNull();
          else appender.appendVarchar(v);
        }
        appender.endRow();
      }
      appender.flushSync();
      appender.closeSync();
      await conn.run('BEGIN TRANSACTION');
      await conn.run(
        `CREATE OR REPLACE TABLE ${quote(input.table)} AS SELECT ${names.map((n, i) => `${convert(n, kinds[i]!)} AS ${quote(n)}`).join(', ')} FROM ${quote(staging)}`,
      );
      await conn.run(`COMMENT ON TABLE ${quote(input.table)} IS '${input.fileName.replace(/'/g, "''").slice(0, 200)}'`);
      await conn.run('COMMIT');
    } catch (err) {
      await conn.run('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await conn.run(`DROP TABLE IF EXISTS ${quote(staging)}`).catch(() => undefined);
    }
    const described = await conn.runAndReadAll(
      "SELECT column_name, data_type FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = $1 ORDER BY column_index",
      [input.table],
    );
    columns = (described.getRowsJson() as [string, string][]).map(([name, type]) => ({ name, type }));
  } finally {
    conn.closeSync();
  }
  const connection = await filesConnection(db, pool, who.teamId);
  await db.query(
    `INSERT INTO file_tables (team_id, name, file_name, rows, columns, imported_by, imported_at) VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (team_id, name) DO UPDATE SET file_name = EXCLUDED.file_name, rows = EXCLUDED.rows, columns = EXCLUDED.columns,
       imported_by = EXCLUDED.imported_by, imported_at = now()`,
    [who.teamId, input.table, input.fileName.slice(0, 200), input.rows.length, JSON.stringify(columns), who.userId],
  );
  // The connection's tables changed: the next query sees them.
  await db.query("UPDATE connections SET updated_at = now() WHERE team_id = $1 AND kind = 'files'", [who.teamId]);
  const [saved] = (await listImports(db, who.teamId)).filter((t) => t.name === input.table);
  return { ...saved!, connection };
}

export async function deleteImport(db: Db, store: FileStore, who: Principal, table: string) {
  if (who.role === 'viewer') throw new UserError('Viewers cannot delete imported files.', 'forbidden', 'import.viewer');
  const rows = await db.query('DELETE FROM file_tables WHERE team_id = $1 AND name = $2 RETURNING name', [who.teamId, table]);
  if (!rows.length) throw new UserError(`There is no imported table "${table}".`, 'not_found', 'import.not_found', { p1: table });
  const conn = await store.connect(who.teamId);
  try {
    await conn.run(`DROP TABLE IF EXISTS ${quote(table)}`);
  } finally {
    conn.closeSync();
  }
}

// ---------------------------------------------------------------- sample data

/** A small, repeatable random sequence, so the sample is the same for everyone. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const day = (base: Date, offset: number) => new Date(base.getTime() + offset * 86_400_000).toISOString().slice(0, 10);

/**
 * Sample data to try the platform without a database: the orders of a small
 * shop with three stores and a website over the last 120 days, and its web
 * traffic by channel. Made up, the same every time, ending today.
 */
export function sampleTables(today = new Date()): { name: string; fileName: string; header: string[]; rows: string[][] }[] {
  const next = random(20261204);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const products = [
    ['Wireless headphones', 'Electronics', 59.9],
    ['Phone charger', 'Electronics', 19.5],
    ['Smart speaker', 'Electronics', 89],
    ['Desk lamp', 'Home', 34.9],
    ['Coffee maker', 'Home', 74.5],
    ['Bath towel set', 'Home', 29.9],
    ['Garden hose', 'Garden', 24.9],
    ['Plant pot', 'Garden', 12.5],
    ['Board game', 'Toys', 39.9],
    ['Building blocks', 'Toys', 49.9],
    ['Running shoes', 'Clothing', 79.9],
    ['Rain jacket', 'Clothing', 64.9],
  ] as const;
  const stores = [
    ['North', 'Store'],
    ['South', 'Store'],
    ['Center', 'Store'],
    ['Online', 'Web'],
    ['Online', 'App'],
  ] as const;
  const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const orders: string[][] = [];
  const traffic: string[][] = [];
  let id = 100_000;
  for (let d = -119; d <= 0; d++) {
    const date = day(end, d);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const busy = (weekday === 0 || weekday === 6 ? 1.35 : 1) * (1 + (120 + d) / 400);
    const count = Math.round((18 + next() * 14) * busy);
    let web = 0;
    for (let i = 0; i < count; i++) {
      const [product, category, price] = pick(products);
      const [store, channel] = pick(stores);
      if (channel !== 'Store') web += 1;
      const quantity = 1 + Math.floor(next() * next() * 4);
      const discount = next() < 0.15 ? 0.1 : 0;
      const revenue = Math.round(quantity * price * (1 - discount) * 100) / 100;
      orders.push([String(id++), date, store, channel, category, product, String(quantity), price.toFixed(2), revenue.toFixed(2), discount ? 'true' : 'false', next() < 0.04 ? 'true' : 'false']);
    }
    for (const [channel, share] of [
      ['Search', 0.42],
      ['Social', 0.23],
      ['Email', 0.12],
      ['Direct', 0.23],
    ] as const) {
      const sessions = Math.round((web * 38 + 400) * share * (0.85 + next() * 0.3));
      const visitors = Math.round(sessions * (0.7 + next() * 0.15));
      traffic.push([date, channel, String(sessions), String(visitors), String(Math.round(web * share * (0.8 + next() * 0.4)))]);
    }
  }
  return [
    {
      name: 'sample_orders',
      fileName: 'sample data',
      header: ['order_id', 'order_date', 'store', 'channel', 'category', 'product', 'quantity', 'unit_price', 'revenue', 'discounted', 'returned'],
      rows: orders,
    },
    { name: 'sample_web_traffic', fileName: 'sample data', header: ['day', 'channel', 'sessions', 'visitors', 'orders'], rows: traffic },
  ];
}
