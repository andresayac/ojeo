import { parseDocument } from 'htmlparser2';
import { isTag, isText, type Element } from 'domhandler';
import { z } from 'zod';
import { UserError } from '../errors.js';
import { DESIGN_SLUG } from '../shared/design.js';
import { ACCENT_NAMES, DENSITIES, PAGE_FORMATS, WIDTHS, type Look } from '../shared/template.js';
import { elementAt, nodeInfo } from './nodes.js';
import { MAX_BLOCK_DESCRIPTION, splitBlocks } from './validate.js';

/**
 * Edits a person makes by touching the dashboard, without AI: type over a
 * text, move, widen, duplicate or remove a block, or set a component's
 * attributes with the controls its manifest describes. Each one is a small
 * change to the page's source, so everything else stays exactly as written.
 */

const WIDTH_NAMES = Object.keys(WIDTHS) as [keyof typeof WIDTHS, ...(keyof typeof WIDTHS)[]];

export const TouchEditSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('text'), node: z.number().int().min(0), text: z.string().max(2_000) }),
  z.object({ op: z.literal('move'), block: z.string().min(1).max(60), target: z.string().min(1).max(60), place: z.enum(['before', 'after']) }),
  z.object({ op: z.literal('width'), block: z.string().min(1).max(60), width: z.enum(WIDTH_NAMES) }),
  z.object({ op: z.literal('duplicate'), block: z.string().min(1).max(60) }),
  z.object({ op: z.literal('remove'), block: z.string().min(1).max(60) }),
  // What a block measures and how to read it, in a sentence or two; empty takes it out.
  z.object({ op: z.literal('describe'), block: z.string().min(1).max(60), text: z.string().max(MAX_BLOCK_DESCRIPTION) }),
  // A rule of the page (data-if shows, data-when styles) switched off or on again: it stays in the page either way.
  z.object({ op: z.literal('rule'), node: z.number().int().min(0), rule: z.enum(['if', 'when']), on: z.boolean() }),
  // The page's format, accent, density and design system; the content stays as it is.
  z.object({
    op: z.literal('look'),
    look: z.object({
      format: z.enum(PAGE_FORMATS).optional(),
      accent: z.enum(ACCENT_NAMES).optional(),
      density: z.enum(DENSITIES).optional(),
      design: z.string().regex(DESIGN_SLUG).optional(),
    }),
  }),
  // The assumptions still to check: a person removes the ones they checked, never adds.
  z.object({ op: z.literal('assumptions'), keep: z.array(z.string().max(300)).max(12) }),
  // A component's attributes set by hand: each one to a value, or taken out (null). Saving checks them against its manifest.
  z.object({
    op: z.literal('attrs'),
    node: z.number().int().min(0),
    attrs: z
      .record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), z.string().max(4_000).nullable())
      .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 40, 'Set 1 to 40 attributes.'),
  }),
]);
export type TouchEdit = z.infer<typeof TouchEditSchema>;
/** The edits that change the page's html. */
export type HtmlTouchEdit = Exclude<TouchEdit, { op: 'look' | 'assumptions' }>;

const LOOK_DEFAULTS: Required<Omit<Look, 'design'>> = { format: 'panel', accent: 'emerald', density: 'comfortable' };

/**
 * A look without its default values, so choosing the default leaves the
 * document as it was. Under a design system, emerald is a choice like any
 * other accent (the system's own is the default), so it stays.
 */
export function lookWithoutDefaults(look: Look, underDesign = false): Look | undefined {
  const out: Look = {};
  for (const key of ['format', 'accent', 'density'] as const) {
    const value = look[key];
    if (value && (value !== LOOK_DEFAULTS[key] || (key === 'accent' && underDesign))) (out as Record<string, string>)[key] = value;
  }
  if (look.design) out.design = look.design;
  return Object.keys(out).length ? out : undefined;
}

/** Elements whose text a person can type over. */
export const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'p', 'span', 'strong', 'em', 'b', 'i', 'small', 'mark', 'li', 'summary', 'figcaption', 'caption', 'th', 'td', 'blockquote']);

function parse(html: string) {
  return parseDocument(html, { withStartIndices: true, withEndIndices: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Where a start tag ends (the index after its ">"), skipping ">" inside quoted values. */
function startTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i + 1;
  }
  throw new UserError('The page has an unfinished tag.');
}

/** The element's start tag again, with one attribute set; the rest of the tag keeps its attributes and order. */
function withAttribute(html: string, element: Element, name: string, value: string): string {
  return withAttributes(html, element, { [name]: value });
}

/** The element's start tag again, with attributes set (a value) or taken out (null); the others keep their order. */
function withAttributes(html: string, element: Element, changes: Record<string, string | null>): string {
  const start = element.startIndex!;
  const end = startTagEnd(html, start);
  const attrs: Record<string, string> = { ...element.attribs };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete attrs[name];
    else attrs[name] = value;
  }
  const tag = `<${element.name}${Object.entries(attrs)
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
    .join('')}>`;
  return html.slice(0, start) + tag + html.slice(end);
}

function blockElement(html: string, name: string): Element {
  const dom = parse(html);
  const found = dom.children.find((n): n is Element => isTag(n) && n.name === 'section' && (n.attribs['data-block'] ?? '').trim() === name);
  if (!found) throw new UserError(`There is no block "${name}" in the latest draft.`, 'not_found', 'dashboard.no_block', { p1: name });
  return found;
}

/** The range of an element's text when a person may type over it; null when its text comes from data or holds other elements. */
export function editableText(html: string, node: number): { start: number; end: number } | null {
  const info = nodeInfo(html, node);
  if (!info || !TEXT_TAGS.has(info.tag) || info.loops.length) return null;
  const dom = parse(html);
  let n = -1;
  let found: Element | null = null;
  const walk = (nodes: Element['children']) => {
    for (const child of nodes) {
      if (found) return;
      if (!isTag(child)) continue;
      n += 1;
      if (n === node) {
        found = child;
        return;
      }
      walk(child.children);
    }
  };
  walk(dom.children);
  const el = found as Element | null;
  if (!el || !el.children.length || !el.children.every(isText)) return null;
  const first = el.children[0]!;
  const last = el.children[el.children.length - 1]!;
  if (first.startIndex === null || last.endIndex === null) return null;
  const text = html.slice(first.startIndex, last.endIndex + 1);
  if (text.includes('{{')) return null;
  return { start: first.startIndex, end: last.endIndex + 1 };
}

/** A block name not used yet: "Sales (copy)", "Sales (copy 2)"… */
function copyName(html: string, name: string, label: string): string {
  const taken = new Set(splitBlocks(html).map((b) => b.name));
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? ` (${label})` : ` (${label} ${i})`;
    const candidate = `${name.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Applies one edit to a page and returns the new page. `copyLabel` names duplicated blocks ("copy", "copia"). */
export function applyTouchEdit(html: string, edit: HtmlTouchEdit, copyLabel: string): string {
  switch (edit.op) {
    case 'text': {
      const range = editableText(html, edit.node);
      if (!range) throw new UserError('This text comes from the data or holds other elements: ask the assistant to change it.', 'invalid', 'dashboard.text_not_editable');
      const text = edit.text.replace(/\s+/g, ' ').trim();
      if (!text) throw new UserError('Write something, or remove the block.', 'invalid', 'dashboard.text_empty');
      return html.slice(0, range.start) + escapeText(text) + html.slice(range.end);
    }
    case 'width': {
      const block = blockElement(html, edit.block);
      return withAttribute(html, block, 'data-width', edit.width);
    }
    case 'remove': {
      const block = blockElement(html, edit.block);
      if (splitBlocks(html).length === 1) throw new UserError('A dashboard needs at least one block.', 'invalid', 'dashboard.last_block');
      return html.slice(0, block.startIndex!) + html.slice(block.endIndex! + 1);
    }
    case 'duplicate': {
      const block = blockElement(html, edit.block);
      const source = html.slice(block.startIndex!, block.endIndex! + 1);
      const copy = parse(source).children.find(isTag)!;
      const renamed = withAttribute(source, copy, 'data-block', copyName(html, edit.block, copyLabel));
      return html.slice(0, block.endIndex! + 1) + '\n' + renamed + html.slice(block.endIndex! + 1);
    }
    case 'describe': {
      const block = blockElement(html, edit.block);
      const text = edit.text.replace(/\s+/g, ' ').trim();
      return withAttributes(html, block, { 'data-description': text || null });
    }
    case 'rule': {
      const element = elementAt(html, edit.node);
      const [from, to] = edit.on ? [`data-${edit.rule}-off`, `data-${edit.rule}`] : [`data-${edit.rule}`, `data-${edit.rule}-off`];
      const condition = element?.attribs[from];
      if (!element || condition === undefined) {
        throw new UserError('That rule is no longer in the draft: it changed since you opened it.', 'invalid', 'dashboard.no_rule');
      }
      return withAttributes(html, element, { [from]: null, [to]: condition });
    }
    case 'attrs': {
      const element = elementAt(html, edit.node);
      if (!element || !element.name.startsWith('pt-')) {
        throw new UserError('Only a component of the page is set this way.', 'invalid', 'dashboard.not_component');
      }
      return withAttributes(html, element, edit.attrs);
    }
    case 'move': {
      if (edit.block === edit.target) return html;
      const block = blockElement(html, edit.block);
      blockElement(html, edit.target);
      const source = html.slice(block.startIndex!, block.endIndex! + 1);
      const without = html.slice(0, block.startIndex!) + html.slice(block.endIndex! + 1);
      const target = blockElement(without, edit.target);
      const at = edit.place === 'before' ? target.startIndex! : target.endIndex! + 1;
      const piece = edit.place === 'before' ? `${source}\n` : `\n${source}`;
      return without.slice(0, at) + piece + without.slice(at);
    }
  }
}
