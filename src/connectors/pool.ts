import type { SecretBox } from '../crypto.js';
import type { ConnectionRow } from '../admin.js';
import type { ConnectionSettings, Connector, ConnectorFactory } from './types.js';

/** One live connector per connection, rebuilt when the connection changes. */
export class ConnectorPool {
  readonly #cache = new Map<string, { stamp: string; connector: Connector }>();
  readonly #factories: Record<string, ConnectorFactory>;
  readonly #box: SecretBox;

  constructor(factories: Record<string, ConnectorFactory>, box: SecretBox) {
    this.#factories = factories;
    this.#box = box;
  }

  get(conn: ConnectionRow): Connector {
    const stamp = new Date(conn.updated_at).toISOString();
    const hit = this.#cache.get(conn.id);
    if (hit && hit.stamp === stamp) return hit.connector;
    if (hit) void hit.connector.close().catch(() => undefined);
    const factory = this.#factories[conn.kind];
    if (!factory) throw new Error(`No connector for kind "${conn.kind}"`);
    const connector = factory(
      { ...conn.settings, ...(conn.databases[0] ? { defaultDatabase: conn.databases[0] } : {}) },
      this.#box.open(conn.secret),
    );
    this.#cache.set(conn.id, { stamp, connector });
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
