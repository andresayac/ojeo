import Anthropic from '@anthropic-ai/sdk';
import { audit } from '../audit.js';
import type {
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
  BUDGET_WARNING,
  EVIDENCE_TOOLS,
  evidenceFrom,
  SUBMIT_ANALYSIS,
  SUBMIT_ANALYSIS_TOOL,
  type AnalysisAnswer,
} from './analysis.js';
import { AI_MODELS, costOf, recordUsage, teamUsage, type AiModel } from './settings.js';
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
/** Times a response that broke off (connection lost, unreadable tool input) is asked again. */
const RETRIES = 2;

const BETAS = {
  /** Short progress notes between tool calls, while the reasoning stays hidden. */
  updates: 'thinking-display-updates-2026-08-18',
  /** If earlier messages ever stop matching (for example after an upgrade changes a tool), old reasoning is dropped instead of failing. */
  binding: 'thinking-binding-controls-2026-08-01',
  /** A declined request is retried by the API on the recommended fallback model. */
  fallback: 'server-side-fallback-2026-07-01',
} as const;

/** What the web app receives while a turn runs. */
export type ChatEvent =
  | { type: 'turn'; turn: number; conversation: string }
  | { type: 'block'; kind: 'text' | 'progress' }
  | { type: 'text'; delta: string }
  | { type: 'progress'; delta: string }
  | { type: 'tool'; id: string; name: string }
  | { type: 'tool_done'; id: string; ok: boolean; evidence?: string }
  | { type: 'analysis'; answer: AnalysisAnswer }
  | { type: 'plan'; plan: PlanView }
  | { type: 'proposals'; proposals: Proposals }
  | { type: 'change'; dashboard: string; title: string; from: number; to: number; blocks: BlockChanges }
  | { type: 'usage'; used_usd: number; limit_usd: number }
  | { type: 'notice'; code: NoticeCode; message: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; turn: number };

export type NoticeCode = 'refusal' | 'limit' | 'max_steps' | 'truncated' | 'stopped' | 'fallback' | 'budget';

export interface StreamHandlers {
  onBlock(kind: 'text' | 'progress' | 'tool', block: { id?: string; name?: string }): void;
  onText(delta: string): void;
  onThinking(delta: string): void;
  /** The usage so far, as the stream reports it: billed even when the call is stopped or breaks off. */
  onUsage?(usage: BetaUsage): void;
}

/** One streamed model call. Replaced by a fake in tests. */
export type ModelCall = (params: BetaMessageStreamParams, on: StreamHandlers, signal: AbortSignal) => Promise<BetaMessage>;

/** The real model: Claude through the official SDK, with the organization's key. */
export function anthropicModel(apiKey: string): ModelCall {
  const client = new Anthropic({ apiKey, maxRetries: 2 });
  return async (params, on, signal) => {
    const stream = client.beta.messages.stream(params, { signal });
    let usage: BetaUsage | null = null;
    stream.on('streamEvent', (event) => {
      if (event.type === 'message_start') {
        usage = { ...event.message.usage };
        on.onUsage?.(usage);
        return;
      }
      if (event.type === 'message_delta' && usage) {
        // Counts in message_delta are totals so far; missing ones keep their earlier value.
        const delta = Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v !== null && v !== undefined));
        usage = { ...usage, ...delta } as BetaUsage;
        on.onUsage?.(usage);
        return;
      }
      if (event.type !== 'content_block_start') return;
      const block = event.content_block;
      if (block.type === 'text') on.onBlock('text', {});
      else if (block.type === 'thinking') on.onBlock('progress', {});
      else if (block.type === 'tool_use') on.onBlock('tool', { id: block.id, name: block.name });
    });
    stream.on('text', (delta) => on.onText(delta));
    stream.on('thinking', (delta) => on.onThinking(delta));
    return stream.finalMessage();
  };
}

/** Checks a key without spending: reading a model's description needs a valid key. */
export async function checkApiKey(apiKey: string, model: string): Promise<{ ok: true } | { ok: false; reason: 'rejected' | 'unreachable' | 'other'; message: string }> {
  try {
    await new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000 }).models.retrieve(model);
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

export interface ToolBox {
  tools: BetaTool[];
  call(name: string, input: unknown): Promise<{ text: string; isError: boolean }>;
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
    async call(name, input) {
      // The MCP server checks the input against the tool's schema before running it.
      const result = await client.callTool({ name, arguments: (input ?? {}) as Record<string, unknown> });
      const text = (result.content as { type: string; text?: string }[])
        .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`))
        .join('\n');
      return { text, isError: Boolean(result.isError) };
    },
    async close() {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

function clip(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n[Cut: ${text.length - MAX_TOOL_RESULT_CHARS} more characters. Ask for fewer rows or columns.]`;
}

// ---------------------------------------------------------------- the loop

export interface TurnDeps {
  services: McpServices;
  who: Principal;
  conversations: Conversations;
  model: ModelCall;
  /** Opens the tools; tests may pass their own. */
  toolBox?: (services: McpServices, who: Principal) => Promise<ToolBox>;
}

export interface TurnInput {
  conversation: ConversationRow;
  text: string;
  /** A context message for this turn, when it differs from the last one sent. */
  context?: string | undefined;
  /** The creation wizard's step; a conversation of the wizard builds by default. */
  phase?: WizardPhase | undefined;
  /** Files attached to the message, already stored in the conversation. */
  files?: string[] | undefined;
}

const DASHBOARD_TOOLS = new Set(['save_dashboard', 'edit_dashboard_block', 'replace_in_dashboard']);

/**
 * Cached for an hour: people read an answer and think before writing again,
 * and a 5-minute cache would expire between turns and be written again in full.
 */
const CACHE = { type: 'ephemeral', ttl: '1h' } as const;

/** The request for one model call. Everything before `messages` is the same on every call. */
export function buildRequest(model: AiModel, tools: BetaTool[], messages: BetaMessageParam[], system = CHAT_SYSTEM_PROMPT): BetaMessageStreamParams {
  const fallbacks = AI_MODELS[model].fallbacks;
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
    betas: [BETAS.updates, BETAS.binding, ...(fallbacks ? [BETAS.fallback] : [])],
    ...(fallbacks ? { fallbacks: 'default' as const } : {}),
  };
}

function apiErrorEvent(err: unknown): Extract<ChatEvent, { type: 'error' }> {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return { type: 'error', code: 'ai.key_rejected', message: "The API rejected the organization's key. An organization admin can replace it." };
  }
  if (err instanceof Anthropic.RateLimitError) return { type: 'error', code: 'ai.rate_limited', message: 'The API is limiting requests for this key. Try again in a minute.' };
  if (err instanceof Anthropic.InternalServerError) return { type: 'error', code: 'ai.unavailable', message: 'The API is busy or unavailable. Try again in a minute.' };
  if (err instanceof Anthropic.BadRequestError) {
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
  const model = conv.model as AiModel;
  const turn = (await conversations.lastTurn(conv.id)) + 1;
  emit({ type: 'turn', turn, conversation: conv.id });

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
  const opening = [{ role: 'user', content: [...refs, { type: 'text', text: input.text }] }] as BetaMessageParam[];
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
  const tools = analysis
    ? [...box.tools.filter((t) => ANALYSIS_TOOLS.has(t.name)), SUBMIT_ANALYSIS_TOOL]
    : creating
      ? [...box.tools, SUBMIT_PLAN_TOOL, SUBMIT_PROPOSALS_TOOL]
      : box.tools;
  const systemPrompt = analysis ? ANALYSIS_SYSTEM_PROMPT : creating ? CREATE_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT;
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
  /** A note for the model sent with the next request, stored with the step that answers it. */
  let pendingNote: BetaMessageParam | null = null;
  /** Per dashboard: the version before the assistant's first save in this turn. */
  const firstVersion = new Map<string, number>();
  let messages = [...(await conversations.messages(conv.id)), ...(refs.length ? await conversations.withFiles(conv.id, opening) : opening)];
  /** Tools this turn used and how many times, for the audit log. */
  const toolsUsed = new Map<string, number>();
  let retries = 0;

  try {
    for (let step = 0; ; step++) {
      if (signal.aborted) {
        emit({ type: 'notice', code: 'stopped', message: 'Stopped.' });
        break;
      }
      if (step >= budget.steps) {
        emit({ type: 'notice', code: 'max_steps', message: 'The assistant took too many steps and was stopped. Ask it to continue if needed.' });
        break;
      }
      const elapsed = (Date.now() - started) / 1000;
      if (spent >= budget.usd || elapsed >= budget.seconds) {
        emit({ type: 'notice', code: 'budget', message: "This question used up its budget, so the analysis stopped. Ask a narrower question, or ask it to continue." });
        break;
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
          buildRequest(model, tools, messages, systemPrompt),
          {
            onBlock: (kind, block) => {
              if (kind === 'tool') emit({ type: 'tool', id: block.id ?? '', name: block.name ?? '' });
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
      } catch (err) {
        // A call that was stopped or broke off is still billed for what it used.
        if (partial) {
          const cost = costOf(partial, model);
          spent += cost.usd;
          await recordUsage(services.db, { organizationId: who.organizationId, teamId: who.teamId, userId: who.userId, conversationId: conv.id, model, cost }).catch(
            (e: unknown) => console.error('[ai] could not record usage', e),
          );
        }
        if (signal.aborted) {
          emit({ type: 'notice', code: 'stopped', message: 'Stopped.' });
          break;
        }
        // A broken-off stream or an unreadable tool input: ask again, a few times.
        const transient = !(err instanceof Anthropic.APIError) || err instanceof Anthropic.APIConnectionError;
        if (transient && retries < RETRIES) {
          retries += 1;
          continue;
        }
        emit(apiErrorEvent(err));
        break;
      }

      const cost = costOf(message.usage, model);
      spent += cost.usd;
      await recordUsage(services.db, { organizationId: who.organizationId, teamId: who.teamId, userId: who.userId, conversationId: conv.id, model, cost });
      if (message.content.some((b) => b.type === 'fallback')) {
        emit({ type: 'notice', code: 'fallback', message: 'Another model answered this request after the first one declined it.' });
      }

      if (message.stop_reason === 'refusal') {
        // The partial answer is dropped, and a declined request is not kept in the conversation.
        emit({ type: 'notice', code: 'refusal', message: 'The model declined this request. Try asking in a different way.' });
        break;
      }
      const toolUses = message.content.filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
      if (message.stop_reason === 'max_tokens' && toolUses.length) {
        // A cut-off tool call can look valid; never run it.
        emit({ type: 'notice', code: 'truncated', message: 'The answer was too long and was cut off. Ask for a smaller change.' });
        break;
      }
      // A note sent with this request is stored with the answer to it.
      const noted: BetaMessageParam[] = pendingNote ? [pendingNote] : [];
      pendingNote = null;
      if (message.stop_reason === 'pause_turn') {
        await store([...noted, { role: 'assistant', content: message.content }]);
        messages = [...messages, { role: 'assistant', content: message.content }];
        continue;
      }
      if (!toolUses.length) {
        await store([...noted, { role: 'assistant', content: message.content }]);
        if (message.stop_reason === 'max_tokens') {
          emit({ type: 'notice', code: 'truncated', message: 'The answer was too long and was cut off.' });
        }
        break;
      }

      for (const use of toolUses) toolsUsed.set(use.name, (toolsUsed.get(use.name) ?? 0) + 1);
      // Run every tool the model asked for, then answer them all in one message.
      const results: BetaToolResultBlockParam[] = await Promise.all(
        toolUses.map(async (use) => {
          let out: { text: string; isError: boolean };
          let evidence: string | undefined;
          if (use.name === SUBMIT_ANALYSIS) {
            out = await submit(use.input);
          } else if (analysis && !ANALYSIS_TOOLS.has(use.name)) {
            out = { text: `${use.name} is not available here: the analysis assistant only reads.`, isError: true };
          } else if (creating && (use.name === SUBMIT_PLAN || use.name === SUBMIT_PROPOSALS)) {
            out = await deliver(use.name, use.input);
          } else if (planning && !PLANNING_TOOLS.has(use.name)) {
            out = { text: `${use.name} is not available in the ${phase} step: you only read here. Call ${submitTool} when you are ready.`, isError: true };
          } else {
            try {
              out = await box.call(use.name, use.input);
            } catch (err) {
              out = { text: `The tool failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
            }
            // A query result becomes evidence the answer can cite.
            const data = analysis && !out.isError && EVIDENCE_TOOLS.has(use.name) ? evidenceFrom(out.text) : null;
            if (data) {
              evidence = await conversations.addEvidence(conv.id, turn, use.name, use.input, data);
              out = { text: `Evidence ${evidence}: cite it as ${evidence}.\n${out.text}`, isError: false };
            }
          }
          emit({ type: 'tool_done', id: use.id, ok: !out.isError, ...(evidence ? { evidence } : {}) });
          if (!out.isError && DASHBOARD_TOOLS.has(use.name)) await noteChange(out.text);
          return { type: 'tool_result' as const, tool_use_id: use.id, content: clip(out.text), ...(out.isError ? { is_error: true } : {}) };
        }),
      );
      const stepMessages: BetaMessageParam[] = [
        ...noted,
        { role: 'assistant', content: message.content },
        { role: 'user', content: results },
      ];
      await store(stepMessages);
      messages = [...messages.filter((m) => !noted.includes(m)), ...stepMessages];
      // The answer is delivered: the turn ends without another call.
      if (answered) break;
    }
  } catch (err) {
    emit(apiErrorEvent(err));
  } finally {
    await box.close();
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

  /** Checks the analysis answer against the evidence and shows it. */
  async function submit(raw: unknown): Promise<{ text: string; isError: boolean }> {
    if (!analysis) return { text: 'submit_analysis is only for analyses.', isError: true };
    const parsed = AnalysisAnswerSchema.safeParse(raw);
    if (!parsed.success) return { text: `The answer does not have the expected shape: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, isError: true };
    const problems = answerProblems(parsed.data, await conversations.evidenceColumns(conv.id));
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

  /** A dashboard draft was saved: remember it for undo and tell the web app what changed. */
  async function noteChange(resultText: string) {
    let saved: { name?: unknown; version?: unknown; status?: unknown };
    try {
      saved = JSON.parse(resultText) as typeof saved;
    } catch {
      return;
    }
    if (typeof saved.name !== 'string' || typeof saved.version !== 'number' || saved.status === 'unchanged') return;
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
  }
}
