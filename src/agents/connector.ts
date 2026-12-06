import { Gate } from '../connectors/pool.js';
import type { ConnectionSettings, Connector, QueryResult, SqlDialect, TableInfo, ColumnInfo } from '../connectors/types.js';
import type { AgentOp } from './protocol.js';
import { agentOffline, isOnline, type AgentRelay } from './relay.js';

const DIALECTS: Record<string, SqlDialect> = { clickhouse: 'clickhouse', postgres: 'postgres', mysql: 'mysql' };

/**
 * A connection's connector when an agent reaches its database: each
 * operation goes to the agent as a job, which runs it with the platform's
 * own connector for that kind of database, in the database's network. The
 * connection's limit of queries at once holds here, so they wait on the
 * platform rather than pile up at the agent.
 */
export function agentConnector(relay: AgentRelay, agentId: string, kind: string, settings: ConnectionSettings, password: string): Connector {
  const gate = new Gate(settings.maxConcurrent);
  const call = async (op: AgentOp, args: unknown[], options: { signal?: AbortSignal | undefined; timeoutMs?: number } = {}): Promise<unknown> => {
    // Told at once, rather than after waiting for an agent that is not there.
    if (!(await isOnline(relay, agentId))) throw agentOffline();
    const timeoutMs = options.timeoutMs ?? settings.timeoutMs;
    return gate.run(() => relay.run(agentId, { op, kind, settings, password, args }, { timeoutMs, signal: options.signal }), options.signal, timeoutMs);
  };
  return {
    ...(DIALECTS[kind] ? { dialect: DIALECTS[kind] } : {}),
    listDatabases: async () => (await call('listDatabases', [])) as string[],
    listTables: async (databases) => (await call('listTables', [databases])) as TableInfo[],
    describeTable: async (database, table) => (await call('describeTable', [database, table])) as ColumnInfo[],
    sampleRows: async (database, table, rows, options) =>
      (await call('sampleRows', [database, table, rows, options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}], { signal: options?.signal })) as QueryResult,
    query: async (sql, options) => {
      // Tables of other connections are for the connection of imported files only, never one an agent reaches.
      const { signal, tables: _tables, ...rest } = options;
      return (await call('query', [sql, rest], { signal, timeoutMs: options.timeoutMs })) as QueryResult;
    },
    // The agent keeps its own connectors, and closes those it no longer uses.
    close: async () => undefined,
  };
}
