import type { SecretBox } from '../crypto.js';
import type { ConnectionRow } from '../admin.js';
import { agentConnector } from '../agents/connector.js';
import { MemoryRelay, type AgentRelay } from '../agents/relay.js';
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
 * and a caller that gives up (its signal aborts) leaves the queue. A wait has
 * a limit too (the connection's time limit, as the connectors pass it): a
 * database that stopped answering keeps its turns taken, and the queue behind
 * them would otherwise wait one time limit after another.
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

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal, waitMs?: number): Promise<T> {
    if (signal?.aborted) throw cancelled();
    if (this.#free > 0) this.#free -= 1;
    else await this.#wait(signal, waitMs);
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next.go();
      else this.#free += 1;
    }
  }

  #wait(signal?: AbortSignal, waitMs?: number): Promise<void> {
    if (this.#waiting.length >= this.#maxWaiting) throw connectionBusy();
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const entry = {
        go: () => {
          signal?.removeEventListener('abort', leave);
          clearTimeout(timer);
          resolve();
        },
      };
      const out = () => {
        const at = this.#waiting.indexOf(entry);
        if (at >= 0) this.#waiting.splice(at, 1);
        signal?.removeEventListener('abort', leave);
        clearTimeout(timer);
      };
      const leave = () => {
        out();
        reject(cancelled());
      };
      if (waitMs !== undefined) {
        timer = setTimeout(() => {
          out();
          reject(connectionBusy());
        }, waitMs);
        timer.unref();
      }
      signal?.addEventListener('abort', leave, { once: true });
      this.#waiting.push(entry);
    });
  }
}

/** What a query hears while its connection's database is not answering. */
export const notAnswering = (seconds: number) =>
  new UserError(
    `The database of this connection is not answering. The platform tries it again in ${seconds} s.`,
    'invalid',
    'connection.not_answering',
    { p1: seconds },
  );

/**
 * A database that stopped answering: after a few queries in a row got no
 * answer at all, the next ones are told at once for a while, instead of each
 * taking a turn and waiting out its time limit; then one is let through to
 * try again. Any answer, even an error, shows the database is there.
 */
export class Silence {
  #misses = 0;
  #until = 0;

  constructor(
    readonly after = 2,
    readonly forMs = 15_000,
  ) {}

  /** Throws while the database is taken as not answering. */
  check(): void {
    const left = this.left();
    if (left > 0) throw notAnswering(left);
  }

  /** Seconds left before it is tried again; 0 when it may be tried now. */
  left(): number {
    const ms = this.#until - performance.now();
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  }

  answered(): void {
    this.#misses = 0;
    this.#until = 0;
  }

  missed(): void {
    this.#misses += 1;
    if (this.#misses >= this.after) this.#until = performance.now() + this.forMs;
  }
}

/** One live connector per connection, rebuilt when the connection changes. */
export class ConnectorPool {
  readonly #cache = new Map<string, { stamp: string; connector: Connector }>();
  readonly #factories: Record<string, ConnectorFactory>;
  readonly #box: SecretBox;
  readonly #slots: QuerySlots | undefined;
  readonly #relay: AgentRelay;

  /**
   * With `slots`, connectors that can count their queries with every server
   * process (ClickHouse) take a slot there too; without them, each process
   * counts its own. `relay` hands the queries of connections an agent
   * reaches to their agents (in this process's memory unless given).
   */
  constructor(factories: Record<string, ConnectorFactory>, box: SecretBox, options: { slots?: QuerySlots | undefined; relay?: AgentRelay | undefined } = {}) {
    this.#factories = factories;
    this.#box = box;
    this.#slots = options.slots;
    this.#relay = options.relay ?? new MemoryRelay();
  }

  /** Where the queries of connections an agent reaches wait for their agents. */
  get relay(): AgentRelay {
    return this.#relay;
  }

  /**
   * The connector of a connection, with the team's credential or, for the
   * members of an area that has its own, with that one (connection-access.ts).
   * Each credential has its own connector; they share the connection's limit
   * of queries at once.
   */
  get(conn: ConnectionRow, access?: PersonAccess | null): Connector {
    // The team's databases are part of what the connector checks: a change rebuilds it.
    const stamp = `${new Date(conn.updated_at).toISOString()}|${conn.databases.join(',')}|${access?.stamp ?? ''}|${conn.agent_id ?? ''}`;
    const key = access ? `${conn.id}|${access.id}` : conn.id;
    const hit = this.#cache.get(key);
    if (hit && hit.stamp === stamp) return hit.connector;
    if (hit) void hit.connector.close().catch(() => undefined);
    const settings = {
      ...conn.settings,
      ...(access ? { username: access.username } : {}),
      ...(conn.databases[0] ? { defaultDatabase: conn.databases[0] } : {}),
      databases: [...conn.databases],
    };
    const password = this.#box.open(access ? access.secret : conn.secret);
    let connector: Connector;
    if (conn.agent_id) connector = agentConnector(this.#relay, conn.agent_id, conn.kind, settings, password);
    else {
      const factory = this.#factories[conn.kind];
      if (!factory) throw new Error(`No connector for kind "${conn.kind}"`);
      connector = factory(settings, password, { connectionId: conn.id, ...(this.#slots ? { slots: this.#slots } : {}) });
    }
    this.#cache.set(key, { stamp, connector });
    return connector;
  }

  /** A throwaway connector to check a credential before saving it, directly or through an agent. The caller closes it. */
  probe(kind: string, settings: ConnectionSettings, password: string, agentId?: string | null): Connector {
    if (agentId) return agentConnector(this.#relay, agentId, kind, settings, password);
    const factory = this.#factories[kind];
    if (!factory) throw new Error(`No connector for kind "${kind}"`);
    return factory(settings, password);
  }

  /** The key that encrypts connection credentials. */
  get box(): SecretBox {
    return this.#box;
  }

  async closeAll(): Promise<void> {
    this.#relay.close();
    const all = [...this.#cache.values()];
    this.#cache.clear();
    await Promise.allSettled(all.map((e) => e.connector.close()));
  }
}
