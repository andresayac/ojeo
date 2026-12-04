import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';

/**
 * Assistant turns running now, kept in the platform's database so that every
 * server process sees the same ones: one turn at a time per conversation, and
 * at most two per person and six per team (each running turn may spend before
 * the monthly limit is checked again). A turn refreshes its heartbeat while it
 * runs and deletes its row when it ends. The row of a process that died stops
 * counting once its heartbeat is older than TURN_STALE_MS, and housekeeping
 * deletes it.
 */

export const MAX_TURNS_PER_PERSON = 2;
export const MAX_TURNS_PER_TEAM = 6;
/** How often a running turn says it is still running. */
export const HEARTBEAT_MS = 20_000;
/** A turn whose last heartbeat is older than this no longer counts: its process stopped. */
export const TURN_STALE_MS = 60_000;
/**
 * This process, on the rows of its turns. A new one at every start: what a
 * process left behind when it stopped expires with its heartbeat.
 */
export const PROCESS_ID = randomUUID();

/** Rows with a heartbeat after this still run. */
const FRESH_SINCE = `now() - interval '${TURN_STALE_MS} milliseconds'`;
/** Claims take turns, on every process: each counts the rows of the ones before it. */
const CLAIM_LOCK = 727_275;

export interface RunningTurn {
  readonly conversationId: string;
  /** Stops the heartbeat and deletes the row. Never throws. */
  release(): Promise<void>;
}

/**
 * Claims a turn in a conversation: one statement that adds the turn's row,
 * unless the conversation already runs one or the person or the team is at
 * its limit. 'busy' and 'too_many' say which.
 */
export async function claimTurn(
  db: Db,
  input: { conversationId: string; userId: string; teamId: string },
  options: { heartbeatMs?: number } = {},
): Promise<RunningTurn | 'busy' | 'too_many'> {
  const turnId = randomUUID();
  const outcome = await db.transaction(async (tx) => {
    // Without it, two claims at the same moment (on two processes) would not see each
    // other's row and could both pass the limit.
    await tx.query(`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`);
    const claimed = await tx.query(
      `INSERT INTO running_turns AS t (conversation_id, user_id, team_id, process_id, turn_id)
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid
        WHERE (SELECT count(*) FROM running_turns
                WHERE user_id = $2::uuid AND conversation_id <> $1::uuid AND heartbeat_at > ${FRESH_SINCE}) < $6::integer
          AND (SELECT count(*) FROM running_turns
                WHERE team_id = $3::uuid AND conversation_id <> $1::uuid AND heartbeat_at > ${FRESH_SINCE}) < $7::integer
       ON CONFLICT (conversation_id) DO UPDATE
          SET user_id = EXCLUDED.user_id, team_id = EXCLUDED.team_id, process_id = EXCLUDED.process_id,
              turn_id = EXCLUDED.turn_id, started_at = now(), heartbeat_at = now()
        WHERE t.heartbeat_at <= ${FRESH_SINCE}
       RETURNING turn_id`,
      [input.conversationId, input.userId, input.teamId, PROCESS_ID, turnId, MAX_TURNS_PER_PERSON, MAX_TURNS_PER_TEAM],
    );
    if (claimed.length) return 'claimed' as const;
    const busy = await tx.query(`SELECT 1 FROM running_turns WHERE conversation_id = $1 AND heartbeat_at > ${FRESH_SINCE}`, [input.conversationId]);
    return busy.length ? ('busy' as const) : ('too_many' as const);
  });
  if (outcome !== 'claimed') return outcome;

  const { conversationId } = input;
  const beat = setInterval(() => {
    db.query('UPDATE running_turns SET heartbeat_at = now() WHERE conversation_id = $1 AND turn_id = $2', [conversationId, turnId]).catch((err: unknown) =>
      console.error('[chat] turn heartbeat:', err instanceof Error ? err.message : err),
    );
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  beat.unref();
  let released = false;
  return {
    conversationId,
    async release() {
      if (released) return;
      released = true;
      clearInterval(beat);
      try {
        await db.query('DELETE FROM running_turns WHERE conversation_id = $1 AND turn_id = $2', [conversationId, turnId]);
      } catch (err) {
        console.error('[chat] turn release:', err instanceof Error ? err.message : err);
      }
    },
  };
}

/** True while a turn runs in the conversation, on any process. */
export async function isTurnRunning(db: Db, conversationId: string): Promise<boolean> {
  const rows = await db.query(`SELECT 1 FROM running_turns WHERE conversation_id = $1 AND heartbeat_at > ${FRESH_SINCE}`, [conversationId]);
  return rows.length > 0;
}

/** Deletes the rows of this process's turns, when it stops: the conversations are free at once. */
export async function releaseProcessTurns(db: Db): Promise<number> {
  return (await db.query('DELETE FROM running_turns WHERE process_id = $1 RETURNING 1', [PROCESS_ID])).length;
}

/** Deletes rows whose process stopped without deleting them (housekeeping). */
export async function sweepStaleTurns(db: Db): Promise<number> {
  return (await db.query(`DELETE FROM running_turns WHERE heartbeat_at <= ${FRESH_SINCE} RETURNING 1`)).length;
}
