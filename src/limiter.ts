import { isIP } from 'node:net';
import { hashToken } from './crypto.js';
import type { Db } from './db.js';

/**
 * Counts attempts per key in a time window, in the platform's database, so
 * every server process counts the same attempts and a restart forgets none.
 *
 * An attempt is counted when it starts (`take`), before any slow work such as
 * hashing a password, so many requests sent at once cannot all slip in before
 * the first failure is recorded. A window starts with the first attempt of a
 * key and lasts `windowMs`; housekeeping deletes the ones that ended. Keys come
 * from requests and can hold an email: only their SHA-256 is stored.
 */
export class Limiter {
  constructor(
    /** Tells the brakes apart: the same key counts separately under each name. */
    readonly name: string,
    readonly max: number,
    readonly windowMs: number,
  ) {}

  /**
   * Counts one attempt for `key`, in one statement. False when the key already
   * used up its window. `subject` (an email) lets `clearSubject` lift every key
   * about it at once.
   */
  async take(db: Db, key: string, subject?: string): Promise<boolean> {
    const rows = await db.query<{ count: number }>(
      `INSERT INTO rate_limits AS r (key_hash, subject_hash, window_start, window_end, count)
       VALUES ($1, $2, now(), now() + $3::double precision * interval '1 millisecond', 1)
       ON CONFLICT (key_hash) DO UPDATE SET
         window_start = CASE WHEN r.window_end <= now() THEN now() ELSE r.window_start END,
         window_end = CASE WHEN r.window_end <= now() THEN EXCLUDED.window_end ELSE r.window_end END,
         count = CASE WHEN r.window_end <= now() THEN 1 ELSE LEAST(r.count, $4::integer) + 1 END
       RETURNING count`,
      [this.keyHash(key), subject === undefined ? null : hashToken(subject), this.windowMs, this.max],
    );
    return rows[0]!.count <= this.max;
  }

  /** Gives back an attempt that turned out right, so right ones do not use up a window others share. */
  async giveBack(db: Db, key: string): Promise<void> {
    await db.query('UPDATE rate_limits SET count = count - 1 WHERE key_hash = $1 AND window_end > now() AND count > 0', [this.keyHash(key)]);
  }

  /** Forgets `key`: after a success. */
  async clear(db: Db, key: string): Promise<void> {
    await db.query('DELETE FROM rate_limits WHERE key_hash = $1', [this.keyHash(key)]);
  }

  /** What the database keeps instead of the key. */
  keyHash(key: string): string {
    return hashToken(`${this.name}\n${key}`);
  }
}

/** Forgets every key taken with this subject, under any brake: when the thing they protect changed. */
export async function clearSubject(db: Db, subject: string): Promise<void> {
  await db.query('DELETE FROM rate_limits WHERE subject_hash = $1', [hashToken(subject)]);
}

/** Longest email address a request may carry (RFC 5321). */
export const MAX_EMAIL_LENGTH = 254;
/** Longest password accepted; hashing longer ones only costs time. */
export const MAX_PASSWORD_LENGTH = 1_024;

// ---- client addresses ---------------------------------------------------------

/**
 * The address a request comes from. With no proxy in front (`trustProxy` 0)
 * it is the connection's. Behind `trustProxy` reverse proxies, each of which
 * adds the address it received the request from to the right of
 * X-Forwarded-For, it is the entry that many places from the right: whatever
 * is further left was written by the client and proves nothing. A header with
 * fewer entries gives its leftmost one. Undefined when there is none that
 * reads as an IP address.
 */
export function clientAddress(socket: string | undefined, forwardedFor: string | undefined, trustProxy: number): string | undefined {
  if (trustProxy <= 0) return normalizeAddress(socket);
  const hops = (forwardedFor ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // The connection, then each address the proxies added, nearest first.
  const chain = [socket, ...hops.reverse()];
  return normalizeAddress(chain[Math.min(trustProxy, chain.length - 1)]);
}

/**
 * An IP address as one spelling: without port, brackets or zone, in lower
 * case, and an IPv4 address mapped into IPv6 (::ffff:192.0.2.1) as IPv4.
 */
export function normalizeAddress(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let a = raw.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracketed) a = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(':'));
  a = a.replace(/%.*$/, '');
  const kind = isIP(a);
  if (kind === 4) return a;
  if (kind !== 6) return undefined;
  const g = ipv6Groups(a);
  if (g && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.');
  }
  return a;
}

/**
 * What the brakes count an address as. An IPv6 address counts as its /64
 * network: one machine usually holds a whole /64, and could otherwise use a
 * new address for every attempt.
 */
export function addressKey(address: string): string | undefined {
  const a = normalizeAddress(address);
  if (!a || isIP(a) === 4) return a;
  const g = ipv6Groups(a);
  return g ? `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64` : undefined;
}

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  // A dotted IPv4 tail (::ffff:192.0.2.1) is the last two groups.
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const [b1, b2, b3, b4] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((b1 << 8) | b2).toString(16)}:${((b3 << 8) | b4).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const zeros = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(0, zeros)).fill('0'), ...tail].map((x) => parseInt(x, 16));
  return groups.length === 8 && groups.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? groups : null;
}
