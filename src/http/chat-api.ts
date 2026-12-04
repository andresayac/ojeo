import { streamSSE } from 'hono/streaming';
import { anthropicModel, runTurn, type ChatEvent, type ModelCall, type ToolBox } from '../ai/agent.js';
import { Conversations } from '../ai/conversations.js';
import { contextMessage, type ChatContext, type ChatSelection } from '../ai/prompt.js';
import { listGuides } from '../guides.js';
import { nodeInfo } from '../dashboards/nodes.js';
import { pinVisual, PinSchema } from '../ai/pin.js';
import { aiCredentials, teamUsage } from '../ai/settings.js';
import type { Principal } from '../auth.js';
import { Dashboards } from '../dashboards/service.js';
import { UserError } from '../errors.js';
import type { McpServices } from '../mcp.js';
import type { Session } from '../sessions.js';
import { body, fail, str, type ApiApp, type Ctx } from './common.js';

/**
 * The assistant next to the dashboard. A turn streams to the browser as
 * server-sent events; the conversation is stored as it goes.
 */

export interface ChatApiOptions {
  /** Builds the model client from the organization's key. Tests pass a fake. */
  model?: ((apiKey: string) => ModelCall) | undefined;
  toolBox?: ((services: McpServices, who: Principal) => Promise<ToolBox>) | undefined;
}

/** Longest message a person can send. */
export const MAX_MESSAGE_CHARS = 20_000;
const LANGUAGE = /^[a-z]{2}$/;

/** Conversations with a turn running in this process. One turn at a time per conversation. */
const running = new Set<string>();
/** Turns running now, per person and per team: each one may spend before the monthly limit is checked again. */
const runningBy = new Map<string, number>();
export const MAX_TURNS_PER_PERSON = 2;
export const MAX_TURNS_PER_TEAM = 6;
const bump = (key: string, by: number) => {
  const n = (runningBy.get(key) ?? 0) + by;
  if (n > 0) runningBy.set(key, n);
  else runningBy.delete(key);
};

/** A row of values from the browser: plain values only, short, few. */
function rowFrom(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
    if (k.length > 80) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 200);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

const shortText = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

/**
 * What the person selected, found in the page on screen. The element and its
 * html come from the stored page, never from the browser; the browser only
 * says which element (by number) and what it showed.
 */
function selectionFrom(raw: unknown, html: string, latestDraft: boolean): ChatSelection | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const info = typeof r['node'] === 'number' ? nodeInfo(html, r['node']) : null;
  if (!info) return undefined;
  const rows = Array.isArray(r['rows']) ? r['rows'] : [];
  const p = r['point'] && typeof r['point'] === 'object' ? (r['point'] as Record<string, unknown>) : null;
  return {
    block: info.block,
    tag: info.tag,
    source: info.source,
    loops: info.loops.map((loop, i) => ({ ...loop, row: rowFrom(rows[i]) })),
    attributes: info.attributes,
    text: shortText(r['text'], 300),
    point: p ? { label: shortText(p['label'], 200), column: shortText(p['column'], 80), row: rowFrom(p['row']) } : undefined,
    fromOlderVersion: !latestDraft,
  };
}

function filtersFrom(value: unknown): Record<string, string | string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
    if (k.length > 80) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 200);
    else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string').slice(0, 50).map((x) => x.slice(0, 200));
  }
  return out;
}

export function chatRoutes(app: ApiApp, services: McpServices, options: ChatApiOptions = {}) {
  const db = services.db;

  const withTeam = (c: Ctx): { session: Session; who: Principal } | Response => {
    const s = c.get('session');
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    if (!s.principal) return c.json({ error: 'You are not a member of any team yet.' }, 403);
    return { session: s, who: s.principal };
  };

  /** Checks the context the web app sends against what this person can see. */
  const resolveContext = async (who: Principal, raw: unknown): Promise<ChatContext> => {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const context: ChatContext = {};
    const language = typeof r['language'] === 'string' ? r['language'] : '';
    if (LANGUAGE.test(language)) context.language = language;
    const guides = await listGuides(db, who.teamId);
    if (guides.length) context.guides = guides;
    const name = typeof r['dashboard'] === 'string' ? r['dashboard'] : '';
    if (name) {
      const v = r['version'];
      const kind = v === 'draft' || v === 'published' ? v : typeof v === 'number' && Number.isInteger(v) ? v : undefined;
      try {
        const d = await new Dashboards(services, who).get(name, kind);
        const versions = await db.query<{ draft_version: number; published_version: number | null }>(
          'SELECT draft_version, published_version FROM dashboards WHERE team_id = $1 AND slug = $2',
          [who.teamId, d.name],
        );
        context.dashboard = {
          name: d.name,
          title: d.doc.title,
          version: d.version.kind,
          number: d.version.number,
          draft: versions[0]?.draft_version ?? d.version.number,
          published: versions[0]?.published_version ?? null,
        };
        if (typeof r['tab'] === 'string' && (d.doc.tabs ?? []).some((t) => t.id === r['tab'])) context.tab = r['tab'] as string;
        const filters = filtersFrom(r['filters']);
        if (filters) context.filters = filters;
        const latestDraft = d.version.kind === 'draft' || d.version.number === versions[0]?.draft_version;
        const selection = selectionFrom(r['selection'], d.doc.html, latestDraft);
        if (selection) context.selection = selection;
      } catch {
        // A dashboard the person cannot see is left out of the context.
      }
    }
    return context;
  };

  app.get('/api/ai/status', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    const usage = await teamUsage(db, { teamId: ctx.who.teamId, timeZone: services.timeZone });
    return c.json(usage);
  });

  app.get('/api/chat', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const name = c.req.query('dashboard');
      let dashboardId: string | null | undefined;
      if (name) {
        const rows = await db.query<{ id: string }>('SELECT id FROM dashboards WHERE team_id = $1 AND slug = $2', [ctx.who.teamId, name]);
        dashboardId = rows[0]?.id ?? null;
        if (!dashboardId) return c.json({ conversations: [] });
      }
      return c.json({ conversations: await new Conversations(db, ctx.who).list({ dashboardId }) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/chat', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const creds = await aiCredentials(db, services.pool.box, ctx.who.organizationId);
      if (!creds) throw new UserError('The assistant is not set up for this organization.', 'invalid', 'ai.not_configured');
      const b = await body(c);
      const name = str(b, 'dashboard');
      const mode = b['mode'] === 'analysis' ? 'analysis' : 'build';
      let dashboardId: string | null = null;
      if (name) {
        // Only a dashboard the person can see; the id is never taken from the browser.
        const d = await new Dashboards(services, ctx.who).get(name);
        const rows = await db.query<{ id: string }>('SELECT id FROM dashboards WHERE team_id = $1 AND slug = $2', [ctx.who.teamId, d.name]);
        dashboardId = rows[0]?.id ?? null;
      }
      const conv = await new Conversations(db, ctx.who).create({ model: creds.model, dashboardId, mode });
      return c.json({ id: conv.id });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get('/api/chat/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.get(c.req.param('id'));
      // The dashboard it was about, while the person can still see it.
      const slug = conv.dashboard_id
        ? ((
            await db.query<{ slug: string }>(
              `SELECT slug FROM dashboards WHERE id = $1 AND team_id = $2
                 AND (owner_id = $3 OR (visibility = 'team' AND (published_version IS NOT NULL OR $4 <> 'viewer')))`,
              [conv.dashboard_id, ctx.who.teamId, ctx.who.userId, ctx.who.role],
            )
          )[0]?.slug ?? null)
        : null;
      return c.json({
        id: conv.id,
        title: conv.title,
        mode: conv.mode,
        dashboard: slug,
        running: running.has(conv.id),
        items: await conversations.transcript(conv.id),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Pins a table or chart of an analysis answer to a dashboard: a new dataset and a block in the draft. */
  app.post('/api/chat/:id/pin', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    const parsed = PinSchema.safeParse(await body(c));
    if (!parsed.success) return c.json({ error: 'Send the dashboard and the table or chart to pin.' }, 400);
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.get(c.req.param('id'));
      return c.json(await pinVisual(services, ctx.who, conversations, conv.id, parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A query result an analysis cites: what was asked and the rows it returned. */
  app.get('/api/chat/:id/evidence/:evidence', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.get(c.req.param('id'));
      return c.json(await conversations.evidence(conv.id, c.req.param('evidence')));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/chat/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const id = c.req.param('id');
      if (running.has(id)) throw new UserError('Wait until the assistant finishes, or stop it first.', 'invalid', 'chat.busy');
      await new Conversations(db, ctx.who).remove(id);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Puts the dashboard back as it was before the assistant's changes in one turn, as a new draft. */
  app.post('/api/chat/:id/undo', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.get(c.req.param('id'));
      if (running.has(conv.id)) throw new UserError('Wait until the assistant finishes, or stop it first.', 'invalid', 'chat.busy');
      const b = await body(c);
      const turn = Number(b['turn']);
      const name = str(b, 'dashboard') ?? '';
      const change = (await conversations.changes(conv.id)).find((x) => x.turn === turn && x.dashboard === name);
      if (!change) throw new UserError('There is no change to undo there.', 'not_found', 'chat.no_change');
      if (!change.undoable) throw new UserError('This change can no longer be undone: the dashboard was saved again after it.', 'invalid', 'chat.not_undoable');
      const saved = await new Dashboards(services, ctx.who).revert(name, change.from);
      await conversations.markUndone(conv.id, turn, change.dashboardId);
      // The assistant learns about it with the person's next message.
      await conversations.addNote(
        conv.id,
        `- The person undid the changes you made to the dashboard "${name}" in turn ${turn}: its draft is back to the content of version ${change.from}, saved as version ${saved.version}. Read the draft again before changing it.`,
      );
      return c.json({ dashboard: name, version: saved.version });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Sends a message and streams the assistant's turn. */
  app.post('/api/chat/:id/messages', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    const conversations = new Conversations(db, ctx.who);
    let conv;
    let model: ModelCall;
    let context: string | undefined;
    let claimed: string | null = null;
    const release = () => {
      if (!claimed) return;
      running.delete(claimed);
      bump(`u:${ctx.who.userId}`, -1);
      bump(`t:${ctx.who.teamId}`, -1);
      claimed = null;
    };
    const b = await body(c);
    const text = (str(b, 'text') ?? '').trim();
    try {
      conv = await conversations.get(c.req.param('id'));
      if (!text) throw new UserError('Write a message.', 'invalid', 'chat.empty');
      if (text.length > MAX_MESSAGE_CHARS) {
        throw new UserError(`The message is too long (at most ${MAX_MESSAGE_CHARS} characters).`, 'invalid', 'chat.too_long', { max: MAX_MESSAGE_CHARS });
      }
      if (running.has(conv.id)) throw new UserError('The assistant is still answering in this conversation.', 'invalid', 'chat.busy');
      if ((runningBy.get(`u:${ctx.who.userId}`) ?? 0) >= MAX_TURNS_PER_PERSON || (runningBy.get(`t:${ctx.who.teamId}`) ?? 0) >= MAX_TURNS_PER_TEAM) {
        throw new UserError('The assistant is already answering several questions at once. Wait for one to finish.', 'invalid', 'chat.too_many');
      }
      // Claimed before any wait, so the same conversation cannot run twice.
      running.add(conv.id);
      claimed = conv.id;
      bump(`u:${ctx.who.userId}`, 1);
      bump(`t:${ctx.who.teamId}`, 1);
      const creds = await aiCredentials(db, services.pool.box, ctx.who.organizationId);
      if (!creds) throw new UserError('The assistant is not set up for this organization.', 'invalid', 'ai.not_configured');
      model = (options.model ?? anthropicModel)(creds.apiKey);
      const message = contextMessage(await resolveContext(ctx.who, b['context']));
      context = message !== conv.last_context ? message : undefined;
    } catch (err) {
      release();
      return fail(c, err);
    }

    const controller = new AbortController();
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(
      c,
      async (stream) => {
        stream.onAbort(() => controller.abort());
        let queue = Promise.resolve();
        const emit = (e: ChatEvent) => {
          queue = queue.then(() => stream.writeSSE({ event: e.type, data: JSON.stringify(e) })).catch(() => undefined);
        };
        try {
          await runTurn(
            { services, who: ctx.who, conversations, model, ...(options.toolBox ? { toolBox: options.toolBox } : {}) },
            { conversation: conv, text, context },
            emit,
            controller.signal,
          );
        } finally {
          release();
          await queue;
        }
      },
      async (err, stream) => {
        release();
        console.error('[chat]', err);
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ type: 'error', code: 'ai.failed', message: 'The assistant stopped because of an unexpected error.' }) });
      },
    );
  });
}
