import type { Db } from './db.js';
import { sweepQuerySlots } from './connectors/slots.js';
import { trimResults } from './results.js';
import { sweepRetention } from './retention.js';
import { metrics } from './metrics.js';
import { sweepStaleTurns } from './turns.js';
import { sweepBundles } from './pages.js';

/**
 * Tables that only grow are trimmed at start and once an hour: sessions past
 * their end, password links and invitations long closed, brake windows that
 * ended, share-link unlock keys that expired, assistant turns whose process
 * stopped without saying so, dashboard results past their time (and the
 * oldest beyond what they may take together), query slots whose process
 * stopped without giving them back, files of pages no dashboard draws any
 * more; and, as each organization chose, assistant
 * conversations, the query log and the activity log past their time
 * (retention.ts).
 */

export async function sweep(db: Db): Promise<Record<string, number>> {
  const run = async (sql: string) => (await db.query(`${sql} RETURNING 1`)).length;
  const deleted = {
    sessions: await run('DELETE FROM sessions WHERE expires_at < now()'),
    password_resets: await run(`DELETE FROM password_resets WHERE expires_at < now() - interval '7 days'`),
    invitations: await run(
      `DELETE FROM invitations
        WHERE (accepted_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < now())
          AND GREATEST(created_at, expires_at, COALESCE(accepted_at, created_at), COALESCE(revoked_at, created_at)) < now() - interval '90 days'`,
    ),
    rate_limits: await run('DELETE FROM rate_limits WHERE window_end < now()'),
    share_unlocks: await run('DELETE FROM share_unlocks WHERE expires_at < now()'),
    // Single sign-ons that never came back from the provider (each lasts ten minutes).
    sso_states: await run(`DELETE FROM sso_states WHERE created_at < now() - interval '1 hour'`),
    running_turns: await sweepStaleTurns(db),
    dataset_results: await trimResults(db),
    query_slots: await sweepQuerySlots(db),
    // Files of pages made outside the platform that no version of any dashboard draws any more.
    page_bundles: await sweepBundles(db),
    ...(await sweepRetention(db)),
  };
  for (const [table, n] of Object.entries(deleted)) if (n) metrics.housekeeping.inc({ table }, n);
  return deleted;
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
