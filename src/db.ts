import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { migrate } from './migrations.js';

/** The small slice of PostgreSQL the platform needs. Backed by `pg` or by PGlite. */
export interface Db {
  /**
   * postgres: a PostgreSQL server, which several server processes can share.
   * pglite: the embedded database, which only one process can open.
   */
  readonly kind: 'postgres' | 'pglite';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs one or more statements without parameters. */
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** postgres:// URL. When absent, an embedded PostgreSQL (PGlite) is used. */
  url?: string;
  /** Folder for the embedded database. `memory` keeps it in memory (tests). */
  dataDir?: string;
}

export async function openDb(options: DbOptions): Promise<Db> {
  const db = options.url ? await openPg(options.url) : await openPglite(options.dataDir ?? 'memory');
  await migrate(db);
  return db;
}

async function openPg(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  // A request waits at most this long for a free connection instead of forever.
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  // A connection that breaks while idle (the database restarted, a firewall dropped it)
  // is reported here and replaced; without a listener the process would exit.
  pool.on('error', (err) => console.error('[db] a pooled connection was lost:', err.message));
  type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
  const wrap = (client: Client, inTx: boolean): Db => ({
    kind: 'postgres',
    async query<T>(sql: string, params?: unknown[]) {
      return (await client.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await client.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      if (inTx) throw new Error('Nested transactions are not supported');
      const conn = await pool.connect();
      // The pool stops listening to a client while it is checked out: a connection
      // lost in the middle of a transaction must not become an unhandled error.
      let broken: Error | undefined;
      const onError = (err: Error) => {
        broken = err;
        console.error('[db] a connection was lost during a transaction:', err.message);
      };
      conn.on('error', onError);
      try {
        await conn.query('BEGIN');
        const result = await fn(wrap(conn, true));
        await conn.query('COMMIT');
        return result;
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        conn.off('error', onError);
        // A broken connection is closed instead of going back to the pool.
        conn.release(broken);
      }
    },
    async close() {
      if (!inTx) await pool.end();
    },
  });
  return wrap(pool, false);
}

async function openPglite(dataDir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  let pg: InstanceType<typeof PGlite>;
  if (dataDir === 'memory') {
    pg = new PGlite();
  } else {
    const dir = join(dataDir, 'pg');
    mkdirSync(dir, { recursive: true });
    pg = new PGlite(dir);
  }
  await pg.waitReady;
  type Runner = {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    exec: (sql: string) => Promise<unknown>;
  };
  const wrap = (runner: Runner, inTx: boolean): Db => ({
    kind: 'pglite',
    async query<T>(sql: string, params?: unknown[]) {
      return (await runner.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await runner.exec(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      if (inTx) throw new Error('Nested transactions are not supported');
      return pg.transaction((tx) => fn(wrap(tx, true)));
    },
    async close() {
      if (!inTx) await pg.close();
    },
  });
  return wrap(pg, false);
}
