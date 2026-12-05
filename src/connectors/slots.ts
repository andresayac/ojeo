import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Db } from '../db.js';
import { cancelled, connectionBusy } from './pool.js';

/**
 * Queries running at once on one connection, counted on every server process
 * that shares the platform's database, so N processes still send a database
 * no more than its connection's limit. A connection has one slot per query it
 * may run at once (one row each in query_slots); a query takes a free one
 * before it runs and gives it back when it ends. While every slot is taken it
 * tries again after a pause that grows, until its caller gives up or it has
 * waited as long as the query itself may run: then the connection is busy.
 *
 * A slot is held on a lease that runs out on its own: a query's time is
 * limited, so the lease lasts as long as the query can take plus a margin,
 * and the slot of a process that stopped in the middle frees itself without
 * any heartbeat. Each process still keeps its own queue in front (the Gate),
 * so the waiting people see stays the same.
 */

/** Added to the longest a query can take: for its slot to be given back, and for a busy machine. */
export const LEASE_MARGIN_MS = 15_000;
/**
 * The first pause between tries for a slot, and the longest one: a slot freed
 * on another process is noticed within it, and a query that waits long tries
 * twice a second (one small statement each time).
 */
const FIRST_PAUSE_MS = 25;
const LONGEST_PAUSE_MS = 500;

export interface SlotRequest {
  /** Queries the connection may run at once. */
  size: number;
  /** The longest the work can take while it holds the slot. */
  holdMs: number;
  /** The longest to wait for a free slot. */
  waitMs: number;
  signal?: AbortSignal | undefined;
}

interface Lease {
  connectionId: string;
  slot: number;
  leaseId: string;
}

export class QuerySlots {
  /** Whose leases these are (a process), on their rows, to give them all back when it stops. */
  readonly holder = randomUUID();

  constructor(readonly db: Db) {}

  /** Runs `fn` holding one of the connection's slots, once one is free. */
  async run<T>(connectionId: string, request: SlotRequest, fn: () => Promise<T>): Promise<T> {
    const lease = await this.#take(connectionId, request);
    try {
      return await fn();
    } finally {
      await this.#release(lease);
    }
  }

  async #take(connectionId: string, { size, holdMs, waitMs, signal }: SlotRequest): Promise<Lease> {
    const giveUpAt = Date.now() + waitMs;
    let pause = FIRST_PAUSE_MS;
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const lease = await this.#claim(connectionId, Math.max(1, size), holdMs + LEASE_MARGIN_MS);
      if (lease) {
        // The caller left while the slot was being taken: it goes back at once.
        if (signal?.aborted) {
          await this.#release(lease);
          throw cancelled();
        }
        return lease;
      }
      const left = giveUpAt - Date.now();
      if (left <= 0) throw connectionBusy();
      // Somewhere between half the pause and all of it, so processes that wait do not try in step.
      await delay(Math.min(left, pause * (0.5 + Math.random() / 2)), undefined, signal ? { signal } : {}).catch(() => {
        throw cancelled();
      });
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }

  /**
   * Takes a slot that is free (no row) or whose lease ran out, in one
   * statement. Two processes that pick the same slot at once wait for each
   * other on its row, and the second gets nothing and tries again; a random
   * pick makes that rare.
   */
  async #claim(connectionId: string, size: number, leaseMs: number): Promise<Lease | undefined> {
    const leaseId = randomUUID();
    const rows = await this.db.query<{ slot: number }>(
      `INSERT INTO query_slots AS s (connection_id, slot, lease_id, holder, expires_at)
       SELECT $1::uuid, n, $2::uuid, $3::text, now() + $4::double precision * interval '1 millisecond'
         FROM generate_series(0, $5::integer - 1) AS n
        WHERE NOT EXISTS (SELECT 1 FROM query_slots h WHERE h.connection_id = $1::uuid AND h.slot = n AND h.expires_at > now())
        ORDER BY random()
        LIMIT 1
       ON CONFLICT (connection_id, slot) DO UPDATE
          SET lease_id = EXCLUDED.lease_id, holder = EXCLUDED.holder, taken_at = now(), expires_at = EXCLUDED.expires_at
        WHERE s.expires_at <= now()
       RETURNING slot`,
      [connectionId, leaseId, this.holder, leaseMs, size],
    );
    return rows[0] ? { connectionId, slot: rows[0].slot, leaseId } : undefined;
  }

  /** Gives a slot back, if its lease is still this one. Never throws: a lease that stays runs out on its own. */
  async #release(lease: Lease): Promise<void> {
    try {
      await this.db.query('DELETE FROM query_slots WHERE connection_id = $1 AND slot = $2 AND lease_id = $3', [lease.connectionId, lease.slot, lease.leaseId]);
    } catch (err) {
      console.error('[query slots] release:', err instanceof Error ? err.message : err);
    }
  }

  /** Gives back every slot this holder took, when its process stops: they are free at once on the others. */
  async releaseAll(): Promise<number> {
    return (await this.db.query('DELETE FROM query_slots WHERE holder = $1 RETURNING 1', [this.holder])).length;
  }
}

/** Deletes slots whose lease ran out: their process stopped without giving them back (housekeeping). */
export async function sweepQuerySlots(db: Db): Promise<number> {
  return (await db.query('DELETE FROM query_slots WHERE expires_at <= now() RETURNING 1')).length;
}
