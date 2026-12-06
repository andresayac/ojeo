import { streamSSE } from 'hono/streaming';
import { runTurn, type ChatEvent, type ModelCall, type ToolBox } from '../ai/agent.js';
import { Conversations, MAX_CROSSED } from '../ai/conversations.js';
import { contextMessage, selectionData, type ChatContext, type ChatSelection } from '../ai/prompt.js';
import { listGuides } from '../guides.js';
import { nodeInfo } from '../dashboards/nodes.js';
import { pinVisual, PinSchema } from '../ai/pin.js';
import { aiCredentials, teamUsage, type AiCredentials } from '../ai/settings.js';
import { modelFor } from '../ai/models.js';
import type { Principal } from '../auth.js';
import { Dashboards } from '../dashboards/service.js';
import { TeamShares } from '../dashboards/team-shares.js';
import { audit } from '../audit.js';
import { UserError } from '../errors.js';
import type { McpServices } from '../mcp.js';
import type { Session } from '../sessions.js';
import { body, fail, str, type ApiApp, type Ctx } from './common.js';
import { STARTER_NAMES, STARTS, WIZARD_PHASES, wizardLines, type Starter, type WizardContext } from '../ai/create.js';
import { MAX_FILES_PER_MESSAGE, readUpload } from '../files.js';
import { cleanLook, DATE_PRESETS, isIsoDate, todayIn } from '../shared/template.js';
import { teamRegion, Workspace } from '../workspace.js';
import { claimTurn, isTurnRunning, type RunningTurn } from '../turns.js';
import { decideAction } from '../apps/actions.js';

/**
 * The assistant next to the dashboard. A turn streams to the browser as
 * server-sent events; the conversation is stored as it goes.
 */

export interface ChatApiOptions {
  /** Builds the model client from the organization's key. Tests pass a fake. */
  model?: ((apiKey: string) => ModelCall) | undefined;
  toolBox?: ((services: McpServices, who: Principal) => Promise<ToolBox>) | undefined;
  /** How often a running turn writes a comment line to keep its stream open; tests use a short one. */
  keepAliveMs?: number | undefined;
}

/**
 * Proxies close a response that stays silent for about a minute, which would
 * stop the turn halfway (and still bill it). While a tool runs or the model
 * writes a long tool input, nothing else is sent, so a comment line goes out
 * this often.
 */
export const KEEP_ALIVE_MS = 15_000;

/** Longest message a person can send. */
export const MAX_MESSAGE_CHARS = 20_000;
const LANGUAGE = /^[a-z]{2}$/;

/** A row of values from the browser: plain values only, short, few. */
function rowFrom(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  // Keys come from the browser: without a prototype, "__proto__" is a key like any other.
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
    if (k.length > 80) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 200);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/** Files one conversation may hold. */
const MAX_FILES_PER_CONVERSATION = 12;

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
  const out: Record<string, string | string[]> = Object.create(null);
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
    const region = await teamRegion(services, who.teamId);
    context.region = { today: todayIn(region.timeZone), timeZone: region.timeZone, currency: region.currency, locale: region.locale };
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
        // Only the page's own filters. Values come from the address, which anyone can write: date filters keep
        // presets and dates the server checks; the free text chosen in list filters goes as data.
        const raw = filtersFrom(r['filters']) ?? {};
        const filters: Record<string, string> = {};
        const choices: Record<string, string[]> = {};
        for (const f of d.doc.filters ?? []) {
          const value = Object.hasOwn(raw, f.name) ? raw[f.name] : undefined;
          if (f.type === 'list' || f.type === 'search') {
            // What is searched is free text too: it goes as data, cut short.
            const values = (Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).slice(0, f.type === 'search' ? 1 : undefined);
            if (values.length) choices[f.name] = f.type === 'search' ? values.map((v) => v.slice(0, 200)) : values;
            continue;
          }
          const preset = Array.isArray(value) ? value[0] : value;
          if (typeof preset === 'string' && (DATE_PRESETS as readonly string[]).includes(preset)) filters[f.name] = preset;
          for (const end of ['from', 'to']) {
            const key = `${f.name}.${end}`;
            const date = Object.hasOwn(raw, key) ? raw[key] : undefined;
            if (typeof date === 'string' && isIsoDate(date)) filters[key] = date;
          }
        }
        if (Object.keys(filters).length) context.filters = filters;
        if (Object.keys(choices).length) context.choices = choices;
        const latestDraft = d.version.kind === 'draft' || d.version.number === versions[0]?.draft_version;
        const selection = selectionFrom(r['selection'], d.doc.html, latestDraft);
        if (selection) context.selection = selection;
      } catch {
        // A dashboard the person cannot see is left out of the context.
      }
    }
    return context;
  };

  /** The creation wizard's choices for a turn, checked against what this team has and this person can see. */
  const resolveWizard = async (who: Principal, raw: unknown): Promise<WizardContext | undefined> => {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const w = r && r['wizard'] && typeof r['wizard'] === 'object' ? (r['wizard'] as Record<string, unknown>) : null;
    if (!w || !(WIZARD_PHASES as readonly unknown[]).includes(w['phase'])) return undefined;
    const wizard: WizardContext = { phase: w['phase'] as WizardContext['phase'], canSaveDatasets: who.role !== 'viewer' };
    if ((STARTS as readonly unknown[]).includes(w['start'])) wizard.start = w['start'] as WizardContext['start'];
    const info = await new Workspace(services, who).info();
    if (typeof w['connection'] === 'string' && info.connections.some((x) => x.name === w['connection'])) wizard.connection = w['connection'];
    else if (info.connections.length === 1) wizard.connection = info.connections[0]!.name;
    const t = w['template'] && typeof w['template'] === 'object' ? (w['template'] as Record<string, unknown>) : null;
    if (t && typeof t['starter'] === 'string' && (STARTER_NAMES as string[]).includes(t['starter'])) wizard.template = { starter: t['starter'] as Starter };
    else if (t && typeof t['dashboard'] === 'string') {
      // Only a dashboard this person can see.
      const d = await new Dashboards(services, who).get(t['dashboard']).catch(() => null);
      // A template of the team says what it is good for.
      if (d) wizard.template = { dashboard: d.name, title: d.doc.title, ...(d.template?.note ? { note: d.template.note } : {}) };
    } else if (t && typeof t['shared'] === 'string') {
      // Only a template another team shares with this one now.
      const shared = await new TeamShares(services, who).template(t['shared']).catch(() => null);
      if (shared) wizard.template = { shared: shared.id, title: shared.title, team: shared.team };
    }
    const look = cleanLook(w['look']);
    if (Object.keys(look).length) wizard.look = look;
    return wizard;
  };

  /** What the creation wizard offers this person: the team's connections and the layouts to start from. */
  app.get('/api/create/options', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const info = await new Workspace(services, ctx.who).info();
      return c.json({
        connections: info.connections.map((x) => ({ name: x.name, kind: x.kind, databases: x.databases })),
        datasets: info.datasets.length,
        certified: info.datasets.filter((d) => d.certified).length,
        can_save_datasets: info.can_save_datasets,
        starters: STARTER_NAMES,
        // Templates other teams of the organization share with this one.
        shared_templates: (await new TeamShares(services, ctx.who).received()).filter((s) => s.mode === 'template').map(({ id, title, team }) => ({ id, title, team })),
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A file for the assistant to read with the next message, such as a report to rebuild. The body is the file itself. */
  app.post('/api/chat/:id/files', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.get(c.req.param('id'));
      if ((await conversations.files(conv.id)).size >= MAX_FILES_PER_CONVERSATION) {
        throw new UserError('This conversation has too many files. Start a new one.', 'invalid', 'file.too_many');
      }
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const file = readUpload(c.req.query('name') ?? 'file', bytes);
      return c.json(await conversations.addFile(conv.id, file));
    } catch (err) {
      return fail(c, err);
    }
  });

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

  /** The investigations shared in the team: reference questions first. */
  app.get('/api/chat/shared', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      return c.json({ investigations: await new Conversations(db, ctx.who).shared() });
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
      const mode = b['mode'] === 'analysis' ? 'analysis' : b['mode'] === 'create' ? 'create' : 'build';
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
      // Their own, or an investigation another member shared with the team (read only).
      const conv = await conversations.readable(c.req.param('id'));
      // The dashboard it was about, while the person can still see it.
      const slug = conv.dashboard_id ? await new Dashboards(services, ctx.who).nameIfVisible(conv.dashboard_id) : null;
      const ratings = conv.mode === 'analysis' ? await conversations.ratings(conv.id) : new Map();
      const items = (await conversations.transcript(conv.id)).map((i) =>
        i.kind === 'analysis' ? { ...i, rating: ratings.get(i.turn) ?? { up: 0, down: 0, mine: null, notes: [] } } : i,
      );
      return c.json({
        id: conv.id,
        title: conv.title,
        mode: conv.mode,
        dashboard: slug,
        running: await isTurnRunning(db, conv.id),
        items,
        mine: conv.mine,
        owner: conv.owner_name,
        shared: conv.shared_at !== null,
        reference: conv.reference_at !== null,
        // A lead may offer a shared investigation as a reference question.
        can_reference: ctx.who.role === 'lead' && conv.shared_at !== null,
        // The earlier investigations it builds on.
        crossed: conv.crossed,
        // It read a sensitive tool of the team's applications: it is not shared.
        sensitive: Boolean(conv.sensitive_at),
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

  /** A picture of a conversation (attached, or taken by the assistant to look at a dashboard), for the person who owns it. */
  app.get('/api/chat/:id/files/:file', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      const conv = await conversations.readable(c.req.param('id'));
      const image = await conversations.image(conv.id, c.req.param('file'));
      // Only pictures the platform made or checked on upload; never drawn as a page.
      const type = /^image\/(png|jpeg|gif|webp)$/.test(image.media_type) ? image.media_type : 'application/octet-stream';
      return new Response(new Uint8Array(image.bytes), {
        headers: { 'content-type': type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" },
      });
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
      const conv = await conversations.readable(c.req.param('id'));
      return c.json(await conversations.evidence(conv.id, c.req.param('evidence')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Shares an investigation of the person's with the team, read only, or stops sharing it. Recorded in the activity log. */
  /** Builds an analysis on earlier investigations: their evidence comes here, and the assistant hears what they found. */
  app.post('/api/chat/:id/cross', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const raw = (await body(c))['investigations'];
      const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').slice(0, MAX_CROSSED + 1) : [];
      if (!ids.length) return c.json({ error: 'Send the investigations to build on.', code: 'chat.cross_none' }, 400);
      return c.json({ crossed: await new Conversations(db, ctx.who).cross(c.req.param('id'), ids) });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/api/chat/:id/share', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const on = (await body(c))['shared'] === true;
      const conv = await new Conversations(db, ctx.who).share(c.req.param('id'), on);
      await audit(db, { organizationId: ctx.who.organizationId, teamId: ctx.who.teamId, actorId: ctx.who.userId, action: on ? 'analysis.share' : 'analysis.unshare', target: conv.title });
      return c.json({ shared: on });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** A team lead offers a shared investigation as a reference question, or takes it off. */
  app.post('/api/chat/:id/reference', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const on = (await body(c))['reference'] === true;
      const conv = await new Conversations(db, ctx.who).setReference(c.req.param('id'), on);
      await audit(db, { organizationId: ctx.who.organizationId, teamId: ctx.who.teamId, actorId: ctx.who.userId, action: on ? 'analysis.reference' : 'analysis.unreference', target: conv.title });
      return c.json({ reference: on });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Whoever reads an answer says whether it was useful, and why if they want. */
  app.post('/api/chat/:id/rating', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const b = await body(c);
      const turn = Number(b['turn']);
      const rating = b['rating'] === 1 || b['rating'] === -1 ? b['rating'] : b['rating'] === null ? null : undefined;
      const note = typeof b['note'] === 'string' && b['note'].trim() ? b['note'].trim().slice(0, 1_000) : null;
      if (!Number.isInteger(turn) || rating === undefined) throw new UserError('Send the turn and a rating of 1, -1 or null.', 'invalid', 'chat.bad_rating');
      return c.json(await new Conversations(db, ctx.who).rate(c.req.param('id'), turn, rating, note));
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/chat/:id', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conversations = new Conversations(db, ctx.who);
      // Running turns are kept by the conversation's own id, whatever case the address used.
      const conv = await conversations.get(c.req.param('id'));
      if (await isTurnRunning(db, conv.id)) throw new UserError('Wait until the assistant finishes, or stop it first.', 'invalid', 'chat.busy');
      await conversations.remove(conv.id);
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * The person confirms or rejects an action in another application the
   * assistant proposed in their conversation: confirming runs it, once, with
   * the arguments shown.
   */
  app.post('/api/chat/:id/actions/:action', async (c) => {
    const ctx = withTeam(c);
    if (ctx instanceof Response) return ctx;
    try {
      const conv = await new Conversations(db, ctx.who).get(c.req.param('id'));
      const decision = (await body(c))['decision'];
      if (decision !== 'confirm' && decision !== 'reject') throw new UserError('decision must be "confirm" or "reject".', 'invalid', 'app.bad_decision');
      const action = await decideAction(services, ctx.who, { conversationId: conv.id, actionId: c.req.param('action'), confirm: decision === 'confirm' });
      return c.json({ action });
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
      if (await isTurnRunning(db, conv.id)) throw new UserError('Wait until the assistant finishes, or stop it first.', 'invalid', 'chat.busy');
      const b = await body(c);
      const turn = Number(b['turn']);
      const name = str(b, 'dashboard') ?? '';
      const change = (await conversations.changes(conv.id)).find((x) => x.turn === turn && x.dashboard === name);
      if (!change) throw new UserError('There is no change to undo there.', 'not_found', 'chat.no_change');
      if (!change.undoable) throw new UserError('This change can no longer be undone: the dashboard was saved again after it.', 'invalid', 'chat.not_undoable');
      // Only on top of the assistant's last version: a draft saved since is not overwritten.
      const saved = await new Dashboards(services, ctx.who).revert(name, change.from, change.to);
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
    /** Whose model answers, and at what price, for the turn. */
    let creds: AiCredentials | null = null;
    let context: string | undefined;
    /** What the person selected, sent with their message as data. */
    let selection: string | undefined;
    let wizard: WizardContext | undefined;
    let files: string[] = [];
    /** The turn's row among the running ones, shared by every server process. */
    let claimed: RunningTurn | null = null;
    const release = async () => {
      const turn = claimed;
      claimed = null;
      await turn?.release();
    };
    const b = await body(c);
    const text = (str(b, 'text') ?? '').trim();
    try {
      conv = await conversations.get(c.req.param('id'));
      if (!text) throw new UserError('Write a message.', 'invalid', 'chat.empty');
      if (text.length > MAX_MESSAGE_CHARS) {
        throw new UserError(`The message is too long (at most ${MAX_MESSAGE_CHARS} characters).`, 'invalid', 'chat.too_long', { max: MAX_MESSAGE_CHARS });
      }
      // Claimed before any other wait, so the same conversation cannot run twice.
      const turn = await claimTurn(db, { conversationId: conv.id, userId: ctx.who.userId, teamId: ctx.who.teamId });
      if (turn === 'busy') throw new UserError('The assistant is still answering in this conversation.', 'invalid', 'chat.busy');
      if (turn === 'too_many') {
        throw new UserError('The assistant is already answering several questions at once. Wait for one to finish.', 'invalid', 'chat.too_many');
      }
      claimed = turn;
      creds = await aiCredentials(db, services.pool.box, ctx.who.organizationId);
      if (!creds) throw new UserError('The assistant is not set up for this organization.', 'invalid', 'ai.not_configured');
      // Claude through Anthropic's API, or a model behind an OpenAI-compatible API; tests pass their own.
      model = modelFor(creds, options.model);
      // The wizard's choices only count in a conversation that started in it.
      wizard = conv.mode === 'create' ? await resolveWizard(ctx.who, b['context']) : undefined;
      const resolved = await resolveContext(ctx.who, b['context']);
      const message = [contextMessage(resolved), ...(wizard ? wizardLines(wizard) : [])].join('\n');
      context = message !== conv.last_context ? message : undefined;
      selection = resolved.selection || resolved.choices ? selectionData(resolved.selection, resolved.choices) : undefined;
      if (Array.isArray(b['files']) && b['files'].length) {
        const known = await conversations.files(conv.id);
        const ids = [...new Set(b['files'].filter((x): x is string => typeof x === 'string'))];
        if (ids.length > MAX_FILES_PER_MESSAGE || ids.some((id) => !known.has(id))) {
          throw new UserError(`Attach up to ${MAX_FILES_PER_MESSAGE} files uploaded to this conversation.`, 'invalid', 'file.unknown', { max: MAX_FILES_PER_MESSAGE });
        }
        files = ids;
      }
    } catch (err) {
      await release();
      return fail(c, err);
    }

    const controller = new AbortController();
    c.header('X-Accel-Buffering', 'no');
    // Errors are handled inside: given an error handler, hono would also send the raw error message to the browser.
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => controller.abort());
      // One write at a time, in order: events and keep-alive comments never interleave.
      let queue = Promise.resolve();
      const send = (write: () => Promise<void>) => {
        queue = queue.then(write).catch(() => undefined);
      };
      const emit = (e: ChatEvent) => send(() => stream.writeSSE({ event: e.type, data: JSON.stringify(e) }));
      const keepAlive = setInterval(
        () =>
          send(async () => {
            await stream.write(': ping\n\n');
          }),
        options.keepAliveMs ?? KEEP_ALIVE_MS,
      );
      try {
        await runTurn(
          {
            services,
            who: ctx.who,
            conversations,
            model,
            ...(creds?.provider ? { provider: creds.provider } : {}),
            ...(creds?.price ? { price: creds.price } : {}),
            ...(options.toolBox ? { toolBox: options.toolBox } : {}),
          },
          { conversation: conv, text, context, selection, phase: wizard?.phase, files },
          emit,
          controller.signal,
        );
      } catch (err) {
        console.error('[chat]', err);
        emit({ type: 'error', code: 'ai.failed', message: 'The assistant stopped because of an unexpected error.' });
      } finally {
        clearInterval(keepAlive);
        await release();
        await queue;
      }
    });
  });
}
