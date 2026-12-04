/**
 * Counts attempts per key in a time window, in memory, with a bounded size.
 *
 * An attempt is counted when it starts (`take`), before any slow work such as
 * hashing a password, so many requests sent at once cannot all slip in before
 * the first failure is recorded. Keys come from requests (an email, a link), so
 * the map is capped: expired entries go first, then the oldest.
 */
export class Limiter {
  readonly #entries = new Map<string, { count: number; until: number }>();

  constructor(
    readonly max: number,
    readonly windowMs: number,
    readonly capacity = 10_000,
  ) {}

  /** Counts one attempt for `key`. False when the key already used up its window. */
  take(key: string, now = Date.now()): boolean {
    let entry = this.#entries.get(key);
    if (!entry || entry.until <= now) {
      this.#entries.delete(key);
      entry = { count: 0, until: now + this.windowMs };
      this.#make(key, entry, now);
    }
    if (entry.count >= this.max) return false;
    entry.count += 1;
    return true;
  }

  /** True when `key` has no attempts left in its window, without counting one. */
  blocked(key: string, now = Date.now()): boolean {
    const entry = this.#entries.get(key);
    return Boolean(entry && entry.until > now && entry.count >= this.max);
  }

  /** Forgets `key`: after a success, or when the thing it protected changed. */
  clear(key: string): void {
    this.#entries.delete(key);
  }

  get size(): number {
    return this.#entries.size;
  }

  #make(key: string, entry: { count: number; until: number }, now: number) {
    if (this.#entries.size >= this.capacity) {
      for (const [k, v] of this.#entries) if (v.until <= now) this.#entries.delete(k);
      // Still full: the oldest entries (insertion order) make room.
      for (const k of this.#entries.keys()) {
        if (this.#entries.size < this.capacity) break;
        this.#entries.delete(k);
      }
    }
    this.#entries.set(key, entry);
  }
}

/** Longest email address a request may carry (RFC 5321). */
export const MAX_EMAIL_LENGTH = 254;
/** Longest password accepted; hashing longer ones only costs time. */
export const MAX_PASSWORD_LENGTH = 1_024;
