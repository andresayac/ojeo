import type { SecretBox } from '../crypto.js';
import type { ConnectionRow } from '../admin.js';
import type { PersonAccess } from '../connection-access.js';
import { UserError } from '../errors.js';
import type { QuerySlots } from './slots.js';
import type { ConnectionSettings, Connector, ConnectorFactory } from './types.js';

/** What a query that waited for its turn hears when its caller gave up. */
export const cancelled = () => new UserError('The query was cancelled.');
/** What a query hears when it cannot get its turn: too many are waiting already, or for too long. */
export const connectionBusy = () => new UserError('The connection is busy with other queries. Try again in a moment.', 'invalid', 'connection.busy');

/**
 * Queries running at once on one connection. The rest wait in a short
 * queue, in order; a full queue answers at once that the connection is busy,
 * and a caller that gives up (its signal aborts) leaves the queue.
 */
export class Gate {
  #free: number;
  readonly #maxWaiting: number;
  readonly #waiting: { go: () => void }[] = [];

  constructor(size: number, maxWaiting = Math.max(32, size * 8)) {
    this.#free = Math.max(1, size);
    this.#maxWaiting = maxWaiting;
  }

  /** Queries waiting for their turn. */
  get waiting(): number {
    return this.#waiting.length;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelled();
    if (this.#free > 0) this.#free -= 1;
    else await this.#wait(signal);
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next.go();
      else this.#free += 1;
    }
  }

  #wait(signal?: AbortSignal): Promise<void> {
    if (this.#waiting.length >= this.#maxWaiting) throw connectionBusy();
    return new Promise<void>((resolve, reject) => {
      const entry = {
        go: () => {
          signal?.removeEventListener('abort', leave);
          resolve();
        },
      };
      const leave = () => {
        const at = this.#waiting.indexOf(entry);
        if (at >= 0) this.#waiting.splice(at, 1);
        reject(cancelled());
      };
      signal?.addEventListener('abort', leave, { once: true });
      this.#waiting.push(entry);
    });
  }
}

/** One live connector per connection, rebuilt when the connection changes. */
export class ConnectorPool {
  readonly #cache = new Map<string, { stamp: string; connector: Connector }>();
  readonly #factories: Record<string, ConnectorFactory>;
  readonly #box: SecretBox;
  readonly #slots: QuerySlots | undefined;

  /**
   * With `slots`, connectors that can count their queries with every server
   * process (ClickHouse) take a slot there too; without them, each process
   * counts its own.
   */
  constructor(factories: Record<string, ConnectorFactory>, box: SecretBox, options: { slots?: QuerySlots | undefined } = {}) {
    this.#factories = factories;
    this.#box = box;
    this.#slots = options.slots;
  }

  /**
   * The connector of a connection, with the team's credential or, for the
   * members of an area that has its own, with that one (connection-access.ts).
   * Each credential has its own connector; they share the connection's limit
   * of queries at once.
   */
  get(conn: ConnectionRow, access?: PersonAccess | null): Connector {
    // The team's databases are part of what the connector checks: a change rebuilds it.
    const stamp = `${new Date(conn.updated_at).toISOString()}|${conn.databases.join(',')}|${access?.stamp ?? ''}`;
    const key = access ? `${conn.id}|${access.id}` : conn.id;
    const hit = this.#cache.get(key);
    if (hit && hit.stamp === stamp) return hit.connector;
    if (hit) void hit.connector.close().catch(() => undefined);
    const factory = this.#factories[conn.kind];
    if (!factory) throw new Error(`No connector for kind "${conn.kind}"`);
    const connector = factory(
      {
        ...conn.settings,
        ...(access ? { username: access.username } : {}),
        ...(conn.databases[0] ? { defaultDatabase: conn.databases[0] } : {}),
        databases: [...conn.databases],
      },
      this.#box.open(access ? access.secret : conn.secret),
      { connectionId: conn.id, ...(this.#slots ? { slots: this.#slots } : {}) },
    );
    this.#cache.set(key, { stamp, connector });
    return connector;
  }

  /** A throwaway connector to check a credential before saving it. The caller closes it. */
  probe(kind: string, settings: ConnectionSettings, password: string): Connector {
    const factory = this.#factories[kind];
    if (!factory) throw new Error(`No connector for kind "${kind}"`);
    return factory(settings, password);
  }

  /** The key that encrypts connection credentials. */
  get box(): SecretBox {
    return this.#box;
  }

  async closeAll(): Promise<void> {
    const all = [...this.#cache.values()];
    this.#cache.clear();
    await Promise.allSettled(all.map((e) => e.connector.close()));
  }
}
