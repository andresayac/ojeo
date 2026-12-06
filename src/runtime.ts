import { FileStore, fileConnector } from './connectors/files.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { SecretBox } from './crypto.js';
import { openDb, type Db } from './db.js';
import { createClickHouseConnector } from './connectors/clickhouse.js';
import { createMysqlConnector } from './connectors/mysql.js';
import { createPostgresConnector } from './connectors/postgres.js';
import { ConnectorPool } from './connectors/pool.js';
import { QuerySlots } from './connectors/slots.js';
import { PluginRegistry } from './plugins.js';
import { ServerPlugins } from './server-plugins.js';
import { SharedResults, type ResultCache } from './results.js';
import { DatabaseRelay, type AgentRelay } from './agents/relay.js';

/**
 * Where a process keeps two things several processes on one database must
 * agree on: dashboard results (so everyone sees the same figures, and a
 * refresh refreshes them for all) and the queries running on each ClickHouse
 * connection (so its limit holds for all of them together).
 *
 * - database: in the platform's database, shared by every process on it.
 * - process: in this process's memory.
 *
 * A PostgreSQL server can be shared by several processes, so it gets
 * `database`. The embedded database (PGlite) can only be opened by one, so it
 * gets `process`: the same results, without writing large ones into it.
 */
export type Sharing = 'database' | 'process';

export function defaultSharing(db: Db): Sharing {
  return db.kind === 'postgres' ? 'database' : 'process';
}

/** What a process keeps where `sharing` says: nothing extra for `process`, whose services keep both in memory. */
export function sharedState(db: Db, sharing: Sharing, box?: SecretBox): { results?: ResultCache; slots?: QuerySlots; relay?: AgentRelay } {
  // Jobs for database agents too: any process may queue one, and the agent's request may reach any process.
  return sharing === 'database'
    ? { results: new SharedResults(db), slots: new QuerySlots(db), ...(box ? { relay: new DatabaseRelay(db, box) } : {}) }
    : {};
}

export interface Runtime {
  config: Config;
  db: Db;
  box: SecretBox;
  pool: ConnectorPool;
  /** Files the teams imported, one DuckDB database per team. */
  files: FileStore;
  plugins: PluginRegistry;
  /** The server code of the plugins SERVER_PLUGINS allows: connectors and formats. */
  serverPlugins: ServerPlugins;
  sharing: Sharing;
  /** Dashboard results shared through the database; absent: kept in this process. */
  results?: ResultCache | undefined;
  close(): Promise<void>;
}

/**
 * The embedded database can only be opened by one process at a time.
 * A lock file stops the server and the command line from opening it together.
 */
function lockEmbedded(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'pg.lock');
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8').trim());
    let alive = false;
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive) {
      throw new Error(
        `The embedded database is open in another process (pid ${pid}). ` +
          'Stop the server before using the command line, or use PostgreSQL with DATABASE_URL.',
      );
    }
  }
  writeFileSync(file, String(process.pid));
  return () => rmSync(file, { force: true });
}

/** Opens what a process runs on. `sharing` overrides where shared state lives (defaultSharing). */
export async function openRuntime(config: Config, options: { sharing?: Sharing } = {}): Promise<Runtime> {
  const unlock = config.databaseUrl ? () => undefined : lockEmbedded(config.dataDir);
  let db: Db;
  try {
    db = await openDb(config.databaseUrl ? { url: config.databaseUrl } : { dataDir: config.dataDir });
  } catch (err) {
    unlock();
    throw err;
  }
  const box = new SecretBox(config.secretKey);
  const files = new FileStore(join(config.dataDir, 'files'));
  const sharing = options.sharing ?? defaultSharing(db);
  const { results, slots, relay } = sharedState(db, sharing, box);
  // The platform's plugins, then the ones installed from a gallery.
  const plugins = PluginRegistry.load([config.pluginsDir, config.installedPluginsDir]);
  const serverPlugins = (await ServerPlugins.load(plugins, config.serverPlugins)).register();
  const pool = new ConnectorPool(
    {
      // The platform's own kinds win over a plugin's of the same name (the registry refuses those anyway).
      ...serverPlugins.factories(),
      clickhouse: createClickHouseConnector,
      postgres: createPostgresConnector,
      mysql: createMysqlConnector,
      files: (settings) => fileConnector(files, settings),
    },
    box,
    { slots, relay },
  );
  return {
    config,
    db,
    box,
    pool,
    plugins,
    serverPlugins,
    files,
    sharing,
    results,
    async close() {
      await pool.closeAll();
      // Slots of queries cut short by the close are free at once on the other processes.
      await slots?.releaseAll().catch((err: unknown) => console.error('Could not give back the query slots:', err));
      await files.closeAll();
      await db.close();
      unlock();
    },
  };
}
