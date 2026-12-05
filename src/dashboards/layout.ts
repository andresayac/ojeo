import { parseDocument } from 'htmlparser2';
import { isTag, isText, type ChildNode, type Element } from 'domhandler';
import { WIDTHS } from '../shared/template.js';

/**
 * The shape of a page, for a template's picture in the gallery: its blocks in
 * order, with their width and what each one mostly shows. Read from the markup
 * alone: no data, no text from data, so it can be shown to anyone the template
 * is offered to, in this team or another.
 */

export type LayoutKind = 'figures' | 'chart' | 'table' | 'text';

export interface LayoutBlock {
  label: string;
  width: keyof typeof WIDTHS;
  kind: LayoutKind;
}

/** At most this many blocks are drawn: a template's picture is a thumbnail. */
const MAX_BLOCKS = 24;

const FIGURE_TAGS = /^pt-(kpi|figure|progress|gauge|stat)/;
const TABLE_TAGS = /^pt-(table|pivot|list|cards)/;

/** What an element shows, if it says: a component's kind, a table, a row of key figures. */
function kindOfElement(el: Element): LayoutKind | null {
  const tag = el.name;
  const classes = ` ${el.attribs['class'] ?? ''} `;
  if (FIGURE_TAGS.test(tag) || classes.includes(' kpis ') || classes.includes(' kpi ')) return 'figures';
  if (TABLE_TAGS.test(tag) || tag === 'table') return 'table';
  if (tag.startsWith('pt-')) return 'chart';
  return null;
}

/** The first thing in a block that says what it shows, in document order; text otherwise. */
function kindOf(block: Element): LayoutKind {
  const stack: ChildNode[] = [...block.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!isTag(node)) continue;
    const kind = kindOfElement(node);
    if (kind) return kind;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return 'text';
}

/** A heading's words, without the values bindings put in them. */
function textOf(el: Element): string {
  const parts: string[] = [];
  const stack: ChildNode[] = [el];
  while (stack.length) {
    const node = stack.pop()!;
    if (isText(node)) parts.push(node.data);
    else if (isTag(node)) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return parts.join('').replace(/\{\{[^}]*\}\}/g, '').replace(/\s+/g, ' ').trim();
}

function headingOf(block: Element): string {
  const stack: ChildNode[] = [...block.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!isTag(node)) continue;
    if (/^h[1-4]$/.test(node.name)) return textOf(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return '';
}

/** The blocks of a page (of its first tab, when it has tabs), as the gallery draws them. */
export function layoutOf(html: string, tabs?: readonly { id: string }[]): LayoutBlock[] {
  const dom = parseDocument(html, { lowerCaseTags: true, lowerCaseAttributeNames: true });
  const first = tabs?.[0]?.id;
  const out: LayoutBlock[] = [];
  for (const node of dom.children) {
    if (!isTag(node) || node.name !== 'section' || node.attribs['data-block'] === undefined) continue;
    if (first !== undefined && node.attribs['data-tab'] !== first) continue;
    const width = node.attribs['data-width'];
    const name = node.attribs['data-block'].trim();
    out.push({
      label: (headingOf(node) || name).slice(0, 60),
      width: width && Object.hasOwn(WIDTHS, width) ? (width as keyof typeof WIDTHS) : 'full',
      kind: kindOf(node),
    });
    if (out.length === MAX_BLOCKS) break;
  }
  return out;
}
