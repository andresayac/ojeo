/**
 * The part of Markdown the assistant writes and team guides use: paragraphs,
 * headings of six levels, lists (nested, numbered from any number), tables,
 * fenced code blocks, block quotes, horizontal rules, emphasis, inline code
 * and links. The result is a tree that the web app draws as elements, never
 * as HTML. Each block knows the line it starts on, so a page can go to a line.
 */

export type Align = 'left' | 'right' | 'center' | null;

export type MdBlock =
  | { kind: 'paragraph'; lines: string[]; line: number }
  | { kind: 'heading'; level: number; text: string; line: number }
  | { kind: 'list'; ordered: boolean; start: number; items: MdItem[]; line: number }
  | { kind: 'table'; head: string[]; align: Align[]; rows: string[][]; line: number }
  /** line is the opening fence's; the code starts on the next one. lang is the first word after the fence, or ''. */
  | { kind: 'code'; lang: string; text: string; line: number }
  | { kind: 'quote'; blocks: MdBlock[]; line: number }
  | { kind: 'rule'; line: number };

export interface MdItem {
  text: string;
  children: MdBlock[];
  line: number;
}

export interface MdOptions {
  /** A YAML header between --- lines at the very top is a code block, not a rule and a paragraph. */
  frontMatter?: boolean;
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
/*
 * Every pattern here runs on text the model wrote, line by line, so each one is
 * linear in the length of the line: no two quantifiers can match the same
 * characters. Whatever would need that is done with a loop instead.
 */
const HEADING_START = /^\s{0,3}(#{1,6})[ \t]+(.*)$/;
const RULE_CELL = /^:?-{2,}:?$/;

/** A heading line's level and text ("## Title ##" gives 2 and "Title"), or null when the line is not a heading. */
function headingOf(line: string): { level: number; text: string } | null {
  const m = HEADING_START.exec(line);
  if (!m) return null;
  let text = m[2]!.trimEnd();
  // A closing run of # goes when a space comes before it (or it is all there is).
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  if (end < text.length && (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t')) text = text.slice(0, end).trimEnd();
  return { level: m[1]!.length, text };
}

/** A line that underlines the one above as a heading: === for level 1, --- for level 2. */
const UNDERLINE = /^ {0,3}(=+|-{2,})[ \t]*$/;

/** Up to three spaces, then three or more ` or ~: the start of a fenced code block, with the word after it. */
function fenceOf(line: string): { mark: string; size: number; lang: string } | null {
  let at = 0;
  while (at < 3 && line[at] === ' ') at++;
  const mark = line[at];
  if (mark !== '`' && mark !== '~') return null;
  let end = at;
  while (line[end] === mark) end++;
  if (end - at < 3) return null;
  const info = line.slice(end).trim();
  // A backtick fence's words never hold a backtick (that line is inline code).
  if (mark === '`' && info.includes('`')) return null;
  return { mark, size: end - at, lang: info.split(/\s/)[0] ?? '' };
}

/** Whether a line closes a fence: the same mark, at least as many, and nothing after them. */
function closesFence(line: string, fence: { mark: string; size: number }): boolean {
  const s = line.trim();
  if (s.length < fence.size || line.length - line.trimStart().length > 3) return false;
  for (const ch of s) if (ch !== fence.mark) return false;
  return true;
}

/** Three or more -, * or _ (the same one), maybe with spaces between: a horizontal rule. */
function isRule(line: string): boolean {
  const s = line.trim();
  const mark = s[0];
  if (mark !== '-' && mark !== '*' && mark !== '_') return false;
  let count = 0;
  for (const ch of s) {
    if (ch === mark) count++;
    else if (ch !== ' ' && ch !== '\t') return false;
  }
  return count >= 3;
}

/** A line of a block quote: up to three spaces, then ">". */
const isQuote = (line: string) => line.trimStart().startsWith('>') && line.length - line.trimStart().length <= 3;

/** A quote line without its ">" and the one space after it. */
function unquote(line: string): string {
  const s = line.trimStart().slice(1);
  return s.startsWith(' ') ? s.slice(1) : s;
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

/** Removes up to n columns of indentation (a tab counts four): a fenced block inside a list item keeps its own. */
function dedent(line: string, n: number): string {
  let at = 0;
  let width = 0;
  while (at < line.length && width < n && (line[at] === ' ' || line[at] === '\t')) width += line[at++] === '\t' ? 4 : 1;
  return line.slice(at);
}

/** Whether a line starts a block of its own, ending the paragraph before it. */
function startsBlock(line: string): boolean {
  return Boolean(ITEM.exec(line)) || headingOf(line) !== null || line.trim().startsWith('|') || fenceOf(line) !== null || isQuote(line) || isRule(line);
}

export function parseMarkdown(text: string, options: MdOptions = {}): MdBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (options.frontMatter && lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, j) => j > 0 && l.trim() === '---');
    if (close > 0) {
      const header: MdBlock = { kind: 'code', lang: 'yaml', text: lines.slice(1, close).join('\n'), line: 1 };
      return [header, ...parseLines(lines.slice(close + 1), close + 1)];
    }
  }
  return parseLines(lines, 0);
}

/** The blocks of some lines; offset is the number of lines before the first one, so each block knows its line. */
function parseLines(lines: string[], offset: number): MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = 0;
  const lineNo = (index: number) => index + 1 + offset;

  /** Reads a fenced code block from its opening line at i; its lines lose up to indent spaces. Unclosed, it runs to the end. */
  const readFence = (indent: number): Extract<MdBlock, { kind: 'code' }> => {
    const fence = fenceOf(dedent(lines[i]!, indent))!;
    const start = i;
    const code: string[] = [];
    i++;
    while (i < lines.length && !closesFence(dedent(lines[i]!, indent), fence)) code.push(dedent(lines[i++]!, indent));
    if (i < lines.length) i++;
    return { kind: 'code', lang: fence.lang, text: code.join('\n'), line: lineNo(start) };
  };

  /** Reads a list starting at line i whose items are indented `indent` spaces. */
  const readList = (indent: number): Extract<MdBlock, { kind: 'list' }> => {
    const first = ITEM.exec(lines[i]!)!;
    const ordered = /\d/.test(first[2]!);
    const list: Extract<MdBlock, { kind: 'list' }> = { kind: 'list', ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items: [], line: lineNo(i) };
    /** Whether a blank line came since the item's first line: what follows it is a block of the item, not more of its text. */
    let afterBlank = false;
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
        afterBlank = true;
        continue;
      }
      const m = ITEM.exec(line);
      const lineIndent = indentOf(line);
      if (m && lineIndent === indent) {
        if (/\d/.test(m[2]!) !== ordered) break;
        list.items.push({ text: m[3]!, children: [], line: lineNo(i) });
        afterBlank = false;
        i++;
        continue;
      }
      const item = list.items.at(-1);
      if (!item || lineIndent <= indent) break;
      if (m) item.children.push(readList(lineIndent));
      else if (fenceOf(line.trimStart())) item.children.push(readFence(lineIndent));
      else if (afterBlank || startsBlock(line.trimStart())) {
        // A paragraph after a blank line, or a table, quote or heading inside the item: blocks of
        // their own, read like any others from the item's indented lines.
        const start = i;
        const inner: string[] = [];
        while (i < lines.length && lines[i]!.trim() && indentOf(lines[i]!) > indent) inner.push(lines[i++]!);
        const cut = Math.min(...inner.map(indentOf));
        item.children.push(...parseLines(inner.map((l) => dedent(l, cut)), start + offset));
      } else {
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
    const heading = headingOf(line);
    if (heading !== null) {
      blocks.push({ kind: 'heading', level: heading.level, text: heading.text, line: lineNo(i) });
      i++;
      continue;
    }
    // A line of text on its own, underlined with === or ---, is a heading too.
    const under = UNDERLINE.exec(lines[i + 1] ?? '');
    if (under && !startsBlock(line) && !UNDERLINE.test(line)) {
      blocks.push({ kind: 'heading', level: under[1]![0] === '=' ? 1 : 2, text: line.trim(), line: lineNo(i) });
      i += 2;
      continue;
    }
    if (fenceOf(line)) {
      blocks.push(readFence(indentOf(line)));
      continue;
    }
    if (isQuote(line)) {
      const start = i;
      const inner: string[] = [];
      while (i < lines.length && isQuote(lines[i]!)) inner.push(unquote(lines[i++]!));
      blocks.push({ kind: 'quote', blocks: parseLines(inner, start + offset), line: lineNo(start) });
      continue;
    }
    // Before lists: "- - -" and "* * *" are rules, not items.
    if (isRule(line)) {
      blocks.push({ kind: 'rule', line: lineNo(i) });
      i++;
      continue;
    }
    if (line.trim().startsWith('|') && isTableRule(lines[i + 1] ?? '')) {
      const start = i;
      const head = cells(line);
      const align = cells(lines[i + 1]!).map(alignOf);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().startsWith('|')) rows.push(cells(lines[i++]!));
      blocks.push({ kind: 'table', head, align: numericAlign(align, rows), rows, line: lineNo(start) });
      continue;
    }
    if (ITEM.exec(line)) {
      blocks.push(readList(indentOf(line)));
      continue;
    }
    const start = i;
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!)) {
      para.push(lines[i]!.trim());
      i++;
    }
    if (!para.length) {
      // A line starting with "|" that is not a table: keep it as text.
      para.push(line.trim());
      i++;
    }
    blocks.push({ kind: 'paragraph', lines: para, line: lineNo(start) });
  }
  return blocks;
}

export type MdSpan =
  | { kind: 'text' | 'strong' | 'em' | 'code'; text: string }
  /** [text](href), or ![text](href) for a picture, which is never loaded: only linked to. */
  | { kind: 'link'; text: string; href: string; image?: boolean };

/*
 * Inline marks, earliest first. A link's text holds no brackets, and its
 * address no spaces and parentheses only in pairs, one deep (a Wikipedia page
 * such as Sales_(accounting)): each part stops at the first character that
 * could start the next match, so the scan stays linear.
 */
const INLINE = /(\*\*[^*\n]+?\*\*|__[^_\n]+?__|`[^`\n]+`|!?\[[^[\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+\)|\*(?![\s*])[^*\n]+?(?<!\s)\*|(?<![\w])_(?!\s)[^_\n]+?(?<!\s)_(?![\w]))/g;

/** Bold, italic, inline code and links inside a line. */
export function parseInline(text: string): MdSpan[] {
  const out: MdSpan[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const token = m[0];
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    if (token.startsWith('**') || token.startsWith('__')) out.push({ kind: 'strong', text: token.slice(2, -2) });
    else if (token.startsWith('`')) out.push({ kind: 'code', text: token.slice(1, -1) });
    else if (token.startsWith('[') || token.startsWith('![')) {
      const image = token.startsWith('!');
      const close = token.indexOf('](');
      out.push({ kind: 'link', text: token.slice(image ? 2 : 1, close), href: token.slice(close + 2, -1), ...(image ? { image } : {}) });
    } else out.push({ kind: 'em', text: token.slice(1, -1) });
    last = m.index + token.length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** A link's address when it is a web page (http or https), to open in a new tab; null for anything else (javascript:, data:, mailto:…). */
export function webAddress(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** A span's words without its marks: what an outline or a search shows of a heading. */
export function plainText(text: string): string {
  return parseInline(text)
    .map((s) => s.text)
    .join('');
}
