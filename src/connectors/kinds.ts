import { CONNECTION_KIND_NAMES, connectionKind, type ConnectionKind } from '../shared/connection-kind.js';
import type { SqlDialect } from './types.js';

/**
 * Kinds of database that plugins add (server-plugins.ts). The platform's own
 * kinds are told by an address's scheme (shared/connection-kind.ts); a
 * plugin's kind has schemes of its own, and its SQL is checked as one of the
 * platform's dialects. They are set once, when the server starts.
 */

export interface PluginConnectorKind {
  kind: string;
  title: string;
  description: string;
  schemes: string[];
  example: string;
  /** Whose read-only checks, quoting and placeholders its SQL follows. */
  sql: SqlDialect;
  placeholder: '?' | '$1' | ':name';
  notes?: string | undefined;
  /** False when it has no user or password. */
  credentials: boolean;
  plugin: string;
}

let kinds: readonly PluginConnectorKind[] = [];
let running = new Set<string>();

/** Sets the kinds plugins add, and the plugins whose server code runs: the server does it when it loads them. */
export function setPluginKinds(list: readonly PluginConnectorKind[], plugins: Iterable<string> = list.map((k) => k.plugin)): void {
  kinds = [...list];
  running = new Set(plugins);
}

/** Whether a plugin's server code (its connectors and formats) runs in this server. */
export function serverCodeRuns(plugin: string): boolean {
  return running.has(plugin);
}

export function pluginKinds(): readonly PluginConnectorKind[] {
  return kinds;
}

export function pluginKind(kind: string): PluginConnectorKind | undefined {
  return kinds.find((k) => k.kind === kind);
}

/** The kind of database an address reaches: a plugin's when its scheme is one of a plugin's, else the platform's. */
export function kindOfUrl(url: string): ConnectionKind | string {
  return connectionKind(url, kinds);
}

/** Whether connections of a kind have a user and a password. */
export function usesCredentials(kind: string): boolean {
  return pluginKind(kind)?.credentials ?? true;
}

/** The name people know a kind by. */
export function kindName(kind: string): string {
  return pluginKind(kind)?.title ?? CONNECTION_KIND_NAMES[kind as ConnectionKind] ?? kind;
}
