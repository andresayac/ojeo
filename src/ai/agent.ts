import Anthropic from '@anthropic-ai/sdk';
import { audit } from '../audit.js';
import type {
  BetaContentBlock,
  BetaInputTransformation,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaTool,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Principal } from '../auth.js';
import { Dashboards } from '../dashboards/service.js';
import { diffDashboards, type BlockChanges } from '../dashboards/diff.js';
import { buildMcpServer, SERVER_INFO, type McpServices } from '../mcp.js';
import { Conversations, titleFrom, type ConversationRow } from './conversations.js';
import { CHAT_SYSTEM_PROMPT, CONTEXT_HEADER } from './prompt.js';
import {
  ANALYSIS_BUDGET,
  ANALYSIS_SYSTEM_PROMPT,
  ANALYSIS_TOOLS,
  AnalysisAnswerSchema,
  answerProblems,
  BUDGET_NOTE,
  FINAL_NOTE,
  BUDGET_WARNING,
  EVIDENCE_TOOLS,
  evidenceFrom,
  SUBMIT_ANALYSIS,
  SUBMIT_ANALYSIS_TOOL,
  type AnalysisAnswer,
  type EvidenceData,
} from './analysis.js';
import {
  AI_MODELS,
  costOf,
  DEFAULT_MODEL,
  offeredModel,
  organizationModel,
  recordUsage,
  retiredModelError,
  teamUsage,
  type AiModel,
  type AiProvider,
  type ModelPrice,
} from './settings.js';
import {
  CREATE_SYSTEM_PROMPT,
  PLANNING_BUDGET,
  PLANNING_TOOLS,
  planProblems,
  PlanSchema,
  planView,
  ProposalsSchema,
  SUBMIT_PLAN,
  SUBMIT_PLAN_TOOL,
  SUBMIT_PROPOSALS,
  SUBMIT_PROPOSALS_TOOL,
  type PlanView,
  type Proposals,
  type WizardPhase,
} from './create.js';
import type { FileRef } from './conversations.js';
import { NO_APPS, openAppTools, type AppTools } from '../apps/toolbox.js';
import { appToolsFor, fitToTools, type ModelTool } from '../apps/search.js';
import type { ActionView } from '../apps/calls.js';

/**
 * The assistant's loop: send the conversation to Claude, stream the answer to
 * the web app, run the tools it asks for (the platform's MCP tools, in
 * process, bound to the person and team), and repeat until it is done.
 */

/** Room for the model's thinking and its answer in one response. */
export const MAX_TOKENS = 64_000;
/** Model calls in one turn at most, so a confused run cannot go on spending. */
export const MAX_STEPS = 30;
/** Tool results longer than this are cut before they reach the model. */
export const MAX_TOOL_RESULT_CHARS = 60_000;
/**
 * A dashboard document is let through whole: a page holds up to 200,000
 * characters (more once written as JSON), and a page read in part gets
 * rewritten without the blocks that were never seen.
 */
const MAX_DASHBOARD_RESULT_CHARS = 600_000;
/** Times a response that broke off (connection lost, unreadable tool input, the API overloaded mid-answer) is asked again. */
const RETRIES = 2;
/** Wait before asking again: a little longer each time. */
const retryDelay = (attempt: number) => 1_000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
/**
 * Longest a tool may run in process. A connection's queries may take up to
 * 600 s; the MCP client's own default (60 s) would cut them short.
 */
export const TOOL_TIMEOUT_MS = 11 * 60_000;

const BETAS = {
  /** Short progress notes between tool calls, while the reasoning stays hidden. */
  updates: 'thinking-display-updates-2026-08-18',
  /** If earlier messages ever stop matching (for example after an upgrade changes a tool), old reasoning is dropped instead of failing. */
  binding: 'thinking-binding-controls-2026-08-01',
  /** A declined request is retried by the API on the recommended fallback model. */
  fallback: 'server-side-fallback-2026-07-01',
  /** Old tool results are cleared from what the model reads once a conversation is long (server side: the stored conversation stays as sent). */
  contextEditing: 'context-management-2025-06-27',
  /** What came before is summarized by the API before a conversation outgrows the model's context window. */
  compaction: 'compact-2026-01-12',
} as const;

/**
 * Long conversations. Every turn sends the whole stored conversation, so the
 * API trims what the model reads instead: past CLEAR_TOOL_RESULTS_AT tokens it
 * clears old tool results (query rows, dashboard documents read earlier),
 * keeping the latest ones, in steps of at least CLEAR_AT_LEAST so the cached
 * conversation is written again rarely; past COMPACT_AT it summarizes what
 * came before, well inside the 1M-token window and leaving room for a whole
 * dashboard document. Neither edits the stored conversation: the API applies
 * them to its own copy, and preserved reasoning stays valid.
 */
export const CLEAR_TOOL_RESULTS_AT = 150_000;
const CLEAR_AT_LEAST = 50_000;
/** Tool calls whose results are kept when older ones are cleared. */
const KEEP_TOOL_USES = 6;
/**
 * Tools whose results are instructions or reference the model goes on following: never cleared.
 * read_guide also opens a guide's files, one section or some lines at a time: those are kept too
 * (the API tells tools apart by name only), and should be. They are the rules the model follows
 * through the rest of the turn, a section read at step 3 must still be there at step 30, and the
 * model opens only what the question needs, each read capped at 30,000 characters. search_guides
 * is not kept: its matches point to passages, and the passage that matters is read with read_guide.
 */
const KEEP_RESULTS_OF = ['get_workspace', 'read_guide', 'get_dashboard_guide', 'list_components'];
export const COMPACT_AT = 400_000;
/** A conversation whose request reaches this many tokens is long: the person is told, once a turn. */
export const LONG_CONVERSATION_TOKENS = 150_000;

/** How many tokens a request was, as sent: what the model read plus the old tool results the API cleared from it. */
export function requestTokens(message: Pick<BetaMessage, 'usage' | 'context_management'>): number {
  const u = message.usage;
  const cleared = (message.context_management?.applied_edits ?? []).reduce((n, e) => n + ('cleared_input_tokens' in e ? e.cleared_input_tokens : 0), 0);
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cleared;
}

const CONTEXT_FULL = 'This conversation has grown too long for the assistant. Start a new conversation to go on, and tell it what to pick up from this one.';

/** What the web app receives while a turn runs. */
export type ChatEvent =
  | { type: 'turn'; turn: number; conversation: string }
  | { type: 'block'; kind: 'text' | 'progress' }
  | { type: 'text'; delta: string }
  | { type: 'progress'; delta: string }
  | { type: 'tool'; id: string; name: string }
  /** images: the pictures the tool took, as files of the conversation (GET /api/chat/:id/files/:file). */
  | { type: 'tool_done'; id: string; ok: boolean; evidence?: string; images?: string[] }
  | { type: 'analysis'; answer: AnalysisAnswer }
  | { type: 'plan'; plan: PlanView }
  | { type: 'proposals'; proposals: Proposals }
  | { type: 'change'; dashboard: string; title: string; from: number; to: number; blocks: BlockChanges }
  /** An action in one of the team's applications, waiting for the person to confirm or reject it. */
  | { type: 'action'; id: string; action: ActionView }
  | { type: 'usage'; used_usd: number; limit_usd: number }
  | { type: 'notice'; code: NoticeCode; message: string }
  /** params: the values in the message, for the web app's translation (as in the API's errors). */
  | { type: 'error'; code: string; message: string; params?: Record<string, string | number> }
  | { type: 'done'; turn: number };

export type NoticeCode =
  | 'refusal'
  | 'limit'
  | 'max_steps'
  | 'truncated'
  | 'stopped'
  | 'fallback'
  | 'budget'
  | 'model_changed'
  | 'long_conversation'
  | 'compacted'
  | 'context_full';

export interface StreamHandlers {
  /** A block starts; a tool the API runs itself (tool search) starts as 'tool' and ends with 'tool_done' when its result comes. */
  onBlock(kind: 'text' | 'progress' | 'tool' | 'tool_done', block: { id?: string; name?: string; ok?: boolean }): void;
  onText(delta: string): void;
  onThinking(delta: string): void;
  /**
   * The usage so far: billed even when the call is stopped or breaks off. The
   * API reports the final output count only at the end, so for a call that
   * does not finish the last value is an estimate from what streamed.
   */
  onUsage?(usage: BetaUsage): void;
}

/** One streamed model call. Replaced by a fake in tests. */
export type ModelCall = (params: BetaMessageStreamParams, on: StreamHandlers, signal: AbortSignal) => Promise<BetaMessage>;

/** Output tokens that many streamed characters stand for, roughly: about three characters a token. */
export const streamedTokens = (chars: number) => Math.ceil(chars / 3);

/**
 * The usage of a call that did not finish: what the API reported (its input
 * and cache counts are final from the start), with the output counted as the
 * larger of the reported count and an estimate from the characters streamed.
 * Hidden reasoning streams no text, so the estimate is a lower bound.
 */
export function unfinishedUsage(reported: BetaUsage, streamedChars: number): BetaUsage {
  return { ...reported, output_tokens: Math.max(reported.output_tokens ?? 0, streamedTokens(streamedChars)) };
}

/** The real model: Claude through the official SDK, with the organization's key. */
export function anthropicModel(apiKey: string): ModelCall {
  return streamingModel(new Anthropic({ apiKey, maxRetries: 2 }));
}

/** Streams each model call through this client: the web app gets every block as it starts, and the loop the usage as it grows. */
export function streamingModel(client: Anthropic): ModelCall {
  return async (params, on, signal) => {
    const stream = client.beta.messages.stream(params, { signal });
    let usage: BetaUsage | null = null;
    /** Characters of text, progress notes and tool input received, for a call that does not finish. */
    let streamed = 0;
    stream.on('streamEvent', (event) => {
      switch (event.type) {
        case 'message_start':
          usage = { ...event.message.usage };
          on.onUsage?.(usage);
          return;
        case 'message_delta': {
          if (!usage) return;
          // Counts in message_delta are totals so far; missing ones keep their earlier value.
          const delta = Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v !== null && v !== undefined));
          usage = { ...usage, ...delta } as BetaUsage;
          on.onUsage?.(usage);
          return;
        }
        case 'content_block_delta': {
          const d = event.delta;
          if (d.type === 'text_delta') streamed += d.text.length;
          else if (d.type === 'thinking_delta') streamed += d.thinking.length;
          else if (d.type === 'input_json_delta') streamed += d.partial_json.length;
          return;
        }
        case 'content_block_start': {
          const block = event.content_block;
          if (block.type === 'text') on.onBlock('text', {});
          else if (block.type === 'thinking') on.onBlock('progress', {});
          else if (block.type === 'tool_use' || block.type === 'server_tool_use') on.onBlock('tool', { id: block.id, name: block.name });
          else if (block.type === 'tool_search_tool_result') {
            on.onBlock('tool_done', { id: block.tool_use_id, ok: block.content.type !== 'tool_search_tool_result_error' });
          }
          return;
        }
      }
    });
    stream.on('text', (delta) => on.onText(delta));
    stream.on('thinking', (delta) => on.onThinking(delta));
    try {
      return await stream.finalMessage();
    } catch (err) {
      // Stopped or broken off: the output so far is estimated from what streamed, since its final count never came.
      if (usage) on.onUsage?.(unfinishedUsage(usage, streamed));
      throw err;
    }
  };
}

/**
 * Checks a key without spending: reading a model's description needs a valid
 * key. Any model the platform offers will do, so a model it no longer offers
 * is not what decides whether the key works.
 */
export async function checkApiKey(apiKey: string, model: string): Promise<{ ok: true } | { ok: false; reason: 'rejected' | 'unreachable' | 'other'; message: string }> {
  try {
    await new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000 }).models.retrieve(offeredModel(model) ?? DEFAULT_MODEL);
    return { ok: true };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, reason: 'rejected', message: 'The API rejected this key.' };
    }
    if (err instanceof Anthropic.APIConnectionError) return { ok: false, reason: 'unreachable', message: 'The API could not be reached from this server.' };
    return { ok: false, reason: 'other', message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------- tools

/** What a tool answered: its text, and the pictures it took (view_dashboard). */
export interface ToolOutput {
  text: string;
  isError: boolean;
  images?: { data: string; mediaType: string }[];
  /** What an analysis's answer can cite (a tool of the team's applications). */
  evidence?: EvidenceData | undefined;
  /** An action of one of the team's applications, proposed to the person. */
  action?: ActionView | undefined;
}

export interface ToolBox {
  tools: BetaTool[];
  /** Runs a tool; the signal stops it (the person pressed Stop). */
  call(name: string, input: unknown, signal?: AbortSignal): Promise<ToolOutput>;
  close(): Promise<void>;
}

/** The platform's MCP tools, connected in process for one person and team. */
export async function openToolBox(services: McpServices, who: Principal): Promise<ToolBox> {
  const server = buildMcpServer(services, who, { source: 'ai' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: `${SERVER_INFO.name}-assistant`, version: SERVER_INFO.version });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  return {
    // The same tools, in the same order, every time: the cached prompt and earlier reasoning depend on it.
    tools: tools.map((t) => ({
      name: t.name,
      description: [t.title, t.description].filter(Boolean).join('. '),
      input_schema: t.inputSchema as BetaTool['input_schema'],
      eager_input_streaming: true,
    })),
    async call(name, input, signal) {
      // The MCP server checks the input against the tool's schema before running it.
      // Stop cancels the call (and the query behind it); the time limit leaves room for the slowest connection.
      const result = await client.callTool(
        { name, arguments: (input ?? {}) as Record<string, unknown> },
        { timeout: TOOL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      );
      const content = result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
      const text = content
        .filter((c) => c.type !== 'image')
        .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`))
        .join('\n');
      const images = content.flatMap((c) => (c.type === 'image' && c.data && c.mimeType ? [{ data: c.data, mediaType: c.mimeType }] : []));
      return { text, isError: Boolean(result.isError), ...(images.length ? { images } : {}) };
    },
    async close() {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

/** What to do instead, for a result that was too long, by tool. */
const CUT_ADVICE: Record<string, string> = {
  run_query: 'Aggregate, filter or select fewer columns.',
  run_dataset: 'Pass parameters that return fewer rows, or write a query that aggregates.',
  describe_table: 'Ask for fewer sample rows.',
  list_tables: 'Narrow it with connection and database.',
  list_datasets: 'Ask for one dataset by name.',
  list_dashboards: 'Search with query.',
  list_dashboard_versions: 'Ask for fewer versions with limit.',
  read_guide: 'Read one section, or a range of lines.',
  search_guides: 'Add a word, or name a guide.',
  get_dashboard:
    'The page was not read whole: do not save it with save_dashboard, which would drop the blocks you did not see. Change blocks with edit_dashboard_block or replace_in_dashboard.',
};

/** A tool result short enough for the model; a dashboard document goes whole. */
function clip(tool: string, text: string): string {
  const max = tool === 'get_dashboard' ? MAX_DASHBOARD_RESULT_CHARS : MAX_TOOL_RESULT_CHARS;
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[Cut: ${text.length - max} more characters. ${Object.hasOwn(CUT_ADVICE, tool) ? CUT_ADVICE[tool] : 'Ask for less.'}]`;
}

/**
 * An answer worth asking for again: the connection broke, the API ended a
 * stream it had started with an overloaded or internal error (the SDK only
 * retries errors that come before the stream starts), or the SDK could not
 * read the answer (a tool input that is not valid JSON, a stream that broke
 * off). Errors with an HTTP status were already retried by the SDK, and
 * errors of this platform's own code are not the API's: neither is asked again.
 */
export function worthRetrying(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) return err.status === undefined && (err.type === 'overloaded_error' || err.type === 'api_error');
  return err instanceof Anthropic.AnthropicError;
}

/** Waits, unless the person stops the turn first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

// ---------------------------------------------------------------- the loop

export interface TurnDeps {
  services: McpServices;
  who: Principal;
  conversations: Conversations;
  model: ModelCall;
  /** Whose model it is: Claude (the default) or one behind an OpenAI-compatible API. */
  provider?: AiProvider;
  /** Another provider's prices, to count what the team spends; without them the highest known price is counted. */
  price?: ModelPrice;
  /** Opens the tools; tests may pass their own. */
  toolBox?: (services: McpServices, who: Principal) => Promise<ToolBox>;
  /** Opens the tools of the team's applications; tests may pass their own. */
  appTools?: typeof openAppTools;
  /** Milliseconds to wait before asking the model again after the nth failure; tests pass none. */
  retryDelay?: (attempt: number) => number;
}

export interface TurnInput {
  conversation: ConversationRow;
  text: string;
  /** A context message for this turn, when it differs from the last one sent. */
  context?: string | undefined;
  /** What the person selected in the dashboard, sent with their message as data (never as a system message). */
  selection?: string | undefined;
  /** The creation wizard's step; a conversation of the wizard builds by default. */
  phase?: WizardPhase | undefined;
  /** Files attached to the message, already stored in the conversation. */
  files?: string[] | undefined;
  /** An analysis run on a schedule with a condition: its answer must say whether the condition holds (alert). */
  requireAlert?: boolean | undefined;
  /** Nobody is there (a run on a schedule): sensitive tools of the team's applications are not offered. */
  unattended?: boolean | undefined;
}

const DASHBOARD_TOOLS = new Set(['save_dashboard', 'edit_dashboard_block', 'replace_in_dashboard']);
/**
 * Tools that run alone, in the model's order, after everything asked before
 * them in the same step: writes (a dashboard may use a dataset saved just
 * before it, and two edits of one dashboard must not race) and the
 * platform's own tools, which read what earlier tools stored.
 */
const RUN_ALONE = new Set(['save_dataset', 'propose_component', ...DASHBOARD_TOOLS, SUBMIT_ANALYSIS, SUBMIT_PLAN, SUBMIT_PROPOSALS]);
/** Changes to part of a dashboard: one asked for with another in the same step goes on top of it. */
const LOCAL_EDITS = new Set(['edit_dashboard_block', 'replace_in_dashboard']);

/**
 * Cached for an hour: people read an answer and think before writing again,
 * and a 5-minute cache would expire between turns and be written again in full.
 */
const CACHE = { type: 'ephemeral', ttl: '1h' } as const;

/**
 * Whether this process asks the API to clear old tool results and summarize
 * long conversations. These are beta options: if the API ever refuses them,
 * the call is made again without them and the process stops sending them,
 * so the assistant keeps working (long conversations then grow as before).
 */
let contextManagementOn = true;

/** True when an API error is a refusal of the context-management options themselves. */
export function refusesContextManagement(err: unknown): boolean {
  return (
    err instanceof Anthropic.BadRequestError &&
    /context[_-]management|compact|clear_tool_uses|edits|anthropic-beta/i.test(err.message)
  );
}

/**
 * Whether this process defers the applications' tools behind the API's tool
 * search (MCP-8). If the API ever refuses it, the call is made again with
 * every tool loaded and the process stops deferring, so the assistant keeps
 * working (with all the tools in each call, as before).
 */
let toolSearchOn = true;

/** True when an API error is a refusal of the tool search or of deferred tools. */
export function refusesToolSearch(err: unknown): boolean {
  return err instanceof Anthropic.BadRequestError && /tool[_ ]search|defer_loading|tool reference/i.test(err.message);
}

/** The request for one model call. Everything before `messages` is the same on every call. */
export function buildRequest(
  model: string,
  tools: ModelTool[],
  messages: BetaMessageParam[],
  system = CHAT_SYSTEM_PROMPT,
  options: { contextManagement?: boolean } = {},
): BetaMessageStreamParams {
  // Only Claude models can fall back to another; another provider's model ignores the field anyway.
  const fallbacks = Object.hasOwn(AI_MODELS, model) ? AI_MODELS[model as AiModel].fallbacks : false;
  const managed = options.contextManagement ?? true;
  const names = new Set(tools.map((t) => t.name));
  return {
    model,
    max_tokens: MAX_TOKENS,
    thinking: { type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: { effort: 'medium' },
    system: [{ type: 'text', text: system, cache_control: CACHE }],
    tools,
    messages,
    // The growing conversation is cached too, so each step only pays for what is new.
    cache_control: CACHE,
    // The same settings on every request, so they never change what is cached.
    ...(managed ? { context_management: {
      edits: [
        {
          type: 'clear_tool_uses_20250919',
          trigger: { type: 'input_tokens', value: CLEAR_TOOL_RESULTS_AT },
          keep: { type: 'tool_uses', value: KEEP_TOOL_USES },
          clear_at_least: { type: 'input_tokens', value: CLEAR_AT_LEAST },
          exclude_tools: KEEP_RESULTS_OF.filter((n) => names.has(n)),
        },
        { type: 'compact_20260112', trigger: { type: 'input_tokens', value: COMPACT_AT } },
      ],
    } } : {}),
    betas: [BETAS.updates, BETAS.binding, ...(managed ? [BETAS.contextEditing, BETAS.compaction] : []), ...(fallbacks ? [BETAS.fallback] : [])],
    ...(fallbacks ? { fallbacks: 'default' as const } : {}),
  };
}

/** Calls to tools the API runs itself; their results come back in the same answer. */
const SERVER_CALLS = new Set<string>(['server_tool_use', 'mcp_tool_use']);

/**
 * What of an answer goes back to the model, and so is stored. When Claude
 * declined and the API had another model answer, a `fallback` block marks
 * each switch, and what the declined attempt wrote before the last switch
 * must not be echoed: its reasoning, its tool calls and anything else
 * internal are left out, while its text, the switch points (in place) and
 * server-tool calls paired with their results stay. Only the tool calls that
 * remain are run.
 */
export function replayable(content: BetaContentBlock[]): BetaContentBlock[] {
  const boundary = content.findLastIndex((b) => b.type === 'fallback');
  if (boundary < 0) return content;
  const before = content.slice(0, boundary);
  const idOf = (b: BetaContentBlock) => (SERVER_CALLS.has(b.type) ? (b as { id: string }).id : null);
  const resultOf = (b: BetaContentBlock) => ('tool_use_id' in b && typeof b.tool_use_id === 'string' ? b.tool_use_id : null);
  const calls = new Set(before.map(idOf).filter((id): id is string => id !== null));
  const answered = new Set(before.map(resultOf).filter((id): id is string => id !== null));
  const keep = (b: BetaContentBlock) => {
    if (b.type === 'text' || b.type === 'fallback' || b.type === 'compaction') return true;
    const call = idOf(b);
    if (call !== null) return answered.has(call);
    const result = resultOf(b);
    return result !== null && calls.has(result);
  };
  return [...before.filter(keep), ...content.slice(boundary)];
}

/** Why the API dropped reasoning it was sent back, for the log. */
const DROP_REASONS: Record<string, string> = {
  prefix_binding_mismatch:
    "the request before it changed since it was written: expected once in each conversation after an upgrade that changed the assistant's instructions or tools; otherwise a bug, since stored conversations must only grow",
  model_binding_mismatch: 'another model wrote it (a fallback answer or a model change)',
  organization_binding_mismatch: 'it was written under another Anthropic organization (the API key was replaced by one of another account)',
  end_user_binding_mismatch: 'it was written for another end user',
};

/**
 * A warning for the log when the API reports reasoning it dropped (or let
 * through although it failed its check), null when there is nothing new. The
 * request asks the API to drop such blocks instead of failing, which would
 * otherwise hide that the cached conversation is written again from there.
 */
export function droppedReasoningWarning(list: BetaInputTransformation[] | null | undefined, seen: Set<string>): string | null {
  const fresh = (list ?? []).filter((t) => (t.type === 'thinking_dropped' || t.type === 'thinking_mismatch_allowed') && !seen.has(`${t.type} ${t.path}`));
  if (!fresh.length) return null;
  for (const t of fresh) seen.add(`${t.type} ${t.path}`);
  const lines = fresh.map(
    (t) => `${t.path} ${t.type === 'thinking_dropped' ? 'dropped' : 'let through although it failed the check'}: ${t.reason} (${DROP_REASONS[t.reason] ?? 'a reason this platform does not know'})`,
  );
  return `the API set aside earlier reasoning, and the cached conversation is written again from there: ${lines.join('; ')}`;
}

function apiErrorEvent(err: unknown): Extract<ChatEvent, { type: 'error' }> {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return { type: 'error', code: 'ai.key_rejected', message: "The API rejected the organization's key. An organization admin can replace it." };
  }
  if (err instanceof Anthropic.RateLimitError) return { type: 'error', code: 'ai.rate_limited', message: 'The API is limiting requests for this key. Try again in a minute.' };
  // An overloaded or internal error, before the answer started (a 5xx) or in the middle of it (an error event).
  if (err instanceof Anthropic.InternalServerError || (err instanceof Anthropic.APIError && err.status === undefined && (err.type === 'overloaded_error' || err.type === 'api_error'))) {
    return { type: 'error', code: 'ai.unavailable', message: 'The API is busy or unavailable. Try again in a minute.' };
  }
  // The request as a whole is over the API's size limit (32 MB): files and long results add up.
  if (err instanceof Anthropic.ContentTooLargeError) {
    console.error('[ai] request too large', err.message);
    return {
      type: 'error',
      code: 'ai.request_too_large',
      message: 'This conversation is too large to send to the assistant, with its files and long results. Start a new conversation, with fewer or smaller files.',
    };
  }
  if (err instanceof Anthropic.BadRequestError) {
    // More than the model's context window. The API gives this case no code of its own, only these words.
    // Claude says "prompt is too long"; OpenAI-compatible APIs speak of the context length.
    if (/prompt is too long|maximum context length|context[_ ]length[_ ]exceeded|context window/i.test(err.apiMessage ?? err.message)) {
      return { type: 'error', code: 'ai.context_full', message: CONTEXT_FULL };
    }
    console.error('[ai] request refused', err.message);
    return { type: 'error', code: 'ai.bad_request', message: 'The API refused the request. If it happens again, start a new conversation.' };
  }
  if (err instanceof Anthropic.APIError) {
    console.error('[ai]', err.status, err.message);
    return { type: 'error', code: 'ai.api_error', message: 'The assistant could not answer. Try again.' };
  }
  console.error('[ai]', err);
  return { type: 'error', code: 'ai.failed', message: 'The assistant stopped because of an unexpected error. Try again.' };
}

/**
 * Runs one turn: the person's message, then model calls and tool runs until
 * the model is done, the team's monthly limit is reached, or the person stops it.
 * Only complete steps are stored, and the person's message only with the first
 * answer, so the stored conversation is always one the API accepts.
 */
export async function runTurn(deps: TurnDeps, input: TurnInput, emit: (e: ChatEvent) => void, signal: AbortSignal): Promise<void> {
  const { services, who, conversations } = deps;
  const conv = input.conversation;
  const turn = (await conversations.lastTurn(conv.id)) + 1;
  emit({ type: 'turn', turn, conversation: conv.id });

  // A conversation keeps the model it started with, while the platform offers it. With another
  // provider's model, it follows the organization's choice: the platform keeps no list of those.
  const org = deps.provider === 'openai' ? await organizationModel(services.db, who.organizationId) : null;
  let offered: string | null = org?.provider === 'openai' ? (conv.model === org.chosen ? conv.model : null) : offeredModel(conv.model);
  if (!offered) {
    // Its model is gone: it goes on with the organization's current one. The API drops,
    // unbilled, the earlier reasoning the new model cannot read, and the cache starts
    // again once, as it would in a new conversation; the person keeps what was said.
    const current = org ?? (await organizationModel(services.db, who.organizationId));
    if (!current?.model) {
      const err = retiredModelError(current?.chosen ?? conv.model);
      emit({ type: 'error', code: err.code!, message: err.message, ...(err.params ? { params: err.params } : {}) });
      emit({ type: 'done', turn });
      return;
    }
    offered = current.model;
    await conversations.update(conv.id, { model: offered });
    emit({
      type: 'notice',
      code: 'model_changed',
      message:
        current.provider === 'openai'
          ? "The organization now uses another model, so this conversation goes on with it. Earlier reasoning is not carried over."
          : "This conversation's model is no longer offered, so it goes on with the organization's current model. Earlier reasoning is not carried over.",
    });
  }
  const model: string = offered;

  const limitReached = async (): Promise<boolean> => {
    const usage = await teamUsage(services.db, { teamId: who.teamId, timeZone: services.timeZone });
    emit({ type: 'usage', used_usd: usage.used_usd, limit_usd: usage.limit_usd });
    if (!usage.enabled || usage.used_usd < usage.limit_usd) return false;
    emit({ type: 'notice', code: 'limit', message: "This team has used this month's assistant budget. An organization admin can raise it." });
    return true;
  };
  if (await limitReached()) {
    emit({ type: 'done', turn });
    return;
  }

  // The person's message, then the context it was written in and any waiting
  // note. The API accepts a system message only between a person's message and
  // an answer, so the opening is stored together with the first answer: a turn
  // that gets none (an error, a refusal, a stop) leaves the conversation as it was.
  const note = await conversations.note(conv.id);
  const refs: FileRef[] = (input.files ?? []).map((id) => ({ type: 'platform_file', id }));
  // A file is stored once, apart; the message keeps a reference to it.
  // A selection goes with the message as data, like an attached file, before the person's words.
  const opening = [
    { role: 'user', content: [...refs, ...(input.selection ? [{ type: 'text', text: input.selection }] : []), { type: 'text', text: input.text }] },
  ] as BetaMessageParam[];
  const system = [input.context ?? (note ? CONTEXT_HEADER : null), note].filter(Boolean).join('\n');
  if (system) opening.push({ role: 'system', content: system });
  await conversations.update(conv.id, { title: titleFrom(input.text) });
  let opened = false;
  const store = async (entries: BetaMessageParam[]) => {
    await conversations.append(conv.id, turn, opened ? entries : [...opening, ...entries]);
    if (!opened) {
      opened = true;
      if (input.context) await conversations.update(conv.id, { lastContext: input.context });
      if (note) await conversations.clearNote(conv.id, note);
    }
  };

  const box = await (deps.toolBox ?? openToolBox)(services, who);
  const boards = new Dashboards(services, who);
  // The analysis assistant only reads, answers through submit_analysis and has a budget per question.
  const analysis = conv.mode === 'analysis';
  // The creation wizard: the same tools in every step, so the cached prompt and earlier reasoning stay valid;
  // what each step may use is checked here.
  const creating = conv.mode === 'create';
  const phase: WizardPhase = creating ? (input.phase ?? 'build') : 'build';
  const planning = creating && phase !== 'build';
  // The team's applications, read only: in analyses and in the chat, not in the creation wizard. Their sensitive
  // tools only with the person there, in a conversation nobody else reads.
  let apps: AppTools = NO_APPS;
  if (!creating) {
    try {
      apps = await (deps.appTools ?? openAppTools)(services, who, {
        conversationId: conv.id,
        turn,
        sensitive: !input.unattended && conv.shared_at === null,
        // Changes in another application only from the chat, proposed to an editor or a lead who is there.
        actions: !analysis && !input.unattended && who.role !== 'viewer',
      });
    } catch (err) {
      console.error('[apps] could not open the applications’ tools', err);
    }
  }
  const history = await conversations.messages(conv.id);
  // Many application tools are searched for, not all sent (MCP-8); the platform's own stay loaded.
  let appPlan = toolSearchOn ? appToolsFor(apps, { provider: deps.provider, history }) : { tools: apps.tools, note: null };
  const toolsWith = (appTools: ModelTool[]): ModelTool[] =>
    analysis
      ? [...box.tools.filter((t) => ANALYSIS_TOOLS.has(t.name)), ...appTools, SUBMIT_ANALYSIS_TOOL]
      : creating
        ? [...box.tools, SUBMIT_PLAN_TOOL, SUBMIT_PROPOSALS_TOOL]
        : [...box.tools, ...appTools];
  const basePrompt = analysis ? ANALYSIS_SYSTEM_PROMPT : creating ? CREATE_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT;
  let tools = toolsWith(appPlan.tools);
  let systemPrompt = appPlan.note ? `${basePrompt}\n\n${appPlan.note}` : basePrompt;
  const budget = analysis
    ? ANALYSIS_BUDGET
    : planning
      ? PLANNING_BUDGET
      : { steps: MAX_STEPS, usd: Number.POSITIVE_INFINITY, seconds: Number.POSITIVE_INFINITY };
  const submitTool = phase === 'propose' ? SUBMIT_PROPOSALS : SUBMIT_PLAN;
  const started = Date.now();
  let spent = 0;
  let warned = false;
  let answered = false;
  /**
   * The budget ran out: an analysis (or the wizard's plan) gets one last call
   * that may only deliver its answer, instead of ending with nothing.
   */
  let lastCall = false;
  /** The last call came back (with or without the answer). */
  let lastAnswered = false;
  /** Which limit ran out, told to the person when no answer came of the last call. */
  let overrun: 'max_steps' | 'budget' = 'max_steps';
  const deliverTool = analysis ? SUBMIT_ANALYSIS : submitTool;
  const stopNotice = (code: 'max_steps' | 'budget') =>
    emit(
      code === 'max_steps'
        ? { type: 'notice', code, message: 'The assistant took too many steps and was stopped. Ask it to continue if needed.' }
        : { type: 'notice', code, message: 'This question used up its budget, so the analysis stopped. Ask a narrower question, or ask it to continue.' },
    );
  /** A note for the model sent with the next request, stored with the step that answers it. */
  let pendingNote: BetaMessageParam | null = null;
  /** Per dashboard: the version before the assistant's first save in this turn. */
  const firstVersion = new Map<string, number>();
  let messages = [...history, ...(refs.length ? await conversations.withFiles(conv.id, opening) : opening)];
  /** Tools this turn used and how many times, for the audit log. */
  const toolsUsed = new Map<string, number>();
  /** Reasoning the API reported setting aside in this turn, each logged once. */
  const setAside = new Set<string>();
  /** The person was told in this turn that the conversation is long. */
  let toldLong = false;
  let retries = 0;

  try {
    for (let step = 0; ; step++) {
      if (signal.aborted) {
        emit({ type: 'notice', code: 'stopped', message: 'Stopped.' });
        break;
      }
      const elapsed = (Date.now() - started) / 1000;
      const over = step >= budget.steps ? 'max_steps' : spent >= budget.usd || elapsed >= budget.seconds ? 'budget' : null;
      // The last call, asked again after it broke off, still goes.
      if (over && !(lastCall && !lastAnswered)) {
        if (!(analysis || planning) || lastCall || answered) {
          stopNotice(lastCall ? overrun : over);
          break;
        }
        // One last call, told to deliver what it has; any other tool is refused (runTool).
        lastCall = true;
        overrun = over;
        warned = true;
        const last: BetaMessageParam = {
          role: 'system',
          content: analysis
            ? FINAL_NOTE
            : `Context from the web app:\n- The budget for this step is spent. Do not call any other tool: call ${submitTool} now with what you have, and say in it what you could not check.`,
        };
        // A note not sent yet (its call failed) gives way to this one, so what is stored is what was sent.
        messages = [...messages.filter((m) => m !== pendingNote), last];
        pendingNote = last;
      }
      if (step > 0 && (await limitReached())) break;
      // Near the end of the budget, the analysis (or the plan) is asked to answer with what it has.
      if ((analysis || planning) && !warned && step > 0 && (step >= budget.steps - 3 || spent >= budget.usd * BUDGET_WARNING || elapsed >= budget.seconds * BUDGET_WARNING)) {
        warned = true;
        pendingNote = {
          role: 'system',
          content: analysis
            ? BUDGET_NOTE
            : `Context from the web app:\n- The budget for this step is almost spent. Do not explore more: call ${submitTool} now with what you have, and say in it what you could not check.`,
        };
        messages = [...messages, pendingNote];
      }

      let message: BetaMessage;
      /** What the call reported using before it ended, in case it does not finish. */
      let partial: BetaUsage | null = null;
      try {
        message = await deps.model(
          buildRequest(model, tools, fitToTools(messages, tools), systemPrompt, { contextManagement: contextManagementOn }),
          {
            onBlock: (kind, block) => {
              if (kind === 'tool') emit({ type: 'tool', id: block.id ?? '', name: block.name ?? '' });
              else if (kind === 'tool_done') emit({ type: 'tool_done', id: block.id ?? '', ok: block.ok ?? true });
              else emit({ type: 'block', kind });
            },
            onText: (delta) => {
              if (delta) emit({ type: 'text', delta });
            },
            // Hidden reasoning arrives empty; only the progress notes have text.
            onThinking: (delta) => {
              if (delta) emit({ type: 'progress', delta });
            },
            onUsage: (u) => {
              partial = u;
            },
          },
          signal,
        );
        retries = 0;
        if (lastCall) lastAnswered = true;
      } catch (err) {
        // A call that was stopped or broke off is still billed for what it used.
        if (partial) {
          const cost = costOf(partial, model, deps.price);
          spent += cost.usd;
          await recordUsage(services.db, { organizationId: who.organizationId, teamId: who.teamId, userId: who.userId, conversationId: conv.id, model, cost }).catch(
            (e: unknown) => console.error('[ai] could not record usage', e),
          );
        }
        if (signal.aborted) {
          emit({ type: 'notice', code: 'stopped', message: 'Stopped.' });
          break;
        }
        // The API refused the context-management options: the same call again without them, from now on.
        if (contextManagementOn && refusesContextManagement(err)) {
          contextManagementOn = false;
          console.warn('[ai] the API refused the context-management options; long conversations are no longer trimmed by it.', err instanceof Error ? err.message : err);
          continue;
        }
        // The API refused the tool search: the same call again with every tool loaded, from now on.
        if (appPlan.note && refusesToolSearch(err)) {
          toolSearchOn = false;
          console.warn('[ai] the API refused the tool search; the applications’ tools are sent whole from now on.', err instanceof Error ? err.message : err);
          appPlan = { tools: apps.tools, note: null };
          tools = toolsWith(appPlan.tools);
          systemPrompt = basePrompt;
          continue;
        }
        // A broken-off stream, an unreadable tool input or an API overloaded mid-answer: ask again, a few times, after a pause.
        if (worthRetrying(err) && retries < RETRIES) {
          retries += 1;
          await pause((deps.retryDelay ?? retryDelay)(retries), signal);
          continue;
        }
        emit(apiErrorEvent(err));
        break;
      }

      const cost = costOf(message.usage, model, deps.price);
      spent += cost.usd;
      await recordUsage(services.db, { organizationId: who.organizationId, teamId: who.teamId, userId: who.userId, conversationId: conv.id, model, cost });
      const warning = droppedReasoningWarning(message.input_transformations, setAside);
      if (warning) console.warn(`[ai] conversation ${conv.id}, turn ${turn}: ${warning}`);
      if (message.content.some((b) => b.type === 'fallback')) {
        emit({ type: 'notice', code: 'fallback', message: 'Another model answered this request after the first one declined it.' });
      }
      if (message.content.some((b) => b.type === 'compaction')) {
        emit({
          type: 'notice',
          code: 'compacted',
          message: 'This conversation is so long that its earlier part was summarized for the assistant, and details from it may be lost. For a new topic, start a new conversation.',
        });
      } else if (!toldLong && requestTokens(message) >= LONG_CONVERSATION_TOKENS) {
        toldLong = true;
        emit({
          type: 'notice',
          code: 'long_conversation',
          message: 'This conversation is getting long: each answer costs more, and older tool results are left out of what the assistant reads. For a new topic, start a new conversation.',
        });
      }

      if (message.stop_reason === 'refusal') {
        // The partial answer is dropped, and a declined request is not kept in the conversation.
        emit({ type: 'notice', code: 'refusal', message: 'The model declined this request. Try asking in a different way.' });
        break;
      }
      // After a fallback, what the declined attempt wrote before the switch is neither sent back nor run.
      const content = replayable(message.content);
      for (const b of message.content) {
        if (b.type === 'tool_use' && !content.includes(b)) emit({ type: 'tool_done', id: b.id, ok: false });
      }
      const toolUses = content.filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
      // Searches the API ran for tools count too.
      for (const b of content) if (b.type === 'server_tool_use') toolsUsed.set(b.name, (toolsUsed.get(b.name) ?? 0) + 1);
      if (message.stop_reason === 'max_tokens' && toolUses.length) {
        // A cut-off tool call can look valid; never run it.
        emit({ type: 'notice', code: 'truncated', message: 'The answer was too long and was cut off. Ask for a smaller change.' });
        break;
      }
      // A note sent with this request is stored with the answer to it.
      const noted: BetaMessageParam[] = pendingNote ? [pendingNote] : [];
      pendingNote = null;
      if (message.stop_reason === 'model_context_window_exceeded') {
        // The conversation filled the model's context window during the answer. A cut-off tool call is
        // never run; a text answer cut short is kept, as with max_tokens.
        if (!toolUses.length) await store([...noted, { role: 'assistant', content }]);
        emit({ type: 'notice', code: 'context_full', message: CONTEXT_FULL });
        break;
      }
      // Paused by the API (a long turn, or after summarizing the conversation): sent back as it is to go on.
      if (message.stop_reason === 'pause_turn' || message.stop_reason === 'compaction') {
        await store([...noted, { role: 'assistant', content }]);
        messages = [...messages, { role: 'assistant', content }];
        continue;
      }
      if (!toolUses.length) {
        await store([...noted, { role: 'assistant', content }]);
        if (message.stop_reason === 'max_tokens') {
          emit({ type: 'notice', code: 'truncated', message: 'The answer was too long and was cut off.' });
        }
        if (lastCall && !answered) stopNotice(overrun);
        break;
      }

      for (const use of toolUses) toolsUsed.set(use.name, (toolsUsed.get(use.name) ?? 0) + 1);
      // Run every tool the model asked for, then answer them all in one message. Reads asked for
      // together run together; a write runs alone, in the model's order, after everything before it.
      const results: BetaToolResultBlockParam[] = [];
      /** Per dashboard, the drafts this step saved: the draft the first one was made on, and the latest. */
      const stepSaves = new Map<string, { from: number; to: number }>();
      for (let i = 0; i < toolUses.length; ) {
        let j = i + 1;
        if (!RUN_ALONE.has(toolUses[i]!.name)) while (j < toolUses.length && !RUN_ALONE.has(toolUses[j]!.name)) j++;
        const batch = toolUses.slice(i, j);
        const outs = await Promise.all(batch.map((use) => runTool(use, stepSaves)));
        // Then, one at a time in the model's order: evidence numbers, notices and changes.
        for (let k = 0; k < batch.length; k++) results.push(await finishTool(batch[k]!, outs[k]!, stepSaves));
        i = j;
      }
      const stepMessages: BetaMessageParam[] = [
        ...noted,
        { role: 'assistant', content },
        { role: 'user', content: results },
      ];
      await store(stepMessages);
      // A picture a tool took is stored as a reference: the model reads the picture itself.
      const pictured = results.some((r) => Array.isArray(r.content) && (r.content as { type: string }[]).some((b) => b.type === 'platform_file'));
      messages = [...messages.filter((m) => !noted.includes(m)), ...(pictured ? await conversations.withFiles(conv.id, stepMessages) : stepMessages)];
      // The answer is delivered: the turn ends without another call.
      if (answered) break;
    }
  } catch (err) {
    emit(apiErrorEvent(err));
  } finally {
    await box.close();
    await apps.close();
    await audit(services.db, {
      organizationId: who.organizationId,
      teamId: who.teamId,
      actorId: who.userId,
      action: analysis ? 'ai.analysis' : 'ai.question',
      target: conv.id,
      details: {
        question: input.text.length > 500 ? `${input.text.slice(0, 500)}…` : input.text,
        ...(creating ? { step: phase } : {}),
        ...(refs.length ? { files: refs.length } : {}),
        tools: Object.fromEntries(toolsUsed),
        usd: Math.round(spent * 10_000) / 10_000,
        ...(conv.dashboard_id ? { dashboard_id: conv.dashboard_id } : {}),
      },
    });
  }
  const usage = await teamUsage(services.db, { teamId: who.teamId, timeZone: services.timeZone });
  emit({ type: 'usage', used_usd: usage.used_usd, limit_usd: usage.limit_usd });
  emit({ type: 'done', turn });

  /** One tool the model asked for: the platform's own, or one of the MCP tools. */
  async function runTool(use: BetaToolUseBlock, stepSaves: Map<string, { from: number; to: number }>): Promise<ToolOutput> {
    if (lastCall && use.name !== deliverTool) return { text: `The budget is spent: only ${deliverTool} can run now.`, isError: true };
    if (use.name === SUBMIT_ANALYSIS) return submit(use.input);
    if (apps.has(use.name)) {
      try {
        return await apps.call(use.name, use.input, signal, use.id);
      } catch (err) {
        return { text: `The tool failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    }
    if (analysis && !ANALYSIS_TOOLS.has(use.name)) return { text: `${use.name} is not available here: the analysis assistant only reads.`, isError: true };
    if (creating && (use.name === SUBMIT_PLAN || use.name === SUBMIT_PROPOSALS)) return deliver(use.name, use.input);
    if (planning && !PLANNING_TOOLS.has(use.name)) {
      return { text: `${use.name} is not available in the ${phase} step: you only read here. Call ${submitTool} when you are ready.`, isError: true };
    }
    try {
      return await box.call(use.name, onTopOfOwnSaves(use, stepSaves), signal);
    } catch (err) {
      return { text: `The tool failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  }

  /**
   * Edits of one dashboard asked for together all name the draft the model
   * read, which the first of them replaced. Each one after the first goes on
   * top of the assistant's own save of this step, and only while nobody
   * else saved in between (the service checks that). A whole new document
   * (save_dashboard) is never moved this way: it would drop the other edits.
   */
  function onTopOfOwnSaves(use: BetaToolUseBlock, stepSaves: Map<string, { from: number; to: number }>): unknown {
    if (!LOCAL_EDITS.has(use.name) || !use.input || typeof use.input !== 'object') return use.input;
    const input = use.input as { name?: unknown; base_version?: unknown };
    const saves = typeof input.name === 'string' ? stepSaves.get(input.name) : undefined;
    if (!saves || typeof input.base_version !== 'number' || input.base_version < saves.from || input.base_version >= saves.to) return use.input;
    return { ...input, base_version: saves.to };
  }

  /** What follows a tool's run, in the model's order: its evidence number, the notice to the web app and the change it saved. */
  async function finishTool(use: BetaToolUseBlock, result: ToolOutput, stepSaves: Map<string, { from: number; to: number }>): Promise<BetaToolResultBlockParam> {
    let out = result;
    let evidence: string | undefined;
    // Pictures are kept with the conversation like attached files, once; the result refers to them.
    const pictures: string[] = [];
    if (!out.isError && out.images?.length) {
      try {
        for (const [i, image] of out.images.entries()) {
          const size = Math.floor((image.data.length * 3) / 4);
          pictures.push((await conversations.addFile(conv.id, { name: `${use.name}-${i + 1}.jpg`, media_type: image.mediaType, kind: 'image', size, data: image.data })).id);
        }
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        out = { ...out, text: `${out.text}\n[${out.images.length - pictures.length} of the pictures could not be kept with this conversation: ${why} Tell the person to start a new conversation to look at the dashboard again.]` };
      }
    }
    // A query result becomes evidence the answer can cite.
    const data = analysis && !out.isError ? (out.evidence ?? (EVIDENCE_TOOLS.has(use.name) ? evidenceFrom(out.text) : null)) : null;
    if (data) {
      evidence = await conversations.addEvidence(conv.id, turn, use.name, use.input, data);
      out = { text: `Evidence ${evidence}: cite it as ${evidence}.\n${out.text}`, isError: false };
    }
    emit({ type: 'tool_done', id: use.id, ok: !out.isError, ...(evidence ? { evidence } : {}), ...(pictures.length ? { images: pictures } : {}) });
    if (out.action) emit({ type: 'action', id: use.id, action: out.action });
    if (!out.isError && DASHBOARD_TOOLS.has(use.name)) {
      const saved = await noteChange(out.text);
      if (saved) {
        const before = stepSaves.get(saved.name);
        stepSaves.set(saved.name, { from: before && before.to === saved.version - 1 ? before.from : saved.version - 1, to: saved.version });
      }
    }
    const text = clip(use.name, out.text);
    // Stored with references to the pictures; the model gets the pictures themselves (Conversations.withFiles).
    const content = pictures.length ? ([{ type: 'text', text }, ...pictures.map((id): FileRef => ({ type: 'platform_file', id }))] as unknown as BetaToolResultBlockParam['content']) : text;
    return { type: 'tool_result' as const, tool_use_id: use.id, content, ...(out.isError ? { is_error: true } : {}) };
  }

  /** Checks the analysis answer against the evidence and shows it. */
  async function submit(raw: unknown): Promise<{ text: string; isError: boolean }> {
    if (!analysis) return { text: 'submit_analysis is only for analyses.', isError: true };
    const parsed = AnalysisAnswerSchema.safeParse(raw);
    if (!parsed.success) return { text: `The answer does not have the expected shape: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, isError: true };
    const problems = answerProblems(parsed.data, await conversations.evidenceColumns(conv.id));
    if (input.requireAlert && !parsed.data.alert) {
      problems.push('This question runs on a schedule and says when the person wants an email: add alert, with holds (whether the data shows it now) and why.');
    }
    if (problems.length) return { text: `Fix these and call submit_analysis again:\n- ${problems.join('\n- ')}`, isError: true };
    answered = true;
    emit({ type: 'analysis', answer: parsed.data });
    return { text: 'The answer is shown to the person.', isError: false };
  }

  /** The wizard's plan or proposals: checked, then shown to the person; that ends the step. */
  async function deliver(name: string, raw: unknown): Promise<{ text: string; isError: boolean }> {
    if (name !== submitTool || !planning) {
      return {
        text: phase === 'build' ? 'The plan was approved: build the dashboard now.' : `This is the ${phase} step: call ${submitTool}.`,
        isError: true,
      };
    }
    const shape = (name === SUBMIT_PLAN ? PlanSchema : ProposalsSchema).safeParse(raw);
    if (!shape.success) return { text: `It does not have the expected shape: ${shape.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, isError: true };
    if (name === SUBMIT_PROPOSALS) {
      answered = true;
      emit({ type: 'proposals', proposals: (shape.data as { proposals: Proposals }).proposals });
      return { text: 'The proposals are shown to the person, who picks one.', isError: false };
    }
    const plan = shape.data as Parameters<typeof planView>[2];
    const problems = await planProblems(services.db, who.teamId, plan, who.role !== 'viewer');
    if (problems.length) return { text: `Fix these and call submit_plan again:\n- ${problems.join('\n- ')}`, isError: true };
    answered = true;
    await conversations.update(conv.id, { retitle: plan.title });
    emit({ type: 'plan', plan: await planView(services.db, who.teamId, plan) });
    return { text: 'The plan is shown to the person, who will correct it or approve it.', isError: false };
  }

  /** A dashboard draft was saved: remember it for undo and tell the web app what changed. Returns which draft it was. */
  async function noteChange(resultText: string): Promise<{ name: string; version: number } | null> {
    let saved: { name?: unknown; version?: unknown; status?: unknown };
    try {
      saved = JSON.parse(resultText) as typeof saved;
    } catch {
      return null;
    }
    if (typeof saved.name !== 'string' || typeof saved.version !== 'number' || saved.status === 'unchanged') return null;
    const done = { name: saved.name, version: saved.version };
    try {
      const after = await boards.version(saved.name, saved.version);
      const from = saved.version - 1;
      if (!firstVersion.has(saved.name)) firstVersion.set(saved.name, from);
      const start = firstVersion.get(saved.name)!;
      const before = start >= 1 ? (await boards.version(saved.name, start)).doc : null;
      const stepBefore = from >= 1 ? (await boards.version(saved.name, from)).doc : null;
      await conversations.recordChange({
        conversationId: conv.id,
        turn,
        dashboardId: after.id,
        from,
        to: saved.version,
        blocks: diffDashboards(stepBefore, after.doc),
      });
      await conversations.update(conv.id, { dashboardId: after.id });
      emit({ type: 'change', dashboard: saved.name, title: after.title, from: start, to: saved.version, blocks: diffDashboards(before, after.doc) });
    } catch (err) {
      console.error('[ai] could not record a change', err);
    }
    return done;
  }
}
