import { UserError } from './errors.js';

/**
 * Checks done before a query reaches a database. They are a second line of
 * defence: the real boundary is the connection's credential, which must be
 * read-only and limited to the team's databases.
 */

const ALLOWED_START = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'EXISTS']);

// Table functions that read outside the connection (other servers, files, URLs).
const EXTERNAL_FN =
  /\b(url|urlCluster|s3|s3Cluster|gcs|file|fileCluster|hdfs|hdfsCluster|remote|remoteSecure|cluster|clusterAllReplicas|mysql|postgresql|mongodb|redis|sqlite|jdbc|odbc|executable|input|azureBlobStorage|azureBlobStorageCluster|iceberg\w*|deltaLake\w*|hudi\w*|dictionary)\s*\(/i;

const SYSTEM_REF =
  /(?:`|")?\b(system|information_schema)\b(?:`|")?\s*\.\s*(?:`|")?([A-Za-z_]\w*)/gi;
const SYSTEM_ALLOWED = new Set(['one', 'numbers', 'numbers_mt', 'zeros', 'zeros_mt']);

const QUALIFIED_FROM =
  /\b(?:FROM|JOIN)\s+(?:`([^`]+)`|"([^"]+)"|([A-Za-z_]\w*))\s*\.\s*(?:`[^`]+`|"[^"]+"|[A-Za-z_]\w*)/gi;

const PLACEHOLDER = /\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{}]+?)\s*\}/g;

/**
 * Two views of the SQL with the same length: `withIds` blanks string literals
 * and comments; `bare` also blanks quoted identifiers.
 */
export function scanSql(sql: string): { withIds: string; bare: string } {
  let withIds = '';
  let bare = '';
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i]!;
    const d = sql[i + 1];
    if (c === '-' && d === '-') {
      let j = sql.indexOf('\n', i);
      if (j === -1) j = n;
      const pad = ' '.repeat(j - i);
      withIds += pad;
      bare += pad;
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = sql.indexOf('*/', i + 2);
      j = j === -1 ? n : j + 2;
      const pad = ' '.repeat(j - i);
      withIds += pad;
      bare += pad;
      i = j;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n) {
        const ch = sql[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === c) {
          if (sql[j + 1] === c) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      j = Math.min(j, n);
      const token = sql.slice(i, j);
      const blank = token.length >= 2 ? c + ' '.repeat(token.length - 2) + c : c;
      withIds += c === "'" ? blank : token;
      bare += blank;
      i = j;
      continue;
    }
    withIds += c;
    bare += c;
    i += 1;
  }
  return { withIds, bare };
}

/**
 * Validates that `sql` is a single read-only statement that only names the
 * given databases. Returns the SQL ready to run (trimmed, no trailing `;`).
 */
export function checkReadOnlySql(sql: string, databases: readonly string[]): string {
  const text = sql.trim().replace(/;\s*$/, '').trim();
  if (!text) throw new UserError('The SQL is empty.');
  const { withIds, bare } = scanSql(text);

  if (bare.includes(';')) {
    throw new UserError('Send one statement at a time: remove the ";" between statements.');
  }
  const first = /^[\s(]*([A-Za-z]+)/.exec(bare)?.[1]?.toUpperCase();
  if (!first || !ALLOWED_START.has(first)) {
    throw new UserError(
      `Only read queries are allowed (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN). This one starts with "${first ?? text.slice(0, 20)}".`,
    );
  }
  if (/\bINTO\s+OUTFILE\b/i.test(bare)) {
    throw new UserError('INTO OUTFILE is not allowed: results are returned to you, not written to files.');
  }
  if (/\bSETTINGS\b/i.test(bare)) {
    throw new UserError(
      'The SETTINGS clause is not allowed: limits and settings belong to the connection. Remove it and try again.',
    );
  }
  const fn = EXTERNAL_FN.exec(bare);
  if (fn) {
    throw new UserError(
      `The table function ${fn[1]}() is not allowed: queries may only read the databases of this connection.`,
    );
  }
  for (const m of withIds.matchAll(SYSTEM_REF)) {
    const table = (m[2] ?? '').toLowerCase();
    if ((m[1] ?? '').toLowerCase() === 'system' && SYSTEM_ALLOWED.has(table)) continue;
    throw new UserError(
      `Reading ${m[1]}.${m[2]} is not allowed. Use the list_tables and describe_table tools to explore the schema.`,
    );
  }
  for (const m of withIds.matchAll(QUALIFIED_FROM)) {
    const db = m[1] ?? m[2] ?? m[3] ?? '';
    if (db.toLowerCase() === 'system') continue;
    if (!databases.includes(db)) {
      throw new UserError(
        `This team can only read the databases ${databases.map((d) => `"${d}"`).join(', ') || '(none)'}. "${db}" is not one of them.`,
      );
    }
  }
  return text;
}

/**
 * A query for imported files (DuckDB): one statement that starts as a read.
 * DuckDB's parser checks it again before it runs, and its database cannot read
 * anything outside the team's own tables.
 */
export function checkFileSql(sql: string): string {
  const text = sql.trim().replace(/;\s*$/, '').trim();
  if (!text) throw new UserError('The SQL is empty.');
  const { bare } = scanSql(text);
  if (bare.includes(';')) throw new UserError('Send one statement at a time: remove the ";" between statements.');
  const first = /^[\s(]*([A-Za-z]+)/.exec(bare)?.[1]?.toUpperCase();
  if (!first || !['SELECT', 'WITH', 'FROM'].includes(first)) {
    throw new UserError(`Only read queries are allowed on imported files (SELECT, WITH or FROM). This one starts with "${first ?? text.slice(0, 20)}".`);
  }
  return text;
}

/** ClickHouse query parameters written as {name:Type}, outside strings and comments. */
export function findPlaceholders(sql: string): Map<string, string> {
  const { withIds } = scanSql(sql);
  const found = new Map<string, string>();
  for (const m of withIds.matchAll(PLACEHOLDER)) {
    if (m[1] && m[2] && !found.has(m[1])) found.set(m[1], m[2].trim());
  }
  return found;
}
