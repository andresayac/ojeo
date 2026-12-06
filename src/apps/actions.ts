import { audit } from '../audit.js';
import type { Principal } from '../auth.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { syncTools, type AppRow } from './apps.js';
import { endpointFor } from './accounts.js';
import { actionView, asData, callsToday, logCall, outcomeOf, readResult, silenceOf, type ActionRow, type ActionView } from './calls.js';
import { appFailure, openApp } from './client.js';
import { exposedName } from './toolbox.js';

/**
 * Action tools of the team's applications (MCP-9): the assistant proposes a
 * call and the person who asked confirms or rejects it, seeing the exact
 * arguments. Only then, within an hour, does it run, once, as the version of
 * the tool a lead enabled; the assistant learns the outcome with the
 * person's next message.
 */

/** What an action's answer keeps, for the person and the assistant. */
const RESULT_CHARS = 4_000;

/** The actions proposed in a conversation, by the model's id of each call. */
export async function actionsOf(db: Db, conversationId: string): Promise<Map<string, ActionView>> {
  const rows = await db.query<ActionRow>('SELECT * FROM app_actions WHERE conversation_id = $1 ORDER BY created_at', [conversationId]);
  return new Map(rows.map((r) => [r.tool_use_id, actionView(r)]));
}

/** A note for the assistant, with the person's next message. */
async function note(db: Db, conversationId: string, line: string): Promise<void> {
  await db.query(`UPDATE conversations SET pending_note = CASE WHEN pending_note IS NULL THEN $2 ELSE pending_note || chr(10) || $2 END WHERE id = $1`, [conversationId, line]);
}

/**
 * The person's decision about an action the assistant proposed in their
 * conversation. Confirming runs it; either way the assistant is told.
 */
export async function decideAction(
  services: { db: Db; pool: { box: SecretBox }; publicUrl?: string | undefined },
  who: Principal,
  input: { conversationId: string; actionId: string; confirm: boolean },
): Promise<ActionView> {
  const { db } = services;
  if (who.role === 'viewer') throw new UserError('Viewers do not run actions in other applications.', 'forbidden', 'app.action_viewer');
  if (!/^[0-9a-f-]{36}$/i.test(input.actionId)) throw new UserError('This action does not exist.', 'not_found', 'app.action_not_found');
  const claimed = await db.query<ActionRow>(
    `UPDATE app_actions SET status = $3, decided_by = $4, decided_at = now()
      WHERE id = $1 AND conversation_id = $2 AND status = 'pending' AND created_at > now() - interval '1 hour'
      RETURNING *`,
    [input.actionId, input.conversationId, input.confirm ? 'running' : 'rejected', who.userId],
  );
  const action = claimed[0];
  if (!action) {
    const [row] = await db.query<ActionRow>('SELECT * FROM app_actions WHERE id = $1 AND conversation_id = $2', [input.actionId, input.conversationId]);
    if (!row) throw new UserError('This action does not exist.', 'not_found', 'app.action_not_found');
    if (actionView(row).status === 'expired') throw new UserError('This action waited more than an hour: ask the assistant again.', 'invalid', 'app.action_expired');
    throw new UserError('This action was already decided.', 'invalid', 'app.action_decided');
  }
  const exposed = exposedName(action.app, action.tool);
  const record = (outcome: string) =>
    audit(db, {
      organizationId: who.organizationId,
      teamId: who.teamId,
      actorId: who.userId,
      action: 'app.action',
      target: `${action.app} / ${action.tool}`,
      details: { decision: input.confirm ? 'confirmed' : 'rejected', outcome, args: action.args, conversation: input.conversationId },
    });

  if (!input.confirm) {
    await note(db, input.conversationId, `- The person rejected your call of ${exposed} with ${JSON.stringify(action.args)}: it did not run. Do not propose it again unless they ask.`);
    await record('rejected');
    return actionView(action);
  }

  const finish = async (status: 'done' | 'failed', result: string, toAssistant: string): Promise<ActionView> => {
    const rows = await db.query<ActionRow>('UPDATE app_actions SET status = $2, result = $3 WHERE id = $1 RETURNING *', [action.id, status, result.slice(0, RESULT_CHARS)]);
    await note(db, input.conversationId, toAssistant);
    await record(status);
    return actionView(rows[0]!);
  };
  const notRun = (why: string) => finish('failed', why, `- The person confirmed your call of ${exposed}, but it did not run: ${why}`);

  // Still the tool a lead enabled, in the version proposed.
  const [app] = action.app_id
    ? await db.query<AppRow & { max_per_day: number }>(
        `SELECT a.*, t.max_per_day FROM apps a JOIN app_tools t ON t.app_id = a.id
          WHERE a.id = $1 AND t.name = $2 AND t.class = 'action' AND t.approved_hash = t.hash AND t.hash = $3`,
        [action.app_id, action.tool, action.tool_hash],
      )
    : [];
  if (!app) return notRun('the tool changed or is no longer enabled since it was proposed.');
  const base = { teamId: who.teamId, appId: app.id, app: action.app, tool: action.tool, userId: who.userId, conversationId: input.conversationId, source: 'action' as const, args: action.args };
  if ((await callsToday(db, app.id, action.tool)) >= app.max_per_day) {
    await logCall(db, { ...base, outcome: 'refused', error: 'Daily limit reached.' });
    return notRun(`it reached the ${app.max_per_day} calls a day the team allows it.`);
  }
  const silence = silenceOf(app.id);
  const left = silence.left();
  if (left > 0) {
    await logCall(db, { ...base, outcome: 'unreachable', error: 'Not answering a moment ago.' });
    return notRun(`the application did not answer a moment ago; try again in ${left} s.`);
  }

  const started = performance.now();
  let session: Awaited<ReturnType<typeof openApp>> | null = null;
  try {
    // As the person who confirms it: their own account where the application asks for it.
    session = await openApp(await endpointFor({ db, box: services.pool.box, publicUrl: services.publicUrl ?? '' }, app, who.userId));
    const listed = await session.tools();
    await syncTools(db, app.id, listed);
    if (listed.find((t) => t.name === action.tool)?.hash !== action.tool_hash) {
      await logCall(db, { ...base, outcome: 'refused', error: 'The tool changed.' });
      return await notRun('the application describes the tool differently now, so it is off until a team lead looks at it again.');
    }
    const result = await session.call(action.tool, action.args);
    silence.answered();
    const ms = Math.round(performance.now() - started);
    const { text } = readResult(result);
    if (result.isError) {
      await logCall(db, { ...base, outcome: 'error', ms, error: text, bytes: Buffer.byteLength(text) });
      return await finish('failed', text, `- The person confirmed your call of ${exposed}, and the application answered with an error:\n${asData(action.app, action.tool, text, { max: RESULT_CHARS })}`);
    }
    await logCall(db, { ...base, outcome: 'ok', ms, bytes: Buffer.byteLength(text) });
    return await finish('done', text, `- The person confirmed your call of ${exposed} with ${JSON.stringify(action.args)}, and it ran. The application answered:\n${asData(action.app, action.tool, text, { max: RESULT_CHARS })}`);
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    const failure = appFailure(err, app.timeout_ms);
    if (failure.failure === 'timeout' || failure.failure === 'unreachable') silence.missed();
    await logCall(db, { ...base, outcome: outcomeOf(failure), ms, error: failure.message });
    // A call that timed out may still have happened: the person is told so.
    const why = failure.failure === 'timeout' ? `${failure.message} It may still have happened: check in the application.` : failure.message;
    return finish('failed', why, `- The person confirmed your call of ${exposed}, but the application could not be used: ${why}`);
  } finally {
    await session?.close();
  }
}
