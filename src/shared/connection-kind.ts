/**
 * The kinds of database a connection reaches by address, told by the
 * address's scheme, the same way in the server and in the web app.
 */

/** Imported files ('files') have no address and are not one of these. */
export type ConnectionKind = 'clickhouse' | 'postgres' | 'mysql';

/** The kind of database an address reaches: http(s) is ClickHouse. */
export function connectionKind(url: string): ConnectionKind {
  const at = url.indexOf(':');
  const scheme = (at > 0 ? url.slice(0, at) : '').trim().toLowerCase();
  if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres';
  if (scheme === 'mysql' || scheme === 'mariadb') return 'mysql';
  return 'clickhouse';
}

/** The name people know each kind by. */
export const CONNECTION_KIND_NAMES: Record<ConnectionKind, string> = {
  clickhouse: 'ClickHouse',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
};
