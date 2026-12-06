import type { Db } from './db.js';
import { UserError } from './errors.js';

/**
 * How long an organization keeps what its people asked and did: the
 * conversations with the assistant (their messages, evidence, attached files
 * and ratings go with them), the query log, and the activity log. An
 * organization admin chooses; the hourly housekeeping deletes what is older.
 * Spending on the assistant is kept: it is counted apart, without what was asked.
 */

/** The lengths an admin may choose, in days; null keeps them as long as the organization exists. */
export const RETENTION_CHOICES = {
  conversations: [30, 90, 180, 365, 730, null],
  query_log: [7, 30, 90, 180, 365],
  activity: [90, 365, 730, 1825, null],
} as const;

export type RetentionKind = keyof typeof RETENTION_CHOICES;

export interface Retention {
  conversations: number | null;
  query_log: number;
  activity: number | null;
}

const COLUMNS: Record<RetentionKind, string> = {
  conversations: 'keep_conversations_days',
  query_log: 'keep_query_log_days',
  activity: 'keep_activity_days',
};

export async function retentionOf(db: Db, organizationId: string): Promise<Retention> {
  const [row] = await db.query<{ conversations: number | null; query_log: number; activity: number | null }>(
    `SELECT keep_conversations_days AS conversations, keep_query_log_days AS query_log, keep_activity_days AS activity
       FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return row ?? { conversations: null, query_log: 90, activity: null };
}

/** Sets the lengths given (the others stay), each one of its choices. */
export async function setRetention(db: Db, organizationId: string, input: Record<string, unknown>): Promise<Retention> {
  const sets: string[] = [];
  const values: unknown[] = [organizationId];
  for (const kind of Object.keys(RETENTION_CHOICES) as RetentionKind[]) {
    if (!Object.hasOwn(input, kind)) continue;
    const value = input[kind];
    const choices = RETENTION_CHOICES[kind] as readonly (number | null)[];
    if (!choices.includes(value as number | null)) {
      const list = choices.map((c) => (c === null ? 'null' : String(c))).join(', ');
      throw new UserError(`${kind} must be one of ${list} (days; null keeps them).`, 'invalid', 'org.bad_retention', { p1: kind, p2: list });
    }
    values.push(value);
    sets.push(`${COLUMNS[kind]} = $${values.length}`);
  }
  if (sets.length) await db.query(`UPDATE organizations SET ${sets.join(', ')} WHERE id = $1`, values);
  return retentionOf(db, organizationId);
}

/**
 * Deletes what each organization keeps no longer: conversations idle for
 * longer than it keeps them (never one the assistant is answering), queries
 * logged and activity recorded before then.
 */
export async function sweepRetention(db: Db): Promise<{ conversations: number; query_log: number; app_calls: number; audit_log: number }> {
  const count = async (sql: string) => (await db.query(`${sql} RETURNING 1`)).length;
  return {
    conversations: await count(
      `DELETE FROM conversations c USING teams t, organizations o
        WHERE t.id = c.team_id AND o.id = t.organization_id AND o.keep_conversations_days IS NOT NULL
          AND c.updated_at < now() - make_interval(days => o.keep_conversations_days)
          AND NOT EXISTS (SELECT 1 FROM running_turns r WHERE r.conversation_id = c.id)`,
    ),
    query_log: await count(
      `DELETE FROM query_log q USING teams t, organizations o
        WHERE t.id = q.team_id AND o.id = t.organization_id
          AND q.created_at < now() - make_interval(days => o.keep_query_log_days)`,
    ),
    // Calls to the applications' tools are kept as long as the queries.
    app_calls: await count(
      `DELETE FROM app_calls a USING teams t, organizations o
        WHERE t.id = a.team_id AND o.id = t.organization_id
          AND a.created_at < now() - make_interval(days => o.keep_query_log_days)`,
    ),
    audit_log: await count(
      `DELETE FROM audit_log a USING organizations o
        WHERE o.id = a.organization_id AND o.keep_activity_days IS NOT NULL
          AND a.created_at < now() - make_interval(days => o.keep_activity_days)`,
    ),
  };
}
