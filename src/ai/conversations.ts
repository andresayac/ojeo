import { randomUUID } from 'node:crypto';
import type { BetaContentBlockParam, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Principal } from '../auth.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { diffDashboards, type BlockChanges } from '../dashboards/diff.js';
import { SUBMIT_ANALYSIS, type AnalysisAnswer, type EvidenceData } from './analysis.js';
import type { DashboardDoc } from '../dashboards/validate.js';

/**
 * Conversations with the web app's assistant. Each belongs to one person in
 * one team. Messages are stored exactly as sent to the model and are never
 * edited: the model's reasoning from earlier turns is only valid while the
 * messages before it stay the same.
 */

export interface ConversationRow {
  id: string;
  team_id: string;
  user_id: string;
  dashboard_id: string | null;
  title: string;
  model: string;
  last_context: string | null;
  /** A note for the assistant, sent with the person's next message. */
  pending_note: string | null;
  mode: ConversationMode;
  created_at: string | Date;
  updated_at: string | Date;
}

export type StoredRole = 'user' | 'assistant' | 'system';
export type ConversationMode = 'build' | 'analysis';

export interface Evidence extends EvidenceData {
  id: string;
  tool: string;
  input: Record<string, unknown>;
}

/** One entry of the transcript the web app shows. */
export type ChatItem =
  | { kind: 'user'; turn: number; text: string }
  | { kind: 'text'; turn: number; text: string }
  | { kind: 'progress'; turn: number; text: string }
  | { kind: 'tool'; turn: number; id: string; name: string; ok: boolean | null; evidence?: string }
  | { kind: 'analysis'; turn: number; answer: AnalysisAnswer }
  | ({ kind: 'change'; turn: number } & TurnChange);

export interface TurnChange {
  dashboard: string;
  title: string;
  from: number;
  to: number;
  blocks: BlockChanges;
  /** The person can undo it: nothing was saved after it and the dashboard existed before. */
  undoable: boolean;
  undone: boolean;
}

const TITLE_LENGTH = 80;

export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

export class Conversations {
  readonly #db: Db;
  readonly #who: Principal;

  constructor(db: Db, who: Principal) {
    this.#db = db;
    this.#who = who;
  }

  async create(input: { model: string; dashboardId: string | null; mode?: ConversationMode }): Promise<ConversationRow> {
    const id = randomUUID();
    await this.#db.query('INSERT INTO conversations (id, team_id, user_id, dashboard_id, model, mode) VALUES ($1, $2, $3, $4, $5, $6)', [
      id,
      this.#who.teamId,
      this.#who.userId,
      input.dashboardId,
      input.model,
      input.mode ?? 'build',
    ]);
    return this.get(id);
  }

  /** A conversation of this person in this team. Anybody else's looks missing. */
  async get(id: string): Promise<ConversationRow> {
    const rows = /^[0-9a-f-]{36}$/i.test(id)
      ? await this.#db.query<ConversationRow>('SELECT * FROM conversations WHERE id = $1 AND team_id = $2 AND user_id = $3', [id, this.#who.teamId, this.#who.userId])
      : [];
    if (!rows[0]) throw new UserError('This conversation does not exist.', 'not_found', 'chat.not_found');
    return rows[0];
  }

  /** This person's conversations, the latest first; only those about one dashboard when it is given. */
  async list(input: { dashboardId?: string | null } = {}) {
    const params: unknown[] = [this.#who.teamId, this.#who.userId];
    let where = 'c.team_id = $1 AND c.user_id = $2';
    if (input.dashboardId) {
      params.push(input.dashboardId);
      where += ' AND c.dashboard_id = $3';
    }
    const rows = await this.#db.query<{ id: string; title: string; slug: string | null; mode: ConversationMode; updated_at: string | Date }>(
      `SELECT c.id, c.title, d.slug, c.mode, c.updated_at FROM conversations c LEFT JOIN dashboards d ON d.id = c.dashboard_id
        WHERE ${where} AND c.title <> '' ORDER BY c.updated_at DESC LIMIT 50`,
      params,
    );
    return rows.map((r) => ({ id: r.id, title: r.title, dashboard: r.slug, mode: r.mode, updated_at: new Date(r.updated_at).toISOString() }));
  }

  async remove(id: string): Promise<void> {
    const c = await this.get(id);
    await this.#db.query('DELETE FROM conversations WHERE id = $1', [c.id]);
  }

  /** The messages to send to the model, exactly as stored. */
  async messages(id: string): Promise<BetaMessageParam[]> {
    const rows = await this.#db.query<{ role: StoredRole; content: string }>(
      'SELECT role, content FROM conversation_messages WHERE conversation_id = $1 ORDER BY seq',
      [id],
    );
    return rows.map((r) => ({ role: r.role, content: JSON.parse(r.content) }) as BetaMessageParam);
  }

  async lastTurn(id: string): Promise<number> {
    const rows = await this.#db.query<{ turn: number | null }>('SELECT max(turn) AS turn FROM conversation_messages WHERE conversation_id = $1', [id]);
    return rows[0]?.turn ?? 0;
  }

  /** Adds messages at the end, in one transaction. */
  async append(id: string, turn: number, entries: BetaMessageParam[]): Promise<void> {
    if (!entries.length) return;
    await this.#db.transaction(async (tx) => {
      const rows = await tx.query<{ seq: number | null }>('SELECT max(seq) AS seq FROM conversation_messages WHERE conversation_id = $1', [id]);
      let seq = rows[0]?.seq ?? 0;
      for (const m of entries) {
        seq += 1;
        await tx.query('INSERT INTO conversation_messages (conversation_id, seq, role, content, turn) VALUES ($1, $2, $3, $4, $5)', [
          id,
          seq,
          m.role,
          JSON.stringify(m.content),
          turn,
        ]);
      }
      await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [id]);
    });
  }

  async update(id: string, fields: { title?: string; lastContext?: string; dashboardId?: string }): Promise<void> {
    if (fields.title !== undefined) await this.#db.query(`UPDATE conversations SET title = $2 WHERE id = $1 AND title = ''`, [id, fields.title]);
    if (fields.lastContext !== undefined) await this.#db.query('UPDATE conversations SET last_context = $2 WHERE id = $1', [id, fields.lastContext]);
    if (fields.dashboardId !== undefined) {
      await this.#db.query('UPDATE conversations SET dashboard_id = $2 WHERE id = $1 AND dashboard_id IS NULL', [id, fields.dashboardId]);
    }
  }

  /** Stores a query result an analysis can cite, and returns its id (E1, E2…). */
  async addEvidence(id: string, turn: number, tool: string, input: unknown, data: EvidenceData): Promise<string> {
    return this.#db.transaction(async (tx) => {
      const rows = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM conversation_evidence WHERE conversation_id = $1', [id]);
      const eid = `E${(rows[0]?.n ?? 0) + 1}`;
      await tx.query(
        'INSERT INTO conversation_evidence (conversation_id, id, turn, tool, input, columns, rows, truncated) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, eid, turn, tool, JSON.stringify(input ?? {}), JSON.stringify(data.columns), JSON.stringify(data.rows), data.truncated],
      );
      return eid;
    });
  }

  /** The column names of each piece of evidence, to check an answer's citations. */
  async evidenceColumns(id: string): Promise<Map<string, string[]>> {
    const rows = await this.#db.query<{ id: string; columns: string }>('SELECT id, columns FROM conversation_evidence WHERE conversation_id = $1', [id]);
    return new Map(rows.map((r) => [r.id, (JSON.parse(r.columns) as { name: string }[]).map((c) => c.name)]));
  }

  async evidence(id: string, eid: string): Promise<Evidence> {
    const rows = await this.#db.query<{ id: string; tool: string; input: string; columns: string; rows: string; truncated: boolean }>(
      'SELECT id, tool, input, columns, rows, truncated FROM conversation_evidence WHERE conversation_id = $1 AND id = $2',
      [id, eid],
    );
    const r = rows[0];
    if (!r) throw new UserError('This evidence does not exist.', 'not_found', 'chat.no_evidence');
    return { id: r.id, tool: r.tool, input: JSON.parse(r.input), columns: JSON.parse(r.columns), rows: JSON.parse(r.rows), truncated: r.truncated };
  }

  /** Keeps a note for the assistant until the person's next message. */
  async addNote(id: string, line: string): Promise<void> {
    await this.#db.query(
      `UPDATE conversations SET pending_note = CASE WHEN pending_note IS NULL THEN $2 ELSE pending_note || chr(10) || $2 END WHERE id = $1`,
      [id, line],
    );
  }

  /** The waiting note, if any. */
  async note(id: string): Promise<string | null> {
    const rows = await this.#db.query<{ pending_note: string | null }>('SELECT pending_note FROM conversations WHERE id = $1', [id]);
    return rows[0]?.pending_note ?? null;
  }

  /** Clears a note once it reached the model; a newer one stays. */
  async clearNote(id: string, sent: string): Promise<void> {
    await this.#db.query('UPDATE conversations SET pending_note = NULL WHERE id = $1 AND pending_note = $2', [id, sent]);
  }

  async recordChange(input: { conversationId: string; turn: number; dashboardId: string; from: number; to: number; blocks: BlockChanges }): Promise<void> {
    await this.#db.query(
      'INSERT INTO conversation_changes (conversation_id, turn, dashboard_id, from_version, to_version, blocks) VALUES ($1, $2, $3, $4, $5, $6)',
      [input.conversationId, input.turn, input.dashboardId, input.from, input.to, JSON.stringify(input.blocks)],
    );
  }

  async markUndone(conversationId: string, turn: number, dashboardId: string): Promise<void> {
    await this.#db.query('UPDATE conversation_changes SET undone = true WHERE conversation_id = $1 AND turn = $2 AND dashboard_id = $3', [
      conversationId,
      turn,
      dashboardId,
    ]);
  }

  async #doc(dashboardId: string, version: number): Promise<DashboardDoc | null> {
    if (version < 1) return null;
    const rows = await this.#db.query<{ doc: DashboardDoc }>(
      `SELECT v.doc FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id
        WHERE v.dashboard_id = $1 AND v.version = $2 AND d.team_id = $3`,
      [dashboardId, version, this.#who.teamId],
    );
    return rows[0]?.doc ?? null;
  }

  /**
   * What the assistant changed in each turn, per dashboard: from the version
   * before its first save in the turn to its last one.
   */
  async changes(id: string): Promise<({ turn: number; dashboardId: string } & TurnChange)[]> {
    const rows = await this.#db.query<{
      turn: number;
      dashboard_id: string;
      slug: string;
      title: string;
      draft_version: number;
      from_version: number;
      to_version: number;
      undone: boolean;
    }>(
      `SELECT c.turn, c.dashboard_id, d.slug, d.title, d.draft_version,
              min(c.from_version) AS from_version, max(c.to_version) AS to_version, bool_or(c.undone) AS undone
         FROM conversation_changes c JOIN dashboards d ON d.id = c.dashboard_id
        WHERE c.conversation_id = $1 AND d.team_id = $2
          -- Only dashboards the person can still edit: access may have changed since.
          AND (d.owner_id = $3 OR (d.visibility = 'team' AND $4 <> 'viewer'))
        GROUP BY c.turn, c.dashboard_id, d.slug, d.title, d.draft_version
        ORDER BY c.turn, d.slug`,
      [id, this.#who.teamId, this.#who.userId, this.#who.role],
    );
    const out: ({ turn: number; dashboardId: string } & TurnChange)[] = [];
    for (const r of rows) {
      const after = await this.#doc(r.dashboard_id, r.to_version);
      if (!after) continue;
      const before = await this.#doc(r.dashboard_id, r.from_version);
      out.push({
        turn: r.turn,
        dashboardId: r.dashboard_id,
        dashboard: r.slug,
        title: r.title,
        from: r.from_version,
        to: r.to_version,
        blocks: diffDashboards(before, after),
        undoable: !r.undone && r.from_version >= 1 && r.draft_version === r.to_version,
        undone: r.undone,
      });
    }
    return out;
  }

  /** The conversation as the web app shows it. Context messages are not shown. */
  async transcript(id: string): Promise<ChatItem[]> {
    const rows = await this.#db.query<{ role: StoredRole; content: string; turn: number }>(
      'SELECT role, content, turn FROM conversation_messages WHERE conversation_id = $1 ORDER BY seq',
      [id],
    );
    const items: ChatItem[] = [];
    const tools = new Map<string, Extract<ChatItem, { kind: 'tool' }>>();
    const changes = await this.changes(id);
    let shownTurn = 0;
    const flushChanges = (upTo: number) => {
      for (const c of changes) {
        if (c.turn > shownTurn && c.turn <= upTo) {
          const { dashboardId: _id, ...change } = c;
          items.push({ kind: 'change', ...change });
        }
      }
      shownTurn = Math.max(shownTurn, upTo);
    };
    for (const r of rows) {
      if (r.turn - 1 > shownTurn) flushChanges(r.turn - 1);
      if (r.role === 'system') continue;
      const content = JSON.parse(r.content) as string | BetaContentBlockParam[];
      const blocks: BetaContentBlockParam[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      for (const b of blocks) {
        if (r.role === 'user') {
          if (b.type === 'text' && b.text.trim()) items.push({ kind: 'user', turn: r.turn, text: b.text });
          if (b.type === 'tool_result') {
            const tool = tools.get(b.tool_use_id);
            if (tool) {
              tool.ok = !b.is_error;
              const text = typeof b.content === 'string' ? b.content : '';
              const evidence = /^Evidence (E\d+)/.exec(text)?.[1];
              if (evidence) tool.evidence = evidence;
            }
          }
          continue;
        }
        if (b.type === 'text' && b.text.trim()) items.push({ kind: 'text', turn: r.turn, text: b.text });
        else if (b.type === 'thinking' && b.thinking.trim()) items.push({ kind: 'progress', turn: r.turn, text: b.thinking });
        else if (b.type === 'tool_use' && b.name === SUBMIT_ANALYSIS) items.push({ kind: 'analysis', turn: r.turn, answer: b.input as AnalysisAnswer });
        else if (b.type === 'tool_use') {
          const tool: Extract<ChatItem, { kind: 'tool' }> = { kind: 'tool', turn: r.turn, id: b.id, name: b.name, ok: null };
          tools.set(b.id, tool);
          items.push(tool);
        }
      }
    }
    flushChanges(Number.MAX_SAFE_INTEGER);
    return items;
  }
}
