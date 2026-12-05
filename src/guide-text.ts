/**
 * Reading a guide's text a piece at a time: the outline of a long file, one
 * section of it, a range of lines, the lines that hold some words, and a
 * short index of a guide's files. The assistant pays for every character it
 * reads, so it opens only what a question needs.
 */

/** Text without case or accents, to compare what people type with what guides say: "Sesión" → "sesion". */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

/** A heading's words as compared: folded, without emphasis marks, links or extra spaces. */
function plain(text: string): string {
  return fold(text)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Formats whose "#" lines are headings; in the others (SQL, Python, YAML…) they are comments. */
const MARKDOWN = new Set(['md', 'markdown', 'txt']);

export function isMarkdown(path: string): boolean {
  return MARKDOWN.has(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? '');
}

export interface Heading {
  level: number;
  /** The heading as written, without the # marks. */
  text: string;
  /** 1-based. */
  line: number;
  /** Where its section starts and ends in the text: up to the next heading of the same or a higher level. */
  start: number;
  end: number;
  /** Characters of its section, as read: without the blank lines at its end. */
  size: number;
  /** The headings it sits under, outermost first. */
  parents: string[];
}

const PATHS = new Intl.Collator('en', { numeric: true });
/** File paths in the order people expect: "step-2" before "step-10". */
export const byPath = (a: string, b: string): number => PATHS.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** A line that underlines the one above as a heading: === for level 1, --- for level 2. */
const UNDERLINE = /^ {0,3}(=+|-{2,})[ \t]*$/;
/** A line that is not a heading's text when underlined: a list item, quote, table row or heading. */
const NOT_TEXT = /^\s*(?:[-*+][ \t]|\d+[.)][ \t]|>|\||#)/;

/**
 * The text's Markdown headings, outside code blocks and the YAML header:
 * # to ######, and a line of text on its own underlined with === or ---.
 */
export function headings(text: string): Heading[] {
  const lines = text.split('\n');
  const out: Heading[] = [];
  let offset = 0;
  let i = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, j) => j > 0 && l.trim() === '---');
    if (close > 0) {
      for (; i <= close; i++) offset += lines[i]!.length + 1;
    }
  }
  let fence: string | null = null;
  /** The line before, when it is a line of text on its own that an underline makes a heading. */
  let above: { text: string; line: number; start: number } | null = null;
  const first = i;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      const under = above ? UNDERLINE.exec(line) : null;
      if (open) {
        fence = open[1]!;
        above = null;
      } else if (under && above) {
        out.push({ level: under[1]![0] === '=' ? 1 : 2, text: above.text, line: above.line, start: above.start, end: text.length, size: 0, parents: [] });
        above = null;
      } else {
        const h = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
        if (h && h[2]!.trim()) out.push({ level: h[1]!.length, text: h[2]!.trim(), line: i + 1, start: offset, end: text.length, size: 0, parents: [] });
        const alone = i === first || !lines[i - 1]!.trim();
        above = !h && alone && line.trim() !== '' && !NOT_TEXT.test(line) && !UNDERLINE.test(line) ? { text: line.trim(), line: i + 1, start: offset } : null;
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) fence = null;
    }
    offset += line.length + 1;
  }
  const open: Heading[] = [];
  for (const h of out) {
    while (open.length && open[open.length - 1]!.level >= h.level) open.pop()!.end = h.start;
    h.parents = open.map((p) => p.text);
    open.push(h);
  }
  for (const h of out) h.size = text.slice(h.start, h.end).trimEnd().length;
  return out;
}

/** How a heading is named to tell it apart: its parents and itself, "Leads > Examples". */
export function headingPath(h: Heading): string {
  return [...h.parents, h.text].join(' > ');
}

/** A section number as written: "§10", "10." and "10" are 10; "2.3" stays 2.3. Null when it is not one. */
function sectionNumber(query: string): string | null {
  const m = /^§?\s*(\d+(?:\.\d+)*)\.?$/.exec(query.trim());
  return m ? m[1]! : null;
}

/** The number a heading starts with: "10. Investigating a lead" → 10. */
function leadingNumber(text: string): string | null {
  const m = /^§?\s*(\d+(?:\.\d+)*)\.?(?=[\s):\-–—]|$)/.exec(plain(text));
  return m ? m[1]! : null;
}

/** How well one part of a query names a heading: 3 exactly, 2 a part of it, 1 all its words, 0 not at all. */
function score(part: string, heading: string): number {
  const number = sectionNumber(part);
  if (number !== null) return leadingNumber(heading) === number ? 3 : 0;
  const q = plain(part);
  const t = plain(heading);
  if (!q) return 0;
  if (q === t || q === t.replace(/^§?\s*\d+(?:\.\d+)*\.?\s*/, '')) return 3;
  if (t.includes(q)) return 2;
  return q.split(' ').every((w) => t.includes(w)) ? 1 : 0;
}

/** Whether every part but the last names one of the heading's parents, in order. */
function under(parts: string[], parents: string[]): boolean {
  let at = 0;
  for (const part of parts) {
    while (at < parents.length && score(part, parents[at]!) === 0) at++;
    if (at === parents.length) return false;
    at++;
  }
  return true;
}

function bestMatches(all: Heading[], parts: string[]): Heading[] {
  const last = parts[parts.length - 1]!;
  let best = 0;
  let found: Heading[] = [];
  for (const h of all) {
    const s = score(last, h.text);
    if (s === 0 || s < best || !under(parts.slice(0, -1), h.parents)) continue;
    if (s > best) {
      best = s;
      found = [];
    }
    found.push(h);
  }
  return found;
}

/**
 * The sections a query names: by heading text (case and accents do not
 * matter, a part of it is enough), by its number ("10", "§10", "10."), or as
 * a path "Parent > Child" when a name repeats. The best kind of match wins.
 */
export function findSections(all: Heading[], asked: string): Heading[] {
  // A heading copied from an outline or a list of matches: without its # marks and its size.
  const query = asked.replace(/^\s*#+\s*/, '').replace(/\s*\(\d+ chars\)\s*$/, '');
  const parts = query.split(/\s*[>›]\s*/).filter((p) => p.trim());
  if (!parts.length) return [];
  const found = bestMatches(all, parts);
  // A heading may hold a ">" itself: read the query whole too.
  return found.length || parts.length === 1 ? found : bestMatches(all, [query]);
}

/** Text cut at a line end near max characters; the whole text when it fits. */
export function cutText(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const end = text.lastIndexOf('\n', max);
  return { text: text.slice(0, end > max - 4_000 ? end : max), cut: true };
}

/** Lines first to last (1-based, inclusive); last absent: to the end. */
export function lineRange(text: string, first: number, last?: number): { text: string; first: number; last: number; total: number } {
  const lines = text.split('\n');
  const from = Math.min(Math.max(first, 1), lines.length);
  const to = Math.min(Math.max(last ?? lines.length, from), lines.length);
  return { text: lines.slice(from - 1, to).join('\n'), first: from, last: to, total: lines.length };
}

/** The line a character offset falls on (1-based). */
export function lineAt(text: string, offset: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

const MAX_OUTLINE = 150;

/**
 * A long text's outline: each heading with its level (# marks) and how many
 * characters its section has. Past MAX_OUTLINE headings the deepest levels
 * are left out (reading a section shows its own outline).
 */
export function outline(all: Heading[]): { lines: string[]; partial: boolean } {
  const top = Math.min(...all.map((h) => h.level));
  let shown = all;
  for (let level = 6; shown.length > MAX_OUTLINE && level > top; level--) shown = shown.filter((h) => h.level < level);
  return {
    lines: shown.slice(0, MAX_OUTLINE).map((h) => `${'#'.repeat(h.level)} ${h.text} (${h.size} chars)`),
    partial: shown.length > MAX_OUTLINE || shown.length < all.length,
  };
}

/** A file's name for the index: its first heading, or a comment on its first lines (SQL, scripts). */
export function fileTitle(path: string, text: string): string {
  let title = '';
  if (isMarkdown(path)) title = headings(text.slice(0, 20_000))[0]?.text ?? '';
  else {
    for (const line of text.slice(0, 2_000).split('\n').slice(0, 8)) {
      if (!line.trim() || line.startsWith('#!')) continue;
      const m = /^\s*(?:--+|#+|\/\/+|\/\*+|<!--)\s*(.*?)\s*(?:\*\/|-->)?\s*$/.exec(line);
      title = m?.[1] ?? '';
      break;
    }
  }
  return title.length > 100 ? `${title.slice(0, 99)}…` : title;
}

export interface FileEntry {
  path: string;
  size: number;
  title: string;
}

interface Folder {
  path: string;
  parent: Folder | null;
  files: FileEntry[];
  folders: Map<string, Folder>;
  count: number;
  size: number;
}

/** A folder with more files of its own than this is one line of the index. */
const COLLAPSE_AT = 12;
/** An index longer than this collapses its largest folders too. */
const MAX_INDEX_LINES = 40;

function fileLine(f: FileEntry): string {
  return `${f.path} — ${f.size} chars${f.title ? ` — ${f.title}` : ''}`;
}

function folderLine(d: Folder): string {
  const names = [...d.files.map((f) => f.path.slice(d.path.length)), ...[...d.folders.keys()].map((k) => `${k}/`)].slice(0, 3);
  return `${d.path} — ${d.count} files, ${d.size} chars, e.g. ${names.join(', ')}`;
}

/**
 * The index of a guide's files, or of one folder of them: a line per file
 * (path, size and first heading), with folders of many files collapsed into
 * one line, so a guide of hundreds of files still reads in a few dozen lines.
 */
export function fileIndex(files: FileEntry[], folder = ''): string[] {
  const root: Folder = { path: folder, parent: null, files: [], folders: new Map(), count: 0, size: 0 };
  const all: Folder[] = [];
  for (const f of [...files].sort((a, b) => byPath(a.path, b.path))) {
    if (!f.path.startsWith(folder)) continue;
    let at = root;
    at.count++;
    at.size += f.size;
    for (const part of f.path.slice(folder.length).split('/').slice(0, -1)) {
      let next = at.folders.get(part);
      if (!next) {
        next = { path: `${at.path}${part}/`, parent: at, files: [], folders: new Map(), count: 0, size: 0 };
        at.folders.set(part, next);
        all.push(next);
      }
      at = next;
      at.count++;
      at.size += f.size;
    }
    at.files.push(f);
  }
  // The folder asked for is always listed; any folder inside it with many files of its own is one line.
  const collapsed = new Set(all.filter((d) => d.files.length > COLLAPSE_AT));
  const lineCount = (d: Folder): number =>
    collapsed.has(d) ? 1 : d.files.length + [...d.folders.values()].reduce((n, sub) => n + lineCount(sub), 0);
  const shown = (d: Folder) => {
    for (let p = d.parent; p; p = p.parent) if (collapsed.has(p)) return false;
    return true;
  };
  // Still too long: the shown folder that takes the most lines becomes one line, until it fits.
  while (lineCount(root) > MAX_INDEX_LINES) {
    const open = all.filter((d) => !collapsed.has(d) && shown(d) && lineCount(d) > 1);
    if (!open.length) break;
    collapsed.add(open.reduce((a, b) => (lineCount(b) > lineCount(a) ? b : a)));
  }
  const lines: string[] = [];
  const render = (d: Folder) => {
    if (collapsed.has(d)) {
      lines.push(folderLine(d));
      return;
    }
    for (const f of d.files) lines.push(fileLine(f));
    for (const sub of d.folders.values()) render(sub);
  };
  render(root);
  return lines;
}

/** A run of characters a path can hold: letters, digits, dot, underscore, hyphen and slash. */
const PATH_LIKE = /[\p{L}\p{N}_./-]+/gu;

/**
 * Every way a text could name a file or folder: each run of path characters
 * it holds, and each run's tails after a slash ("references/rules.md" names
 * "rules.md" too). A leading "./" or "../" and a trailing full stop are not
 * part of the name.
 */
function namesIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const [run] of text.matchAll(PATH_LIKE)) {
    let name = run;
    while (name.startsWith('./') || name.startsWith('../') || name.startsWith('/')) name = name.slice(name.indexOf('/') + 1);
    while (name.endsWith('.')) name = name.slice(0, -1);
    if (!name) continue;
    names.add(name);
    for (let at = name.indexOf('/'); at !== -1 && at < name.length - 1; at = name.indexOf('/', at + 1)) names.add(name.slice(at + 1));
  }
  return names;
}

/**
 * The ways a file can be named: its path, its file name, or the folder it is
 * in (a folder of column notes is named once, not file by file), written
 * with its final slash ("columns/", "model/columns/"), or without it when it
 * has more than one part ("model/columns"). A one-part folder needs its
 * slash: "sql" alone is more often a word than the folder. A folder further
 * up does not count: "references/" says little about what is deep inside it.
 */
function namesOf(path: string): string[] {
  const parts = path.split('/');
  const end = parts.length - 1;
  const out = [path, parts[end]!];
  for (let start = 0; start < end; start++) {
    const folder = parts.slice(start, end).join('/');
    out.push(`${folder}/`);
    if (end - start > 1) out.push(folder);
  }
  return out;
}

/**
 * The files of a guide that its instructions or another of its files name:
 * by path, by file name, or by the folder they are in. A file naming itself
 * does not count. For the administration, to point at the files nothing
 * leads the assistant to, likely left over. One pass over each text.
 */
export function mentionedFiles(instructions: string, files: { path: string; body: string }[]): Set<string> {
  const texts = [instructions, ...files.map((f) => f.body)].map(namesIn);
  const out = new Set<string>();
  files.forEach((f, i) => {
    const names = namesOf(f.path);
    // Text 0 is the instructions; file i is text i + 1.
    if (texts.some((inText, t) => t !== i + 1 && names.some((n) => inText.has(n)))) out.add(f.path);
  });
  return out;
}

/** A long line cut around where the words were found. */
function around(line: string, at: number, max = 160): string {
  const text = line.trim();
  if (text.length <= max) return text;
  const from = Math.max(0, Math.min(at - (line.length - line.trimStart().length) - 40, text.length - max));
  return `${from > 0 ? '…' : ''}${text.slice(from, from + max)}${from + max < text.length ? '…' : ''}`;
}

/**
 * The lines of a text that hold every word (folded), with the nearest heading
 * above each. Counts them all and keeps the first few.
 */
export function findLines(text: string, words: string[], markdown: boolean, keep: number) {
  const marks = markdown ? headings(text) : [];
  const first: { line: number; heading?: string; text: string }[] = [];
  let count = 0;
  let h = -1;
  text.split('\n').forEach((line, i) => {
    const folded = fold(line);
    if (!words.every((w) => folded.includes(w))) return;
    count++;
    if (first.length >= keep) return;
    while (h + 1 < marks.length && marks[h + 1]!.line <= i + 1) h++;
    const heading = h >= 0 ? marks[h]!.text : undefined;
    first.push({ line: i + 1, ...(heading ? { heading } : {}), text: around(line, folded.indexOf(words[0]!)) });
  });
  return { count, first };
}

/** Letters written with an accent, by the letter they fold to: a → àáâãäåā…, n → ñ… */
const ACCENTED = (() => {
  const by = new Map<string, string>();
  for (let code = 0xc0; code <= 0x17f; code++) {
    const ch = String.fromCharCode(code);
    const base = fold(ch);
    if (/^[a-z]$/.test(base)) by.set(base, (by.get(base) ?? '') + ch);
  }
  return by;
})();

/**
 * A PostgreSQL regular expression (for ~*) that finds a folded word written
 * with or without accents, in any case, to pick the files worth reading.
 */
export function accentPattern(word: string): string {
  let out = '';
  for (const ch of word) {
    const accented = ACCENTED.get(ch);
    if (accented) out += `[${ch}${accented}]`;
    else if (/[\\^$.|?*+()[\]{}]/.test(ch)) out += `\\${ch}`;
    // ~* ignores the case of ASCII letters only, whatever the database's locale.
    else if (ch > '\u007f' && ch.toUpperCase().length === 1 && ch !== ch.toUpperCase()) out += `[${ch}${ch.toUpperCase()}]`;
    else out += ch;
  }
  return out;
}
