/** What every data source plugs into: ClickHouse databases, and the files a team imported (DuckDB). */

export interface ConnectionSettings {
  url: string;
  username: string;
  /** Unqualified table names resolve against this database. */
  defaultDatabase?: string;
  /** Per-query time limit. */
  timeoutMs: number;
  /** Rows returned at most by one query. */
  maxRows: number;
  /** Queries running at once on this connection. */
  maxConcurrent: number;
}

export interface ColumnInfo {
  name: string;
  type: string;
  comment?: string;
}

export interface TableInfo {
  database: string;
  name: string;
  engine: string;
  rows: number | null;
  comment: string;
}

export interface QueryOptions {
  params?: Record<string, unknown>;
  maxRows: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface QueryResult {
  columns: ColumnInfo[];
  rows: unknown[][];
  truncated: boolean;
  elapsedMs: number;
}

/** The SQL a connection speaks. Placeholders are always {name:Type}; each connector binds them its way. */
export type SqlDialect = 'clickhouse' | 'duckdb';

export interface Connector {
  dialect?: SqlDialect;
  /** Databases the credential can reach (system databases excluded). */
  listDatabases(): Promise<string[]>;
  listTables(databases: readonly string[]): Promise<TableInfo[]>;
  describeTable(database: string, table: string): Promise<ColumnInfo[]>;
  sampleRows(database: string, table: string, rows: number): Promise<QueryResult>;
  /** Runs SQL that has already passed the read-only checks. */
  query(sql: string, options: QueryOptions): Promise<QueryResult>;
  close(): Promise<void>;
}

export type ConnectorFactory = (settings: ConnectionSettings, password: string) => Connector;
