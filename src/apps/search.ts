import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaTool,
  BetaToolSearchToolBm25_20251119,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { AiProvider } from '../ai/settings.js';
import type { AppTools } from './toolbox.js';

/**
 * The assistant loads only the application tools it needs (MCP-8). A team
 * with many tools enabled would send every definition with every call: they
 * fill the context, cost on each step and make the right tool harder to
 * pick. Past a size, the applications' tools go to the API deferred: the
 * model sees a short list of the applications and their tools in the system
 * prompt, searches with the API's tool search, and only the tools it finds
 * are loaded, for the rest of the conversation. The platform's own tools stay
 * loaded. Another provider's model has no tool search: it gets every tool.
 */

/** A tool of a model call: one the platform runs, or the API's tool search. */
export type ModelTool = BetaTool | BetaToolSearchToolBm25_20251119;

export const TOOL_SEARCH_NAME = 'tool_search_tool_bm25';
export const TOOL_SEARCH: BetaToolSearchToolBm25_20251119 = { type: 'tool_search_tool_bm25_20251119', name: TOOL_SEARCH_NAME };

/**
 * When deferring pays: from this many tools (the model picks less well among
 * many), or from definitions this long (about 10,000 tokens; below that the
 * search costs more than it saves).
 */
export const DEFER_FROM = { tools: 15, chars: 40_000 } as const;
/** The list of tools in the system prompt stays short: past this, the rest is counted. */
const CATALOG_CHARS = 4_000;

export interface AppCatalogEntry {
  app: string;
  description: string;
  /** The tool names, as the application gives them. */
  tools: string[];
}

/** Whether these tools are worth loading only when needed. */
export function worthDeferring(tools: readonly BetaTool[]): boolean {
  return tools.length >= DEFER_FROM.tools || JSON.stringify(tools).length >= DEFER_FROM.chars;
}

/** The conversation already searched for tools: it keeps searching, so what it found stays valid and cached. */
export function searchedBefore(messages: readonly BetaMessageParam[]): boolean {
  return messages.some(
    (m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'server_tool_use' && b.name === TOOL_SEARCH_NAME),
  );
}

/** What the system prompt says about the applications whose tools are searched for. */
export function catalogNote(catalog: readonly AppCatalogEntry[]): string {
  const lines: string[] = [];
  let used = 0;
  let left = 0;
  for (const entry of catalog) {
    const head = `- ${entry.app}${entry.description ? ` (${entry.description.replace(/\s+/g, ' ').slice(0, 200)})` : ''}: `;
    const names: string[] = [];
    for (const name of entry.tools) {
      if (used + head.length + name.length + 2 > CATALOG_CHARS) {
        left += 1;
        continue;
      }
      names.push(name);
      used += name.length + 2;
    }
    if (names.length) {
      lines.push(`${head}${names.join(', ')}`);
      used += head.length;
    }
  }
  return [
    "## The team's applications",
    `The tools of the team's applications are not loaded until you need one. Find them with ${TOOL_SEARCH_NAME}: search in plain words for what you need, with the application's name (for example "crm customer contracts"); the tools it finds are loaded and you call them like any other, in this conversation from then on. Search before saying an application cannot do something. Applications and their tools:`,
    ...lines,
    ...(left ? [`- and ${left} more tools: search for them.`] : []),
  ].join('\n');
}

/**
 * The applications' tools for one model call: as they are, or deferred
 * behind the tool search with the note for the system prompt.
 */
export function appToolsFor(
  apps: Pick<AppTools, 'tools' | 'catalog'>,
  { provider, history }: { provider: AiProvider | undefined; history: readonly BetaMessageParam[] },
): { tools: ModelTool[]; note: string | null } {
  if (provider === 'openai' || !apps.tools.length) return { tools: apps.tools, note: null };
  if (!worthDeferring(apps.tools) && !searchedBefore(history)) return { tools: apps.tools, note: null };
  return { tools: [TOOL_SEARCH, ...apps.tools.map((t) => ({ ...t, defer_loading: true }))], note: catalogNote(apps.catalog) };
}

/**
 * The conversation as this call's tools can take it. The API refuses a found
 * tool that is not among the call's tools (a lead turned it off since), and a
 * search without the search tool (the organization moved to another provider):
 * those are left out of what is sent; what is stored stays as it was. Returns
 * the same array when nothing had to change.
 */
export function fitToTools(messages: BetaMessageParam[], tools: readonly { name: string }[]): BetaMessageParam[] {
  const names = new Set(tools.map((t) => t.name));
  const searching = names.has(TOOL_SEARCH_NAME);
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
    let touched = false;
    const blocks: BetaContentBlockParam[] = [];
    for (const b of m.content) {
      if (b.type === 'server_tool_use' && b.name === TOOL_SEARCH_NAME && !searching) {
        touched = true;
        continue;
      }
      if (b.type === 'tool_search_tool_result') {
        if (!searching) {
          touched = true;
          continue;
        }
        const found = b.content;
        if (found.type === 'tool_search_tool_search_result' && found.tool_references.some((r) => !names.has(r.tool_name))) {
          touched = true;
          blocks.push({ ...b, content: { ...found, tool_references: found.tool_references.filter((r) => names.has(r.tool_name)) } });
          continue;
        }
      }
      blocks.push(b);
    }
    if (!touched) return m;
    changed = true;
    // An answer that was only a search still says it searched, so the conversation keeps its turns.
    if (!blocks.some((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')) blocks.push({ type: 'text', text: "(Searched the applications' tools.)" });
    return { ...m, content: blocks };
  });
  return changed ? out : messages;
}
