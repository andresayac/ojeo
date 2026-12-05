import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ModelCall, StreamHandlers } from './agent.js';

/**
 * Models served through the OpenAI chat completions API: OpenAI itself, and
 * the many services and local servers that speak it (Google Gemini, Mistral,
 * DeepSeek, Groq, OpenRouter, Ollama, vLLM, LM Studio…).
 *
 * The assistant's loop speaks Anthropic's Messages format: its requests,
 * stored conversations and tool calls. This model call turns each request
 * into a chat completion and the streamed answer back into a message, so the
 * loop, the tools and the stored conversations stay as they are. What only
 * Claude has (prompt caching, context editing, adaptive thinking, fallback
 * models) is left out of the request. Errors come back as the SDK's own error
 * classes, so the loop retries and explains them the same way.
 */

export interface OpenAiTarget {
  /** The API's base address, up to /v1: https://api.openai.com/v1, http://localhost:11434/v1… */
  baseUrl: string;
  /** Empty for local servers that ask for none. */
  apiKey: string;
}

type ChatContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: { type: 'function'; function: { name: string; description?: string; parameters: unknown } }[];
  tool_choice?: 'auto' | 'required' | 'none' | { type: 'function'; function: { name: string } };
  max_tokens?: number;
  stream: true;
  stream_options: { include_usage: true };
}

/** The words of a block list or a string. */
function textOf(content: string | readonly { type: string; text?: string }[] | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** A document the model gets as text: its words when it is plain text, a note when the API cannot read it (a PDF). */
function documentText(block: Extract<BetaContentBlockParam, { type: 'document' }>): string {
  const title = 'title' in block && block.title ? `${block.title}: ` : '';
  const source = block.source;
  if (source.type === 'text') return `${title}${source.data}`;
  if (source.type === 'content') return `${title}${textOf(typeof source.content === 'string' ? source.content : (source.content as { type: string; text?: string }[]))}`;
  return `[${title || 'A document '}attached as ${source.type === 'base64' ? source.media_type : 'a file'}: this model cannot read it here. Ask the person for the figures that matter.]`;
}

/** What a tool's result says, as text. */
function toolResultText(block: Extract<BetaContentBlockParam, { type: 'tool_result' }>): string {
  const content = block.content;
  const text = typeof content === 'string' ? content : textOf((content ?? []) as { type: string; text?: string }[]);
  return block.is_error ? `Error: ${text}` : text || '(no output)';
}

/**
 * The request as a chat completion. The person's turns keep their text and
 * images; tool results become tool messages right after the call that asked
 * for them; Claude's reasoning blocks and server-side tools are left out.
 */
export function toChatRequest(params: BetaMessageStreamParams): ChatRequest {
  const messages: ChatMessage[] = [];
  const system = typeof params.system === 'string' ? params.system : textOf(params.system as { type: string; text?: string }[] | undefined);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of params.messages as (BetaMessageParam | { role: 'system'; content: string | { type: string; text?: string }[] })[]) {
    if (m.role === 'system') {
      // The platform's context between a person's message and an answer: it stays a system message.
      messages.push({ role: 'system', content: textOf(m.content) });
      continue;
    }
    const blocks: BetaContentBlockParam[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as BetaContentBlockParam[]);
    if (m.role === 'assistant') {
      let text = '';
      const calls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
      for (const b of blocks) {
        if (b.type === 'text') text += b.text;
        else if (b.type === 'tool_use') calls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
        // A summary of earlier turns (Claude's compaction) carries on as words the model can read.
        else if ((b as { type: string }).type === 'compaction') text += textOf([{ type: 'text', text: String((b as { content?: unknown }).content ?? '') }]);
      }
      messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const b of blocks) if (b.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: toolResultText(b) });
    // A tool message holds text only: the pictures a tool took (view_dashboard) follow it, as images the model reads.
    const pictures = blocks.flatMap((b) =>
      b.type === 'tool_result' && Array.isArray(b.content)
        ? (b.content as BetaContentBlockParam[]).flatMap((p) =>
            p.type === 'image' && p.source.type === 'base64' ? [{ type: 'image_url' as const, image_url: { url: `data:${p.source.media_type};base64,${p.source.data}` } }] : [],
          )
        : [],
    );
    if (pictures.length) messages.push({ role: 'user', content: [{ type: 'text', text: 'The pictures the tool above returned:' }, ...pictures] });
    const parts: ChatContentPart[] = [];
    for (const b of blocks) {
      if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && b.source.type === 'base64') parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      else if (b.type === 'image' && b.source.type === 'url') parts.push({ type: 'image_url', image_url: { url: b.source.url } });
      else if (b.type === 'document') parts.push({ type: 'text', text: documentText(b) });
    }
    if (parts.length) messages.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => (p as { text: string }).text).join('\n\n') : parts });
  }
  const tools = (params.tools ?? [])
    .filter((t): t is Extract<typeof t, { input_schema: unknown }> => 'input_schema' in t && typeof (t as { name?: unknown }).name === 'string')
    .map((t) => ({ type: 'function' as const, function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.input_schema } }));
  const choice = params.tool_choice;
  const toolChoice: ChatRequest['tool_choice'] | undefined = !choice
    ? undefined
    : choice.type === 'any'
      ? 'required'
      : choice.type === 'tool'
        ? { type: 'function', function: { name: choice.name } }
        : choice.type === 'none'
          ? 'none'
          : 'auto';
  return {
    model: params.model,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && toolChoice ? { tool_choice: toolChoice } : {}),
    ...(params.max_tokens ? { max_tokens: params.max_tokens } : {}),
    stream: true,
    stream_options: { include_usage: true },
  };
}

/** The JSON events of a server-sent event stream, until [DONE]. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        if (data === '[DONE]') return;
        try {
          yield JSON.parse(data);
        } catch {
          // A line that is not JSON (a comment, a keep-alive) carries nothing.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

interface ChunkChoice {
  delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] };
  finish_reason?: string | null;
}

interface Chunk {
  id?: string;
  model?: string;
  choices?: ChunkChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null } | null;
  error?: { message?: string; type?: string; code?: string | number };
}

/** Usage in the Messages API's terms: cached input counted apart, as Claude's cache reads are. */
function usageOf(u: NonNullable<Chunk['usage']>): BetaUsage {
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    output_tokens: u.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  } as BetaUsage;
}

const STOP: Record<string, BetaMessage['stop_reason']> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  length: 'max_tokens',
  content_filter: 'refusal',
};

/** An error from the API as the SDK's own class, by its HTTP status, so the loop treats it as it treats Claude's. */
function apiError(status: number, text: string, headers: Headers): Error {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: { message: text.slice(0, 500) } };
  }
  const message = (body as { error?: { message?: string } })?.error?.message ?? text.slice(0, 500);
  return Anthropic.APIError.generate(status, body as object, message, headers);
}

/** Times a request that failed before any answer (busy, limited, unreachable) is sent again. */
const RETRIES = 2;
const retryable = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

/** One streamed chat completion as a message of the Messages API. */
export function openAiCompatibleModel(target: OpenAiTarget, fetcher: typeof fetch = fetch): ModelCall {
  const url = `${target.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  return async (params: BetaMessageStreamParams, on: StreamHandlers, signal: AbortSignal): Promise<BetaMessage> => {
    const request = toChatRequest(params);
    const body = JSON.stringify(request);
    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetcher(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}) },
          body,
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new Anthropic.APIUserAbortError();
        if (attempt < RETRIES) {
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        throw new Anthropic.APIConnectionError({ message: `The model's API could not be reached: ${err instanceof Error ? err.message : String(err)}`, cause: err as Error });
      }
      if (res.ok || !retryable(res.status) || attempt >= RETRIES) break;
      await res.body?.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    if (!res.ok) throw apiError(res.status, await res.text().catch(() => ''), res.headers);
    if (!res.body) throw new Anthropic.APIConnectionError({ message: 'The model answered without a body.' });

    let text = '';
    let reasoning = '';
    const calls = new Map<number, { id: string; name: string; args: string; announced: boolean }>();
    let finish: string | null = null;
    let usage: BetaUsage | null = null;
    let id = '';
    let model = params.model;
    let streamed = 0;
    try {
      for await (const raw of sseData(res.body)) {
        const chunk = raw as Chunk;
        if (chunk.error) throw apiError(500, JSON.stringify({ error: chunk.error }), res.headers);
        if (chunk.id) id = chunk.id;
        if (chunk.model) model = chunk.model;
        if (chunk.usage) {
          usage = usageOf(chunk.usage);
          on.onUsage?.(usage);
        }
        for (const choice of chunk.choices ?? []) {
          const d = choice.delta ?? {};
          const thought = d.reasoning_content ?? d.reasoning;
          if (thought) {
            if (!reasoning) on.onBlock('progress', {});
            reasoning += thought;
            streamed += thought.length;
            on.onThinking(thought);
          }
          if (d.content) {
            if (!text) on.onBlock('text', {});
            text += d.content;
            streamed += d.content.length;
            on.onText(d.content);
          }
          for (const tc of d.tool_calls ?? []) {
            const call = calls.get(tc.index) ?? { id: '', name: '', args: '', announced: false };
            if (tc.id) call.id = tc.id;
            if (tc.function?.name) call.name += tc.function.name;
            if (tc.function?.arguments) {
              call.args += tc.function.arguments;
              streamed += tc.function.arguments.length;
            }
            calls.set(tc.index, call);
            if (!call.announced && call.name) {
              call.announced = true;
              if (!call.id) call.id = `call_${tc.index}_${Date.now().toString(36)}`;
              on.onBlock('tool', { id: call.id, name: call.name });
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      }
    } catch (err) {
      // Stopped or broken off: what streamed is counted, since the final count never came.
      const estimate = { input_tokens: usage?.input_tokens ?? Math.ceil(body.length / 4), output_tokens: Math.max(usage?.output_tokens ?? 0, Math.ceil(streamed / 3)) } as BetaUsage;
      on.onUsage?.(estimate);
      if (signal.aborted) throw new Anthropic.APIUserAbortError();
      if (err instanceof Anthropic.APIError) throw err;
      throw new Anthropic.APIConnectionError({ message: `The model's answer broke off: ${err instanceof Error ? err.message : String(err)}`, cause: err as Error });
    }
    // A server that reports no usage is counted from the characters sent and received, so budgets still hold.
    if (!usage) {
      usage = { input_tokens: Math.ceil(body.length / 4), output_tokens: Math.ceil(streamed / 3), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as BetaUsage;
      on.onUsage?.(usage);
    }
    const content: BetaContentBlock[] = [];
    if (text) content.push({ type: 'text', text, citations: null } as BetaContentBlock);
    for (const call of [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c)) {
      let input: unknown;
      try {
        input = call.args.trim() ? JSON.parse(call.args) : {};
      } catch {
        // Unreadable arguments: the loop asks again, as it does when Claude's tool input breaks.
        throw new Anthropic.AnthropicError(`The model wrote arguments for ${call.name} that are not valid JSON.`);
      }
      content.push({ type: 'tool_use', id: call.id, name: call.name, input } as BetaContentBlock);
    }
    const stop = calls.size && (finish === 'tool_calls' || finish === 'stop' || finish === null) ? 'tool_use' : (STOP[finish ?? 'stop'] ?? 'end_turn');
    return {
      id: id || `msg_${Date.now().toString(36)}`,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage,
      container: null,
      context_management: null,
    } as unknown as BetaMessage;
  };
}

/**
 * Checks an address and key without spending: listing the models needs a
 * valid key on every service that speaks this API.
 */
export async function checkOpenAiKey(target: OpenAiTarget, fetcher: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; reason: 'rejected' | 'unreachable' | 'other'; message: string }> {
  try {
    const res = await fetcher(`${target.baseUrl.replace(/\/+$/, '')}/models`, {
      headers: target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return { ok: true };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'rejected', message: 'The API rejected this key.' };
    return { ok: false, reason: 'other', message: `The API answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}` };
  } catch (err) {
    return { ok: false, reason: 'unreachable', message: `The API could not be reached from this server (${err instanceof Error ? err.message : String(err)}).` };
  }
}
