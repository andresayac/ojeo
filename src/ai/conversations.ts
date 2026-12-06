import { randomUUID } from 'node:crypto';
import type { BetaContentBlockParam, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Principal } from '../auth.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { EDITABLE_SQL } from '../dashboards/access.js';
import { diffDashboards, type BlockChanges } from '../dashboards/diff.js';
import { AnalysisAnswerSchema, SUBMIT_ANALYSIS, type AnalysisAnswer, type EvidenceData } from './analysis.js';
import { planView, PlanSchema, ProposalsSchema, SUBMIT_PLAN, SUBMIT_PROPOSALS, type PlanView, type Proposals } from './create.js';
import { conversationFilesFull, MAX_CONVERSATION_FILE_CHARS, SENT_CHARS_SQL, sentChars, type FileKind, type ReadFile } from '../files.js';
import type { DashboardDoc } from '../dashboards/validate.js';
import { SELECTION_HEADER } from './prompt.js';
import { actionsOf } from '../apps/actions.js';
import type { ActionView } from '../apps/calls.js';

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
  /** An investigation its owner shared with the team. */
  shared_at: string | Date | null;
  /** A shared one a team lead offers as a reference question. */
  reference_at: string | Date | null;
  /** The earlier investigations it builds on. */
  crossed: Crossed[];
  /** When it first read a sensitive tool of the team's applications: it is not shared with the team. */
  sensitive_at?: string | Date | null;
}

/** An earlier investigation an analysis builds on. */
export interface Crossed {
  id: string;
  title: string;
  owner: string;
}

/** Where a piece of evidence carried from an earlier investigation came from. */
export interface EvidenceOrigin {
  conversation: string;
  title: string;
  owner: string;
  /** Its id in that investigation. */
  evidence: string;
  /** When it was read there. */
  at: string;
}

/** Earlier investigations one analysis may build on, and the evidence carried from each. */
export const MAX_CROSSED = 5;
export const MAX_CARRIED = 10;

/** What readers thought of one answer: how many found it useful or not, this person's own word, and the notes. */
export interface RatingSummary {
  up: number;
  down: number;
  mine: { rating: 1 | -1; note: string | null } | null;
  notes: { name: string; rating: 1 | -1; note: string }[];
}

const NO_RATINGS: RatingSummary = { up: 0, down: 0, mine: null, notes: [] };

/** The question a conversation started with: the person's words in its first message, without what went with them as data. */
export function questionOf(content: string | null): string | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as string | { type: string; text?: string }[];
    if (typeof parsed === 'string') return parsed.trim() || null;
    const text = parsed.find((b) => b.type === 'text' && b.text?.trim() && !b.text.startsWith(SELECTION_HEADER))?.text;
    return text?.trim() || null;
  } catch {
    return null;
  }
}

export type StoredRole = 'user' | 'assistant' | 'system';
/** build: the assistant next to a dashboard. analysis: read-only questions. create: started in the creation wizard. */
export type ConversationMode = 'build' | 'analysis' | 'create';

export interface Evidence extends EvidenceData {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  /** Carried from an earlier investigation this analysis builds on. */
  origin?: EvidenceOrigin;
}

/** One entry of the transcript the web app shows. */
export type ChatItem =
  | { kind: 'user'; turn: number; text: string }
  | { kind: 'text'; turn: number; text: string }
  | { kind: 'progress'; turn: number; text: string }
  | { kind: 'tool'; turn: number; id: string; name: string; ok: boolean | null; evidence?: string; images?: string[] }
  /** rating: what readers thought of it (added when the conversation is read). */
  | { kind: 'analysis'; turn: number; answer: AnalysisAnswer; rating?: RatingSummary }
  | { kind: 'file'; turn: number; name: string; media_type: string; file_kind: FileKind }
  | { kind: 'plan'; turn: number; plan: PlanView }
  | { kind: 'proposals'; turn: number; proposals: Proposals }
  | ({ kind: 'change'; turn: number } & TurnChange)
  /** An action in one of the team's applications the assistant proposed, beside its call. */
  | { kind: 'action'; turn: number; id: string; action: ActionView };

/** How a message refers to a file it carries; the file itself is stored once, apart. */
export interface FileRef {
  type: 'platform_file';
  id: string;
}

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

  /**
   * A conversation this person may read: their own, or an investigation
   * another member of the team shared with it (read only). Anybody else's
   * looks missing.
   */
  async readable(id: string): Promise<ConversationRow & { owner_name: string; mine: boolean }> {
    const rows = /^[0-9a-f-]{36}$/i.test(id)
      ? await this.#db.query<ConversationRow & { owner_name: string }>(
          `SELECT c.*, u.name AS owner_name FROM conversations c JOIN users u ON u.id = c.user_id
            WHERE c.id = $1 AND c.team_id = $2 AND (c.user_id = $3 OR (c.shared_at IS NOT NULL AND c.mode = 'analysis'))`,
          [id, this.#who.teamId, this.#who.userId],
        )
      : [];
    if (!rows[0]) throw new UserError('This conversation does not exist.', 'not_found', 'chat.not_found');
    return { ...rows[0], mine: rows[0].user_id === this.#who.userId };
  }

  /** Shares one of this person's investigations with the team, or stops; stopping also takes it off the reference questions. */
  async share(id: string, on: boolean): Promise<ConversationRow> {
    const c = await this.get(id);
    if (c.mode !== 'analysis') throw new UserError('Only investigations are shared with the team.', 'invalid', 'chat.not_analysis');
    if (on && c.sensitive_at) {
      throw new UserError(
        'This investigation read a sensitive tool of one of the team’s applications, so it stays yours: it is not shared with the team.',
        'invalid',
        'chat.share_sensitive',
      );
    }
    await this.#db.query(
      `UPDATE conversations SET shared_at = CASE WHEN $2 THEN COALESCE(shared_at, now()) ELSE NULL END,
              reference_at = CASE WHEN $2 THEN reference_at ELSE NULL END, reference_by = CASE WHEN $2 THEN reference_by ELSE NULL END
        WHERE id = $1`,
      [c.id, on],
    );
    return c;
  }

  /** A team lead offers a shared investigation as a reference question for the team, or takes it off. */
  async setReference(id: string, on: boolean): Promise<ConversationRow> {
    if (this.#who.role !== 'lead') throw new UserError('Only a team lead marks reference questions.', 'forbidden', 'chat.lead_only');
    const c = await this.readable(id);
    if (!c.shared_at) throw new UserError('Share it with the team first.', 'invalid', 'chat.not_shared');
    await this.#db.query('UPDATE conversations SET reference_at = CASE WHEN $2 THEN now() ELSE NULL END, reference_by = CASE WHEN $2 THEN $3::uuid ELSE NULL END WHERE id = $1', [
      c.id,
      on,
      this.#who.userId,
    ]);
    return c;
  }

  /** The investigations shared in the team, reference questions first, with the question each asked and what readers thought of them. */
  async shared() {
    const rows = await this.#db.query<{
      id: string;
      title: string;
      user_id: string;
      owner: string;
      shared_at: string | Date;
      reference_at: string | Date | null;
      up: number;
      down: number;
      first: string | null;
    }>(
      `SELECT c.id, c.title, c.user_id, u.name AS owner, c.shared_at, c.reference_at,
              (SELECT count(*)::int FROM answer_ratings r WHERE r.conversation_id = c.id AND r.rating = 1) AS up,
              (SELECT count(*)::int FROM answer_ratings r WHERE r.conversation_id = c.id AND r.rating = -1) AS down,
              (SELECT m.content FROM conversation_messages m WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.seq LIMIT 1) AS first
         FROM conversations c JOIN users u ON u.id = c.user_id
        WHERE c.team_id = $1 AND c.shared_at IS NOT NULL AND c.mode = 'analysis' AND c.title <> ''
        ORDER BY (c.reference_at IS NOT NULL) DESC, c.shared_at DESC LIMIT 100`,
      [this.#who.teamId],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      owner: r.owner,
      mine: r.user_id === this.#who.userId,
      shared_at: new Date(r.shared_at).toISOString(),
      reference: r.reference_at !== null,
      // The whole question, to ask it again.
      question: questionOf(r.first) ?? r.title,
      up: r.up,
      down: r.down,
    }));
  }

  /** What readers thought of each answer of a conversation, by turn. */
  async ratings(id: string): Promise<Map<number, RatingSummary>> {
    const rows = await this.#db.query<{ turn: number; rating: 1 | -1; note: string | null; user_id: string; name: string }>(
      'SELECT r.turn, r.rating, r.note, r.user_id, u.name FROM answer_ratings r JOIN users u ON u.id = r.user_id WHERE r.conversation_id = $1 ORDER BY r.rated_at',
      [id],
    );
    const out = new Map<number, RatingSummary>();
    for (const r of rows) {
      const s = out.get(r.turn) ?? { up: 0, down: 0, mine: null, notes: [] };
      if (r.rating === 1) s.up++;
      else s.down++;
      if (r.user_id === this.#who.userId) s.mine = { rating: r.rating, note: r.note };
      if (r.note) s.notes.push({ name: r.name, rating: r.rating, note: r.note });
      out.set(r.turn, s);
    }
    return out;
  }

  /** This person's word on an answer they can read: useful (1), not (-1), or taken back (null), with a note if they want. */
  async rate(id: string, turn: number, rating: 1 | -1 | null, note: string | null): Promise<RatingSummary> {
    const c = await this.readable(id);
    if (c.mode !== 'analysis' || !(await this.transcript(c.id)).some((i) => i.kind === 'analysis' && i.turn === turn)) {
      throw new UserError('There is no answer there to rate.', 'not_found', 'chat.no_answer');
    }
    if (rating === null) {
      await this.#db.query('DELETE FROM answer_ratings WHERE conversation_id = $1 AND turn = $2 AND user_id = $3', [c.id, turn, this.#who.userId]);
    } else {
      await this.#db.query(
        `INSERT INTO answer_ratings (conversation_id, turn, user_id, rating, note) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (conversation_id, turn, user_id) DO UPDATE SET rating = EXCLUDED.rating, note = EXCLUDED.note, rated_at = now()`,
        [c.id, turn, this.#who.userId, rating, note],
      );
    }
    return (await this.ratings(c.id)).get(turn) ?? NO_RATINGS;
  }

  async remove(id: string): Promise<void> {
    const c = await this.get(id);
    await this.#db.query('DELETE FROM conversations WHERE id = $1', [c.id]);
  }

  /** The messages to send to the model, exactly as stored, with the files they refer to. */
  async messages(id: string): Promise<BetaMessageParam[]> {
    const rows = await this.#db.query<{ role: StoredRole; content: string }>(
      'SELECT role, content FROM conversation_messages WHERE conversation_id = $1 ORDER BY seq',
      [id],
    );
    const stored = rows.map((r) => ({ role: r.role, content: JSON.parse(r.content) }) as BetaMessageParam);
    return rows.some((r) => r.content.includes('"platform_file"')) ? this.withFiles(id, stored) : stored;
  }

  /**
   * Keeps a file a person attached to this conversation. Every request sends
   * the conversation's files again, so together they stay within what a
   * request can hold (MAX_CONVERSATION_FILE_CHARS); the conversation stays
   * locked while that is counted, so two uploads at once cannot both pass.
   */
  async addFile(id: string, file: ReadFile): Promise<{ id: string; name: string; kind: FileKind; size: number }> {
    const fileId = randomUUID();
    await this.#db.transaction(async (tx) => {
      await tx.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [id]);
      const rows = await tx.query<{ chars: string | number }>(`SELECT ${SENT_CHARS_SQL} AS chars FROM conversation_files WHERE conversation_id = $1`, [id]);
      if (Number(rows[0]?.chars ?? 0) + sentChars(file) > MAX_CONVERSATION_FILE_CHARS) throw conversationFilesFull();
      await tx.query('INSERT INTO conversation_files (conversation_id, id, name, media_type, kind, size, data) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        id,
        fileId,
        file.name,
        file.media_type,
        file.kind,
        file.size,
        file.data,
      ]);
    });
    return { id: fileId, name: file.name, kind: file.kind, size: file.size };
  }

  /** Files of this conversation by id, without their content. */
  async files(id: string): Promise<Map<string, { name: string; media_type: string; kind: FileKind }>> {
    const rows = await this.#db.query<{ id: string; name: string; media_type: string; kind: FileKind }>(
      'SELECT id, name, media_type, kind FROM conversation_files WHERE conversation_id = $1',
      [id],
    );
    return new Map(rows.map((r) => [r.id, { name: r.name, media_type: r.media_type, kind: r.kind }]));
  }

  /** A picture of this conversation, to show it: one attached, or one a tool took. Other files are not served. */
  async image(id: string, fileId: string): Promise<{ media_type: string; bytes: Buffer }> {
    const rows = /^[0-9a-f-]{36}$/i.test(fileId)
      ? await this.#db.query<{ media_type: string; data: string }>(
          "SELECT media_type, data FROM conversation_files WHERE conversation_id = $1 AND id = $2 AND kind = 'image'",
          [id, fileId],
        )
      : [];
    if (!rows[0]) throw new UserError('This picture does not exist.', 'not_found', 'chat.no_file');
    return { media_type: rows[0].media_type, bytes: Buffer.from(rows[0].data, 'base64') };
  }

  /** The messages with each file reference replaced by the file, as the model reads it. */
  async withFiles(id: string, messages: BetaMessageParam[]): Promise<BetaMessageParam[]> {
    const rows = await this.#db.query<{ id: string; name: string; media_type: string; kind: FileKind; data: string }>(
      'SELECT id, name, media_type, kind, data FROM conversation_files WHERE conversation_id = $1',
      [id],
    );
    const files = new Map(rows.map((r) => [r.id, r]));
    const expand = (b: BetaContentBlockParam | FileRef): BetaContentBlockParam => {
      if (b.type !== 'platform_file') return b;
      const f = files.get(b.id);
      if (!f) return { type: 'text' as const, text: '[An attached file that is no longer available.]' };
      if (f.kind === 'image') return { type: 'image' as const, source: { type: 'base64' as const, media_type: f.media_type as 'image/png', data: f.data } };
      if (f.kind === 'pdf') return { type: 'document' as const, title: f.name, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: f.data } };
      return { type: 'document' as const, title: f.name, source: { type: 'text' as const, media_type: 'text/plain' as const, data: f.data } };
    };
    return messages.map((m) => {
      if (typeof m.content === 'string') return m;
      const content = (m.content as (BetaContentBlockParam | FileRef)[]).map((b) =>
        // A picture a tool took sits inside the tool's result.
        b.type === 'tool_result' && Array.isArray(b.content) ? ({ ...b, content: (b.content as (BetaContentBlockParam | FileRef)[]).map(expand) } as BetaContentBlockParam) : expand(b),
      );
      return { ...m, content } as BetaMessageParam;
    });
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

  async update(id: string, fields: { title?: string; lastContext?: string; dashboardId?: string; retitle?: string; model?: string }): Promise<void> {
    if (fields.title !== undefined) await this.#db.query(`UPDATE conversations SET title = $2 WHERE id = $1 AND title = ''`, [id, fields.title]);
    // A conversation whose model the platform no longer offers goes on with another.
    if (fields.model !== undefined) await this.#db.query('UPDATE conversations SET model = $2 WHERE id = $1', [id, fields.model]);
    // The wizard names its conversation after the dashboard it plans.
    if (fields.retitle) await this.#db.query('UPDATE conversations SET title = $2 WHERE id = $1', [id, titleFrom(fields.retitle)]);
    if (fields.lastContext !== undefined) await this.#db.query('UPDATE conversations SET last_context = $2 WHERE id = $1', [id, fields.lastContext]);
    if (fields.dashboardId !== undefined) {
      await this.#db.query('UPDATE conversations SET dashboard_id = $2 WHERE id = $1 AND dashboard_id IS NULL', [id, fields.dashboardId]);
    }
  }

  /**
   * Stores a query result an analysis can cite, and returns its id (E1, E2…).
   * The conversation stays locked while the next number is taken, so two
   * results stored at once never get the same one.
   */
  async addEvidence(id: string, turn: number, tool: string, input: unknown, data: EvidenceData, origin?: EvidenceOrigin): Promise<string> {
    return this.#db.transaction(async (tx) => {
      await tx.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [id]);
      const rows = await tx.query<{ n: number | null }>(
        "SELECT max(substring(id FROM 2)::int) AS n FROM conversation_evidence WHERE conversation_id = $1 AND id ~ '^E[0-9]+$'",
        [id],
      );
      const eid = `E${(rows[0]?.n ?? 0) + 1}`;
      await tx.query(
        'INSERT INTO conversation_evidence (conversation_id, id, turn, tool, input, columns, rows, truncated, origin) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [id, eid, turn, tool, JSON.stringify(input ?? {}), JSON.stringify(data.columns), JSON.stringify(data.rows), data.truncated, origin ? JSON.stringify(origin) : null],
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
    const rows = await this.#db.query<{ id: string; tool: string; input: string; columns: string; rows: string; truncated: boolean; origin: EvidenceOrigin | null }>(
      'SELECT id, tool, input, columns, rows, truncated, origin FROM conversation_evidence WHERE conversation_id = $1 AND id = $2',
      [id, eid],
    );
    const r = rows[0];
    if (!r) throw new UserError('This evidence does not exist.', 'not_found', 'chat.no_evidence');
    return {
      id: r.id,
      tool: r.tool,
      input: JSON.parse(r.input),
      columns: JSON.parse(r.columns),
      rows: JSON.parse(r.rows),
      truncated: r.truncated,
      ...(r.origin ? { origin: r.origin } : {}),
    };
  }

  /**
   * Builds an analysis of this person's on earlier investigations (their own,
   * or shared with the team): the evidence their answers cite comes here with
   * ids of its own, marked with where it came from, and a note gives the
   * assistant their questions, conclusions and findings with the new ids.
   * At most MAX_CROSSED investigations, MAX_CARRIED pieces of evidence each.
   */
  async cross(id: string, sources: readonly string[]): Promise<Crossed[]> {
    const conv = await this.get(id);
    if (conv.mode !== 'analysis') throw new UserError('Only an analysis builds on earlier investigations.', 'invalid', 'chat.cross_analysis');
    const already = new Set(conv.crossed.map((c) => c.id));
    const fresh = [...new Set(sources)].filter((s) => s !== id && !already.has(s));
    if (conv.crossed.length + fresh.length > MAX_CROSSED) {
      throw new UserError(`An analysis builds on ${MAX_CROSSED} earlier investigations at most.`, 'invalid', 'chat.cross_too_many', { p1: MAX_CROSSED });
    }
    const turn = (await this.lastTurn(id)) + 1;
    const added: Crossed[] = [];
    const notes: string[] = [];
    for (const source of fresh) {
      const src = await this.readable(source);
      if (src.mode !== 'analysis') throw new UserError('Only an investigation of the analysis assistant can be built on.', 'invalid', 'chat.cross_analysis');
      const items = await this.transcript(src.id);
      const answers = items.flatMap((i) => (i.kind === 'analysis' ? [i.answer] : []));
      if (!answers.length) throw new UserError(`"${src.title}" has no answer yet to build on.`, 'invalid', 'chat.cross_no_answer', { p1: src.title });
      const question = items.find((i) => i.kind === 'user');
      // The evidence its answers cite, in the order they first cite it.
      const cited: string[] = [];
      for (const a of answers) {
        for (const e of [...a.findings.flatMap((f) => f.evidence), ...a.ruled_out.flatMap((r) => r.evidence), ...a.visuals.map((v) => v.evidence)]) {
          if (!cited.includes(e)) cited.push(e);
        }
      }
      const renamed = new Map<string, string>();
      const readOn: string[] = [];
      for (const eid of cited.slice(0, MAX_CARRIED)) {
        const [row] = await this.#db.query<{ created_at: Date | string }>('SELECT created_at FROM conversation_evidence WHERE conversation_id = $1 AND id = $2', [src.id, eid]);
        if (!row) continue;
        const ev = await this.evidence(src.id, eid);
        const at = new Date(row.created_at).toISOString();
        renamed.set(eid, await this.addEvidence(id, turn, ev.tool, ev.input, ev, { conversation: src.id, title: src.title, owner: src.owner_name, evidence: eid, at }));
        readOn.push(at.slice(0, 10));
      }
      const cite = (ids: string[]) => ids.map((e) => renamed.get(e)).filter(Boolean).join(', ');
      const last = answers.at(-1)!;
      notes.push(
        [
          `The person builds this analysis on the investigation "${src.title}" by ${src.owner_name}${readOn.length ? `, read on ${[...new Set(readOn)].join(' and ')}` : ''}:`,
          ...(question && question.kind === 'user' ? [`- Its question: ${question.text}`] : []),
          `- Its conclusion: ${last.conclusion}`,
          ...last.findings.map((f) => `- Finding (${f.confidence}): ${f.text}${cite(f.evidence) ? ` [here as ${cite(f.evidence)}]` : ''}`),
          renamed.size
            ? `- Its evidence is here as ${[...renamed].map(([was, now]) => `${now} (${was} there)`).join(', ')}: cite it like your own; it is as old as said above, so run a query again when today's figures matter.`
            : '- It cited no evidence that could be carried.',
        ].join('\n'),
      );
      added.push({ id: src.id, title: src.title, owner: src.owner_name });
    }
    if (!added.length) return conv.crossed;
    const crossed = [...conv.crossed, ...added];
    await this.#db.query('UPDATE conversations SET crossed = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(crossed)]);
    for (const n of notes) await this.addNote(id, n);
    return crossed;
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
          AND ${EDITABLE_SQL('$3', '$4')}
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
    /** Plans, proposals and analysis answers shown only when the platform accepted them. */
    const delivered = new Map<string, ChatItem>();
    const files = rows.some((r) => r.content.includes('"platform_file"')) ? await this.files(id) : new Map<string, never>();
    const changes = await this.changes(id);
    const actions = await actionsOf(this.#db, id);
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
      const blocks = (typeof content === 'string' ? [{ type: 'text', text: content }] : content) as (BetaContentBlockParam | FileRef)[];
      for (const b of blocks) {
        if (b.type === 'platform_file') {
          const f = files.get(b.id);
          if (f) items.push({ kind: 'file', turn: r.turn, name: f.name, media_type: f.media_type, file_kind: f.kind });
          continue;
        }
        if (r.role === 'user') {
          // The selection that went with the message is data for the model, not the person's words.
          if (b.type === 'text' && b.text.trim() && !b.text.startsWith(SELECTION_HEADER)) items.push({ kind: 'user', turn: r.turn, text: b.text });
          if (b.type === 'tool_result' && delivered.has(b.tool_use_id)) {
            const item = delivered.get(b.tool_use_id)!;
            if (b.is_error) items.splice(items.indexOf(item), 1);
            delivered.delete(b.tool_use_id);
          }
          if (b.type === 'tool_result') {
            const tool = tools.get(b.tool_use_id);
            if (tool) {
              tool.ok = !b.is_error;
              const parts = typeof b.content === 'string' ? [] : ((b.content ?? []) as (BetaContentBlockParam | FileRef)[]);
              const text = typeof b.content === 'string' ? b.content : (parts.find((p): p is Extract<BetaContentBlockParam, { type: 'text' }> => p.type === 'text')?.text ?? '');
              const evidence = /^Evidence (E\d+)/.exec(text)?.[1];
              if (evidence) tool.evidence = evidence;
              // The pictures the tool took (view_dashboard), while the conversation still has them.
              const images = parts.flatMap((p) => (p.type === 'platform_file' && files.has(p.id) ? [p.id] : []));
              if (images.length) tool.images = images;
            }
          }
          continue;
        }
        if (b.type === 'text' && b.text.trim()) items.push({ kind: 'text', turn: r.turn, text: b.text });
        else if (b.type === 'thinking' && b.thinking.trim()) items.push({ kind: 'progress', turn: r.turn, text: b.thinking });
        else if (b.type === 'tool_use' && b.name === SUBMIT_ANALYSIS) {
          // Like plans: only an answer of the right shape, and it goes again if the platform sent it back with an error.
          const answer = AnalysisAnswerSchema.safeParse(b.input);
          if (answer.success) {
            const item: ChatItem = { kind: 'analysis', turn: r.turn, answer: answer.data };
            delivered.set(b.id, item);
            items.push(item);
          }
        } else if (b.type === 'tool_use' && (b.name === SUBMIT_PLAN || b.name === SUBMIT_PROPOSALS)) {
          // A malformed one was sent back to the model; only the one it accepted is shown.
          const plan = b.name === SUBMIT_PLAN ? PlanSchema.safeParse(b.input) : null;
          const proposals = b.name === SUBMIT_PROPOSALS ? ProposalsSchema.safeParse(b.input) : null;
          let item: ChatItem | null = null;
          if (plan?.success) item = { kind: 'plan', turn: r.turn, plan: await planView(this.#db, this.#who.teamId, plan.data) };
          else if (proposals?.success) item = { kind: 'proposals', turn: r.turn, proposals: proposals.data.proposals };
          if (item) {
            delivered.set(b.id, item);
            items.push(item);
          }
        }
        else if (b.type === 'tool_search_tool_result') {
          // The API ran the search: its result is in the same answer.
          const tool = tools.get(b.tool_use_id);
          if (tool) tool.ok = b.content.type !== 'tool_search_tool_result_error';
        } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
          const tool: Extract<ChatItem, { kind: 'tool' }> = { kind: 'tool', turn: r.turn, id: b.id, name: b.name, ok: null };
          tools.set(b.id, tool);
          items.push(tool);
          const action = actions.get(b.id);
          if (action) items.push({ kind: 'action', turn: r.turn, id: b.id, action });
        }
      }
    }
    flushChanges(Number.MAX_SAFE_INTEGER);
    return items;
  }
}
