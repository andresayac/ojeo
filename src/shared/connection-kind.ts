/**
 * The kinds of database a connection reaches by address, told by the
 * address's scheme, the same way in the server and in the web app.
 */

/** Imported files ('files') have no address and are not one of these. Plugins add kinds of their own (connectors/kinds.ts). */
export type ConnectionKind = 'clickhouse' | 'postgres' | 'mysql';

/** A kind a plugin adds, as the web app hears of it: its name and the schemes that pick it. */
export interface ExtraKind {
  kind: string;
  schemes: readonly string[];
}

/** The scheme of an address, in lowercase: "postgres" for postgres://… */
export function schemeOf(url: string): string {
  const at = url.indexOf(':');
  return (at > 0 ? url.slice(0, at) : '').trim().toLowerCase();
}

/** The kind of database an address reaches: a plugin's when one has its scheme, else http(s) is ClickHouse. */
export function connectionKind(url: string): ConnectionKind;
export function connectionKind(url: string, extra: readonly ExtraKind[]): ConnectionKind | string;
export function connectionKind(url: string, extra: readonly ExtraKind[] = []): ConnectionKind | string {
  const scheme = schemeOf(url);
  const added = extra.find((k) => k.schemes.includes(scheme));
  if (added) return added.kind;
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
