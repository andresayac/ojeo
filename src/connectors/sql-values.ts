import { UserError } from '../errors.js';

/**
 * What PostgreSQL and MySQL connectors share: values the servers send as text
 * that become numbers when nothing is lost, and their errors told in words
 * that say what to do next.
 */

/** A whole number written as text becomes a number when it is exact; a larger one stays text. */
export function exactInteger(value: unknown): unknown {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return value;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}

/** A decimal written as text becomes a number when the number reads back as the same text. */
export function exactDecimal(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n)) return value;
  if (n === 0) return 0;
  const scale = value.split('.')[1]?.length ?? 0;
  return scale <= 100 && n.toFixed(scale) === value.replace(/^\+/, '') ? n : value;
}

/** A name quoted for PostgreSQL ("name") or MySQL (`name`). */
export function quoteName(name: string, dialect: 'postgres' | 'mysql'): string {
  return dialect === 'postgres' ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``;
}

/** Errors that mean the server could not be reached, whatever the database. */
const UNREACHABLE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|socket hang up|Connection terminated|connect ETIMEDOUT|Connection lost/i;

/** A failure on the way to the server, in words. Null when the server answered with an error of its own. */
export function unreachable(err: unknown): UserError | null {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  if (UNREACHABLE.test(message) || (typeof code === 'string' && UNREACHABLE.test(code))) {
    return new UserError(`Cannot reach the database server (${message.slice(0, 200)}). Check the address, the network or the VPN.`);
  }
  return null;
}

/** What to do about PostgreSQL's commonest errors, by SQLSTATE. */
const PG_HINTS: Record<string, string> = {
  '42P01': 'Use list_tables to see the tables this team can read.',
  '42703': 'Use describe_table to check the column names.',
  '42601': 'Check the SQL syntax (PostgreSQL dialect).',
  '42883': 'Check the function name and the types of its arguments (PostgreSQL dialect); add a cast such as ::numeric when needed.',
  '42803': 'Every selected column must be aggregated or listed in GROUP BY.',
  '57014': 'The query took too long: filter by date, aggregate more or read fewer columns.',
  '25006': 'Only read queries are allowed.',
  '42501': "The connection's credential has no access to that object.",
  '22P02': 'A value does not match the type it is compared with, for example a parameter of the wrong type.',
  '22007': 'A date or time is written in a way PostgreSQL does not read: use YYYY-MM-DD.',
  '22012': 'A division by zero: wrap the divisor in NULLIF(x, 0).',
  '53200': 'The query needs too much memory: filter by date or aggregate more.',
};

/** A PostgreSQL error as the person and the assistant can act on it. */
export function postgresError(err: unknown): Error {
  if (err instanceof UserError) return err;
  const far = unreachable(err);
  if (far) return far;
  const e = err as { code?: string; message?: string; hint?: string; position?: string } | null;
  if (e && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
    const hint = PG_HINTS[e.code] ?? (e.hint ? e.hint : '');
    return new UserError(`PostgreSQL error ${e.code}: ${String(e.message ?? '').split('\n')[0]!.slice(0, 600)}${hint ? ` ${hint}` : ''}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** What to do about MySQL's and MariaDB's commonest errors, by error number. */
const MYSQL_HINTS: Record<number, string> = {
  1146: 'Use list_tables to see the tables this team can read.',
  1054: 'Use describe_table to check the column names.',
  1064: 'Check the SQL syntax (MySQL dialect).',
  1305: 'Check the function name (MySQL dialect).',
  1055: 'Every selected column must be aggregated or listed in GROUP BY.',
  3024: 'The query took too long: filter by date, aggregate more or read fewer columns.',
  1969: 'The query took too long: filter by date, aggregate more or read fewer columns.',
  1792: 'Only read queries are allowed.',
  1142: "The connection's credential has no access to that table.",
  1044: "The connection's credential has no access to that database.",
  1049: 'That database does not exist on this server.',
};

/**
 * MySQL 8 checks passwords with caching_sha2_password, which without TLS asks
 * the server for its public key: anyone on the way could hand over theirs and
 * read the password, so the driver refuses. The address says to encrypt.
 */
export const MYSQL_NEEDS_TLS = /caching_sha2_password|serverPublicKey|allowPublicKeyRetrieval/;

/** A MySQL or MariaDB error as the person and the assistant can act on it. */
export function mysqlError(err: unknown): Error {
  if (err instanceof UserError) return err;
  const far = unreachable(err);
  if (far) return far;
  if (err instanceof Error && MYSQL_NEEDS_TLS.test(err.message)) {
    return new UserError('The MySQL server checks passwords only over an encrypted connection: add ?ssl=true to the address of the connection.');
  }
  const e = err as { errno?: number; sqlMessage?: string; message?: string; code?: string } | null;
  if (e && typeof e.errno === 'number' && e.errno > 0) {
    const hint = MYSQL_HINTS[e.errno] ?? '';
    return new UserError(`MySQL error ${e.errno}${e.code ? ` (${e.code})` : ''}: ${String(e.sqlMessage ?? e.message ?? '').slice(0, 600)}${hint ? ` ${hint}` : ''}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}
