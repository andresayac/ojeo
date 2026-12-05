import { parseDocument } from 'htmlparser2';
import { isTag, type ChildNode, type Element } from 'domhandler';
import { EACH } from '../shared/template.js';

/**
 * Numbers every element of a page, so a person can select something in the
 * drawn dashboard and the platform knows which piece of the page it came
 * from. The number goes in each start tag of the copy sent to the frame
 * (data-pt-node); the stored page never has it.
 */

export const NODE_ATTRIBUTE = 'data-pt-node';

interface Numbered {
  element: Element;
  /** The top-level block it belongs to. */
  block: Element | null;
}

/** Every element in document order, with its block. Without recursion, so a deeply nested page cannot overflow the stack. */
function numbered(html: string): Numbered[] {
  const dom = parseDocument(html, { withStartIndices: true, withEndIndices: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  const out: Numbered[] = [];
  const stack: { nodes: ChildNode[]; i: number; block: Element | null }[] = [{ nodes: dom.children, i: 0, block: null }];
  while (stack.length) {
    const top = stack.at(-1)!;
    const node = top.nodes[top.i++];
    if (!node) {
      stack.pop();
      continue;
    }
    if (!isTag(node)) continue;
    const own = top.block ?? (node.name === 'section' && node.attribs['data-block'] !== undefined ? node : null);
    out.push({ element: node, block: own });
    if (node.children.length) stack.push({ nodes: node.children, i: 0, block: own });
  }
  return out;
}

/** The page with data-pt-node="n" in every start tag, n counted in document order from 0. Built in one pass. */
export function numberNodes(html: string): string {
  const parts: string[] = [];
  let from = 0;
  numbered(html).forEach(({ element }, n) => {
    if (element.startIndex === null) return;
    // Right after "<tagname", whatever the case it was written in.
    const at = element.startIndex + 1 + element.name.length;
    if (html.slice(element.startIndex + 1, at).toLowerCase() !== element.name) return;
    // Start tags come in document order, so each insertion point is after the previous one.
    parts.push(html.slice(from, at), ` ${NODE_ATTRIBUTE}="${n}"`);
    from = at;
  });
  parts.push(html.slice(from));
  return parts.join('');
}

export interface NodeInfo {
  node: number;
  tag: string;
  /** Name of the block the element is in. */
  block: string;
  /** The element exactly as written in the page. */
  source: string;
  /** Loops around it, outermost first: "r in sales" means variable r over data source sales. */
  loops: { variable: string; source: string }[];
  /** For a component: its attributes. */
  attributes: Record<string, string>;
}

/** Element number n, when it is inside a block; null otherwise. */
export function elementAt(html: string, n: number): Element | null {
  if (!Number.isInteger(n) || n < 0) return null;
  const found = numbered(html)[n];
  return found?.block ? found.element : null;
}

/** What element number n is, or null when the page has no such element in a block. */
export function nodeInfo(html: string, n: number): NodeInfo | null {
  if (!Number.isInteger(n) || n < 0) return null;
  const found = numbered(html)[n];
  const element = found?.element;
  const block = found?.block;
  const start = element?.startIndex;
  const end = element?.endIndex;
  if (!element || !block || start === null || start === undefined || end === null || end === undefined) return null;
  const loops: NodeInfo['loops'] = [];
  for (let e: Element | null = element; e; e = e.parent && isTag(e.parent) ? e.parent : null) {
    const m = EACH.exec(e.attribs['data-each'] ?? '');
    if (m) loops.unshift({ variable: m[1]!, source: m[2]! });
    if (e === block) break;
  }
  return {
    node: n,
    tag: element.name,
    block: (block.attribs['data-block'] ?? '').trim(),
    source: html.slice(start, end + 1),
    loops,
    attributes: element.name.startsWith('pt-') ? { ...element.attribs } : {},
  };
}
