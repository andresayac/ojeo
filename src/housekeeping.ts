import type { Db } from './db.js';
import { sweepQuerySlots } from './connectors/slots.js';
import { trimResults } from './results.js';
import { sweepStaleTurns } from './turns.js';

/**
 * Tables that only grow are trimmed at start and once an hour: sessions past
 * their end, password links and invitations long closed, brake windows that
 * ended, share-link unlock keys that expired, assistant turns whose process
 * stopped without saying so, dashboard results past their time (and the
 * oldest beyond what they may take together), query slots whose process
 * stopped without giving them back, and the query log beyond what connection
 * health and the people who look at it use.
 */

/** Days the query log keeps; connection health reads the last day. */
export const QUERY_LOG_DAYS = 90;

export async function sweep(db: Db): Promise<Record<string, number>> {
  const run = async (sql: string) => (await db.query(`${sql} RETURNING 1`)).length;
  return {
    sessions: await run('DELETE FROM sessions WHERE expires_at < now()'),
    password_resets: await run(`DELETE FROM password_resets WHERE expires_at < now() - interval '7 days'`),
    invitations: await run(
      `DELETE FROM invitations
        WHERE (accepted_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < now())
          AND GREATEST(created_at, expires_at, COALESCE(accepted_at, created_at), COALESCE(revoked_at, created_at)) < now() - interval '90 days'`,
    ),
    query_log: await run(`DELETE FROM query_log WHERE created_at < now() - interval '${QUERY_LOG_DAYS} days'`),
    rate_limits: await run('DELETE FROM rate_limits WHERE window_end < now()'),
    share_unlocks: await run('DELETE FROM share_unlocks WHERE expires_at < now()'),
    // Single sign-ons that never came back from the provider (each lasts ten minutes).
    sso_states: await run(`DELETE FROM sso_states WHERE created_at < now() - interval '1 hour'`),
    running_turns: await sweepStaleTurns(db),
    dataset_results: await trimResults(db),
    query_slots: await sweepQuerySlots(db),
  };
}

/** Sweeps now and every hour. The timer never keeps the process alive. */
export function startHousekeeping(db: Db, everyMs = 3_600_000): NodeJS.Timeout {
  const once = () =>
    sweep(db).catch((err: unknown) => console.error('[housekeeping]', err instanceof Error ? err.message : err));
  void once();
  const timer = setInterval(() => void once(), everyMs);
  timer.unref();
  return timer;
}
