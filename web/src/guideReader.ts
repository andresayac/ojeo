import { plainText, webAddress, type MdBlock } from './markdown';
import { t, type MessageKey } from './i18n';
import { SKILL_FILE, type GuideReadMode } from '../../src/shared/skill';

/**
 * What the guide reader (Administration › Guides) works out from a guide's
 * files, apart from drawing them: the tree of folders, which words of a
 * document name another file of the guide, the outline of a document, how the
 * assistant reads a file, and where a search found its words in a line.
 */

/** Text without case or accents, as the server compares it: "Sesión" → "sesion". */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

/**
 * Where a guide, or one of its files, opens: the team's administration with
 * the guide in the address, so the browser's back button and a copied link
 * work. A file's slashes stay as they are; the instructions need no file.
 * With unmentioned, the tree starts showing only the files nothing mentions.
 */
export function guideUrl(team: string, guide: string, file?: string | null, options: { unmentioned?: boolean } = {}): string {
  const path = file && file !== SKILL_FILE ? `&file=${encodeURIComponent(file).replace(/%2F/g, '/')}` : '';
  const show = options.unmentioned ? `&${SHOW_PARAM}=${SHOW_UNMENTIONED}` : '';
  return `/admin/t/${team}?tab=guides&guide=${encodeURIComponent(guide)}${path}${show}`;
}

/** The address's word for opening a guide with its tree filtered to the files nothing mentions. */
export const SHOW_PARAM = 'show';
export const SHOW_UNMENTIONED = 'unmentioned';

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// ------------------------------------------------------------------ the tree

export interface TreeFile {
  path: string;
  name: string;
  size: number;
  mentioned: boolean;
}

export interface TreeFolder {
  /** Without a final slash; '' for the guide itself. */
  path: string;
  name: string;
  folders: TreeFolder[];
  files: TreeFile[];
  /** Files in it, at any depth, and their characters. */
  count: number;
  size: number;
}

/** A guide's files as folders: in each, folders first, then files, by name (col-2 before col-10). */
export function buildTree(files: { path: string; size: number; mentioned: boolean }[]): TreeFolder {
  const root: TreeFolder = { path: '', name: '', folders: [], files: [], count: 0, size: 0 };
  const index = new Map<string, TreeFolder>([['', root]]);
  for (const f of files) {
    const parts = f.path.split('/');
    let at = root;
    at.count++;
    at.size += f.size;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/');
      let next = index.get(path);
      if (!next) {
        next = { path, name: parts[i]!, folders: [], files: [], count: 0, size: 0 };
        index.set(path, next);
        at.folders.push(next);
      }
      at = next;
      at.count++;
      at.size += f.size;
    }
    at.files.push({ path: f.path, name: parts[parts.length - 1]!, size: f.size, mentioned: f.mentioned });
  }
  const sort = (d: TreeFolder) => {
    d.folders.sort(byName);
    d.files.sort(byName);
    d.folders.forEach(sort);
  };
  sort(root);
  return root;
}

/** The folders a path is inside, outermost first: "a/b/c.md" → a, a/b. */
export function foldersOf(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** A folder with more files of its own than this starts collapsed: a hundred column notes would bury the rest. */
export const COLLAPSE_AT = 12;

/** The folders open when a guide is opened: those of few files, and those holding the file on screen. */
export function startExpanded(root: TreeFolder, open?: string): Set<string> {
  const out = new Set<string>();
  const walk = (d: TreeFolder) => {
    for (const sub of d.folders) {
      if (sub.files.length <= COLLAPSE_AT) out.add(sub.path);
      walk(sub);
    }
  };
  walk(root);
  if (open) for (const f of foldersOf(open)) out.add(f);
  return out;
}

export type TreeRow =
  | { kind: 'skill'; depth: 0 }
  | { kind: 'folder'; folder: TreeFolder; depth: number; expanded: boolean }
  | { kind: 'file'; file: TreeFile; depth: number };

export interface TreeView {
  expanded: Set<string>;
  /** Words of a file's path, as typed: case and accents do not matter. */
  filter?: string;
  /** Only the files nothing else in the guide mentions. */
  unmentioned?: boolean;
}

/**
 * The rows the tree shows, in order: SKILL.md, then each folder and file
 * under the open folders. While filtering, only the files that pass show,
 * inside their folders, which open by themselves.
 */
export function treeRows(root: TreeFolder, view: TreeView): TreeRow[] {
  const words = fold(view.filter ?? '').trim();
  const filtering = Boolean(words) || Boolean(view.unmentioned);
  const passes = (f: TreeFile) => (!words || fold(f.path).includes(words)) && (!view.unmentioned || !f.mentioned);
  const rows: TreeRow[] = [];
  if (!view.unmentioned && (!words || fold(SKILL_FILE).includes(words))) rows.push({ kind: 'skill', depth: 0 });
  const walk = (d: TreeFolder, depth: number): boolean => {
    let any = false;
    for (const sub of d.folders) {
      const at = rows.length;
      const expanded = filtering || view.expanded.has(sub.path);
      rows.push({ kind: 'folder', folder: sub, depth, expanded });
      const inside = expanded ? walk(sub, depth + 1) : !filtering;
      // A folder with nothing that passes the filter goes, with what was added under it.
      if (filtering && !inside) rows.length = at;
      else any = true;
    }
    for (const f of d.files) {
      if (filtering && !passes(f)) continue;
      rows.push({ kind: 'file', file: f, depth });
      any = true;
    }
    return any;
  };
  walk(root, 0);
  return rows;
}

/** Every file of the tree in the order it shows them, open folders or not. */
export function treeOrder(root: TreeFolder): string[] {
  const out: string[] = [];
  const walk = (d: TreeFolder) => {
    d.folders.forEach(walk);
    for (const f of d.files) out.push(f.path);
  };
  walk(root);
  return out;
}

/** The file to show once one is deleted: the next one in the tree, else the one before it; null for the instructions. */
export function nextAfter(order: string[], deleted: string): string | null {
  const at = order.indexOf(deleted);
  if (at === -1) return order[0] ?? null;
  return order[at + 1] ?? order[at - 1] ?? null;
}

// ------------------------------------------------------- links between files

export interface GuideIndex {
  files: Set<string>;
  /** Every folder, without its final slash. */
  folders: Set<string>;
  /** The paths with each file name, to follow a bare name when only one file has it. */
  names: Map<string, string[]>;
}

export function guideIndex(paths: string[]): GuideIndex {
  const index: GuideIndex = { files: new Set(paths), folders: new Set(), names: new Map() };
  for (const p of paths) {
    for (const f of foldersOf(p)) index.folders.add(f);
    const name = p.split('/').pop()!;
    index.names.set(name, [...(index.names.get(name) ?? []), p]);
  }
  return index;
}

export type GuideTarget = { kind: 'file'; path: string; anchor?: string } | { kind: 'folder'; path: string };

/** a/b/../c → a/c; null when it climbs out of the guide. */
function normalize(parts: string[]): string | null {
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

/**
 * The file or folder of the guide a piece of text names, if any: a path
 * relative to the file it is written in, or to the guide's top folder
 * ("references/rules.md", "../sql/orders.sql", "model/columns/"), maybe with
 * a section after # ("rules.md#refunds"); or a file name that only one file
 * of the guide has. SKILL.md is the guide's instructions.
 */
export function resolveGuidePath(ref: string, from: string, index: GuideIndex): GuideTarget | null {
  const text = ref.trim();
  // Words, commands and addresses are not paths.
  if (!text || text.length > 300 || /\s/.test(text) || /^[a-z][a-z\d+.-]*:/i.test(text) || text.startsWith('//')) return null;
  const hash = text.indexOf('#');
  let path = hash === -1 ? text : text.slice(0, hash);
  const anchor = hash === -1 ? '' : text.slice(hash + 1);
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not valid encoding: read it as written.
  }
  if (!path) return null;
  const folderOnly = path.endsWith('/');
  const here = from.split('/').slice(0, -1);
  const tries = path.startsWith('/') ? [normalize(path.split('/'))] : [normalize([...here, ...path.split('/')]), normalize(path.split('/'))];
  for (const p of tries) {
    if (!p) continue;
    if (!folderOnly && p.toUpperCase() === SKILL_FILE.toUpperCase()) return { kind: 'file', path: SKILL_FILE, ...(anchor ? { anchor } : {}) };
    if (!folderOnly && index.files.has(p)) return { kind: 'file', path: p, ...(anchor ? { anchor } : {}) };
    if (index.folders.has(p)) return { kind: 'folder', path: p };
  }
  const only = !path.includes('/') && !folderOnly ? index.names.get(path) : undefined;
  if (only?.length === 1) return { kind: 'file', path: only[0]!, ...(anchor ? { anchor } : {}) };
  return null;
}

export type LinkTarget = { kind: 'web'; href: string } | { kind: 'anchor'; anchor: string } | GuideTarget;

/**
 * Where a Markdown link goes: a web page (http, https) in a new tab; a
 * section of this document (#…); a file or folder of the guide named by its
 * address or, failing that, by its words. Anything else (javascript:, data:,
 * mailto:, a file the guide does not have) goes nowhere: null.
 */
export function linkTarget(link: { text: string; href: string }, from: string, index: GuideIndex): LinkTarget | null {
  const web = webAddress(link.href);
  if (web) return { kind: 'web', href: web };
  if (link.href.startsWith('#') && link.href.length > 1) return { kind: 'anchor', anchor: link.href.slice(1) };
  return resolveGuidePath(link.href, from, index) ?? resolveGuidePath(plainText(link.text), from, index);
}

// ------------------------------------------------------------------ outline

export interface OutlineEntry {
  /** The heading's element id: gh- and its words in lowercase, unique in the document. */
  id: string;
  level: number;
  text: string;
  line: number;
}

/** A heading's words as an anchor, the way most Markdown sites write it: "3. Returns" → 3-returns. */
export function slug(text: string): string {
  return fold(plainText(text))
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/** The document's headings, in order, with ids that do not repeat ("examples", "examples-2"). */
export function outlineOf(blocks: MdBlock[]): OutlineEntry[] {
  const seen = new Map<string, number>();
  const out: OutlineEntry[] = [];
  for (const b of blocks) {
    if (b.kind !== 'heading') continue;
    const base = slug(b.text) || 'section';
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ id: `gh-${n > 1 ? `${base}-${n}` : base}`, level: b.level, text: plainText(b.text), line: b.line });
  }
  return out;
}

/** The heading an anchor of a link names ("#refunds", "#3-returns", "#sesión"), if the document has it. */
export function findAnchor(outline: OutlineEntry[], anchor: string): OutlineEntry | undefined {
  let words = anchor;
  try {
    words = decodeURIComponent(anchor);
  } catch {
    // As written.
  }
  const wanted = `gh-${slug(words)}`;
  return outline.find((h) => h.id === wanted) ?? outline.find((h) => slug(h.text) === slug(words));
}

/** Headings from this many on are worth an outline beside the document. */
export const OUTLINE_MIN = 3;

// ------------------------------------------------------- what the assistant reads

/** About how many tokens a text costs the assistant: a token is about four characters. Rounded to two figures. */
export function tokensOf(size: number): number {
  const n = size / 4;
  if (n < 100) return Math.max(1, Math.round(n));
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / step) * step;
}

/** One line on what the assistant reads of a file: "≈ 2,300 tokens · the assistant reads it whole". */
export function readingLine(size: number, reads: GuideReadMode | 'instructions', locale: string): string {
  const key = `team.guides.reader.reads.${reads}` as MessageKey;
  return t(key, { tokens: tokensOf(size).toLocaleString(locale) });
}

// ------------------------------------------------------------------- search

export interface Piece {
  text: string;
  hit: boolean;
}

/**
 * A line cut into pieces, those holding a word searched for marked, without
 * regard to case or accents: the page draws each piece as text, never as
 * HTML. The words come folded, as the server looked for them.
 */
export function highlight(text: string, words: string[]): Piece[] {
  const wanted = words.filter(Boolean);
  if (!text || !wanted.length) return [{ text, hit: false }];
  // The folded line, and for each of its characters where it ends in the line as written.
  let folded = '';
  const ends: number[] = [];
  const starts: number[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const f = fold(ch);
    for (let k = 0; k < f.length; k++) {
      starts.push(i);
      ends.push(i + ch.length);
    }
    folded += f;
    i += ch.length;
  }
  const hit = new Uint8Array(text.length);
  for (const w of wanted) {
    for (let at = folded.indexOf(w); at !== -1; at = folded.indexOf(w, at + w.length)) hit.fill(1, starts[at]!, ends[at + w.length - 1]!);
  }
  const out: Piece[] = [];
  for (let i = 0; i < text.length; ) {
    let j = i;
    while (j < text.length && hit[j] === hit[i]) j++;
    out.push({ text: text.slice(i, j), hit: hit[i] === 1 });
    i = j;
  }
  return out;
}

// -------------------------------------------------------------- file formats

/** Files drawn as Markdown; the others (SQL, scripts, data, plain text) show as code with line numbers. */
export function isMarkdownFile(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

const LANGUAGES: Record<string, string> = {
  sql: 'SQL',
  py: 'Python',
  js: 'JavaScript',
  mjs: 'JavaScript',
  ts: 'TypeScript',
  sh: 'Shell',
  r: 'R',
  json: 'JSON',
  jsonl: 'JSON Lines',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  html: 'HTML',
  htm: 'HTML',
  csv: 'CSV',
  tsv: 'TSV',
  txt: 'Text',
  md: 'Markdown',
  markdown: 'Markdown',
};

/** The name of a file's format, from its extension: "SQL", "Python"; '' when unknown. */
export function formatOf(path: string): string {
  return LANGUAGES[/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''] ?? '';
}

/** A number of characters in a few figures, for the tree: 312, 2.3k, 48k, 1.2M. */
export function compactSize(n: number, locale: string): string {
  if (n < 1_000) return n.toLocaleString(locale);
  if (n < 1_000_000) return `${(n / 1_000).toLocaleString(locale, { maximumFractionDigits: n < 10_000 ? 1 : 0 })}k`;
  return `${(n / 1_000_000).toLocaleString(locale, { maximumFractionDigits: 1 })}M`;
}

/** How many lines a text has. */
export function lineCount(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) n++;
  return n;
}
