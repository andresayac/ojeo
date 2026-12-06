/*
 * A process that reads one SQLite database file, opened read-only, answering
 * one question at a time from the connector (index.js): the tables, a table's
 * columns, or a query's rows. Extensions stay off, so SQL can only read.
 */
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.argv[2], { readOnly: true, allowExtension: false });

/** A declared SQLite type in the words the dashboards read (numbers, dates and times). */
function typeName(declared) {
  const t = String(declared ?? '').toUpperCase();
  if (/INT/.test(t)) return 'INTEGER';
  if (/REAL|FLOA|DOUB/.test(t)) return 'REAL';
  if (/DEC|NUM/.test(t)) return 'NUMERIC';
  if (/^DATE$/.test(t)) return 'DATE';
  if (/DATETIME|TIMESTAMP/.test(t)) return 'TIMESTAMP';
  return t ? 'TEXT' : null;
}

/** The type of a worked-out column (it has none declared), from its first value. */
function typeOfValues(rows, i) {
  const first = rows.find((r) => r[i] !== null && r[i] !== undefined)?.[i];
  if (typeof first === 'number' || typeof first === 'bigint') return rows.every((r) => r[i] === null || Number.isInteger(r[i])) ? 'INTEGER' : 'REAL';
  if (typeof first === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(first)) return 'DATE';
  if (typeof first === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(first)) return 'TIMESTAMP';
  return 'TEXT';
}

function answer(message) {
  if (message.op === 'tables') {
    return db
      .prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
      .all()
      .map((t) => ({ database: 'main', name: t.name, engine: t.type === 'view' ? 'view' : 'table' }));
  }
  if (message.op === 'columns') {
    return db
      .prepare('SELECT name, type FROM pragma_table_info(?)')
      .all(message.table)
      .map((c) => ({ name: c.name, type: typeName(c.type) ?? 'TEXT' }));
  }
  const statement = db.prepare(message.sql);
  statement.setReturnArrays(true);
  const rows = [];
  for (const row of statement.iterate(...message.values)) {
    rows.push(row);
    if (rows.length >= message.maxRows) break;
  }
  const columns = statement.columns().map((c, i) => ({ name: c.name, type: typeName(c.type) ?? typeOfValues(rows, i) }));
  return { columns, rows };
}

process.on('message', (message) => {
  try {
    process.send({ result: answer(message) });
  } catch (err) {
    process.send({ error: err instanceof Error ? err.message : String(err) });
  }
});
// When the server goes away, so does its reader.
process.on('disconnect', () => process.exit(0));
