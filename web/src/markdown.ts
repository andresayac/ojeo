/**
 * The small part of Markdown the assistant writes: paragraphs, headings,
 * lists (nested, numbered from any number) and tables. The result is a tree
 * that the web app draws as elements, never as HTML.
 */

export type Align = 'left' | 'right' | 'center' | null;

export type MdBlock =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'heading'; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: MdItem[] }
  | { kind: 'table'; head: string[]; align: Align[]; rows: string[][] };

export interface MdItem {
  text: string;
  children: MdBlock[];
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
/*
 * Every pattern here runs on text the model wrote, line by line, so each one is
 * linear in the length of the line: no two quantifiers can match the same
 * characters. Whatever would need that is done with a loop instead.
 */
const HEADING_START = /^\s{0,3}#{1,6}[ \t]+(.*)$/;
const RULE_CELL = /^:?-{2,}:?$/;

/** The text of a heading line ("## Title ##" gives "Title"), or null when the line is not a heading. */
function headingText(line: string): string | null {
  const m = HEADING_START.exec(line);
  if (!m) return null;
  let text = m[1]!.trimEnd();
  // A closing run of # goes when a space comes before it (or it is all there is).
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  if (end < text.length && (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t')) text = text.slice(0, end).trimEnd();
  return text;
}

/** The line under a table's head: cells of dashes, each maybe with a colon at either end. */
function isTableRule(line: string): boolean {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  if (!s) return false;
  return s.split('|').every((cell) => RULE_CELL.test(cell.trim()));
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function alignOf(rule: string): Align {
  const r = rule.trim();
  if (r.startsWith(':') && r.endsWith(':')) return 'center';
  if (r.endsWith(':')) return 'right';
  if (r.startsWith(':')) return 'left';
  return null;
}

/** The core of a number cell once the emphasis and spaces around it are gone: signed, maybe with % or a currency. */
const NUMBER = /^[-+−]?[$€£]?\s?\d[\d.,\s]*(?:%|€|\$|US\$|£|[kKMB])?$/;
const EDGE = /[*_\s]/;

/** A cell with only a number, maybe bold, signed, or with % or a currency. */
function isNumber(cell: string): boolean {
  let start = 0;
  let end = cell.length;
  while (start < end && EDGE.test(cell[start]!)) start++;
  while (end > start && EDGE.test(cell[end - 1]!)) end--;
  return NUMBER.test(cell.slice(start, end));
}

/** Columns without an alignment whose cells are all numbers are aligned right. */
function numericAlign(align: Align[], rows: string[][]): Align[] {
  return align.map((a, j) => {
    if (a) return a;
    const values = rows.map((r) => (r[j] ?? '').trim()).filter(Boolean);
    return values.length > 0 && values.every(isNumber) ? 'right' : null;
  });
}

const indentOf = (line: string) => (/^\s*/.exec(line)?.[0] ?? '').replace(/\t/g, '    ').length;

export function parseMarkdown(text: string): MdBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  /** Reads a list starting at line i whose items are indented `indent` spaces. */
  const readList = (indent: number): Extract<MdBlock, { kind: 'list' }> => {
    const first = ITEM.exec(lines[i]!)!;
    const ordered = /\d/.test(first[2]!);
    const list: Extract<MdBlock, { kind: 'list' }> = { kind: 'list', ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items: [] };
    while (i < lines.length) {
      const line = lines[i]!;
      if (!line.trim()) {
        // A blank line keeps the list going when more of it follows.
        let j = i + 1;
        while (j < lines.length && !lines[j]!.trim()) j++;
        const next = lines[j];
        if (next === undefined) break;
        const m = ITEM.exec(next);
        const sameList = m && indentOf(next) === indent && /\d/.test(m[2]!) === ordered;
        if (!sameList && !(indentOf(next) > indent)) break;
        i = j;
        continue;
      }
      const m = ITEM.exec(line);
      const lineIndent = indentOf(line);
      if (m && lineIndent === indent) {
        if (/\d/.test(m[2]!) !== ordered) break;
        list.items.push({ text: m[3]!, children: [] });
        i++;
        continue;
      }
      const item = list.items.at(-1);
      if (!item || lineIndent <= indent) break;
      if (m) item.children.push(readList(lineIndent));
      else {
        item.text += `\n${line.trim()}`;
        i++;
      }
    }
    return list;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = headingText(line);
    if (heading !== null) {
      blocks.push({ kind: 'heading', text: heading });
      i++;
      continue;
    }
    if (line.trim().startsWith('|') && isTableRule(lines[i + 1] ?? '')) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map(alignOf);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().startsWith('|')) rows.push(cells(lines[i++]!));
      blocks.push({ kind: 'table', head, align: numericAlign(align, rows), rows });
      continue;
    }
    if (ITEM.exec(line)) {
      blocks.push(readList(indentOf(line)));
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !ITEM.exec(lines[i]!) && headingText(lines[i]!) === null && !lines[i]!.trim().startsWith('|')) {
      para.push(lines[i]!.trim());
      i++;
    }
    if (!para.length) {
      // A line starting with "|" that is not a table: keep it as text.
      para.push(line.trim());
      i++;
    }
    blocks.push({ kind: 'paragraph', lines: para });
  }
  return blocks;
}

export type MdSpan = { kind: 'text' | 'strong' | 'em' | 'code'; text: string };

/** Bold, italic and inline code inside a line. */
export function parseInline(text: string): MdSpan[] {
  const out: MdSpan[] = [];
  const re = /(\*\*[^*\n]+?\*\*|__[^_\n]+?__|`[^`\n]+`|\*(?![\s*])[^*\n]+?(?<!\s)\*|(?<![\w])_(?!\s)[^_\n]+?(?<!\s)_(?![\w]))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const token = m[0];
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    if (token.startsWith('**') || token.startsWith('__')) out.push({ kind: 'strong', text: token.slice(2, -2) });
    else if (token.startsWith('`')) out.push({ kind: 'code', text: token.slice(1, -1) });
    else out.push({ kind: 'em', text: token.slice(1, -1) });
    last = m.index + token.length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}
