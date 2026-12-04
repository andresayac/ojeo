import { FileStore, fileConnector } from './connectors/files.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { SecretBox } from './crypto.js';
import { openDb, type Db } from './db.js';
import { createClickHouseConnector } from './connectors/clickhouse.js';
import { ConnectorPool } from './connectors/pool.js';
import { PluginRegistry } from './plugins.js';

export interface Runtime {
  config: Config;
  db: Db;
  box: SecretBox;
  pool: ConnectorPool;
  /** Files the teams imported, one DuckDB database per team. */
  files: FileStore;
  plugins: PluginRegistry;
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

export async function openRuntime(config: Config): Promise<Runtime> {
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
  const pool = new ConnectorPool({ clickhouse: createClickHouseConnector, files: (settings) => fileConnector(files, settings) }, box);
  const plugins = PluginRegistry.load(config.pluginsDir);
  return {
    config,
    db,
    box,
    pool,
    plugins,
    files,
    async close() {
      await pool.closeAll();
      await files.closeAll();
      await db.close();
      unlock();
    },
  };
}
