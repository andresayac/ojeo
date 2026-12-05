/**
 * Team guides use the Agent Skills format: a SKILL.md file with a short
 * header (name and description, between --- lines) and the instructions
 * below it, optionally next to other files (references, examples, SQL). The
 * assistant sees every guide's name and description, reads the instructions
 * of the one that fits the request, and opens only the file or section of a
 * file the question needs (progressive loading, three levels).
 * Shared by the server and the web app.
 */

export const GUIDE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const GUIDE_LIMITS = {
  name: 64,
  description: 1_024,
  /** The SKILL.md instructions: read whole every time the guide is read. */
  body: 30_000,
  perTeam: 50,
  /** Files that come with one guide. */
  files: 400,
  /** Characters of one file. */
  fileChars: 200_000,
  /** Characters of a guide: its instructions and all its files. */
  guideChars: 4_000_000,
  /** Characters of all the guides of a team, with their files. */
  teamChars: 10_000_000,
  /** Characters of a file's path inside its guide. */
  path: 255,
} as const;

/**
 * How much the assistant reads of a guide at once (read_guide, search_guides).
 * Shared with the web app, which tells the team's leads how the assistant
 * reads each file of a guide.
 */
export const GUIDE_READ = {
  /** A file longer than this is answered with its outline unless a section or lines are asked for. */
  longFile: 12_000,
  /** Most characters of text one read returns. */
  maxText: 30_000,
  /** Matches one search returns, unless it asks for more (up to maxMatches): the first few usually point to the passage. */
  matches: 10,
  maxMatches: 30,
  /** Text before a long file's first heading, shown with its outline. */
  intro: 1_500,
} as const;

/**
 * How read_guide gives a file asked for without a section or lines: whole;
 * as its outline, to read one section next (a long file with headings); or
 * its start, to read a range of lines next (a long file without them). The
 * guide's own instructions always go whole.
 */
export type GuideReadMode = 'whole' | 'outline' | 'lines';

export function guideReadMode(size: number, hasSections: boolean, instructions = false): GuideReadMode {
  if (instructions || size <= GUIDE_READ.longFile) return 'whole';
  return hasSections ? 'outline' : 'lines';
}

/**
 * The formats a guide's files may have: text the assistant can read. Scripts
 * are kept as text to read, never run. Anything else (images, PDFs, office
 * files, archives, files without an extension) is left out when a folder is
 * imported: the assistant could not read it, and it would only take space.
 */
export const GUIDE_FILE_EXTENSIONS: readonly string[] = [
  'md', 'markdown', 'txt', 'sql', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'html', 'htm', 'py', 'js', 'mjs', 'ts', 'sh', 'r',
];

/** The file of a skill folder that holds the guide itself. */
export const SKILL_FILE = 'SKILL.md';

/** Why a file stays out of a guide; removed: a lead removed it from the guide before, so importing again leaves it out. */
export type GuideFileProblem = 'path' | 'hidden' | 'extension' | 'binary' | 'too_large' | 'empty' | 'duplicate' | 'removed';

/** One part of a path: letters, digits, dot, underscore and hyphen, not starting with a dot. */
const PATH_SEGMENT = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u;

/**
 * A file's path as a guide keeps it: forward slashes, no leading "./", and
 * letters in one Unicode form (macOS spells "año" differently from Windows).
 */
export function cleanGuidePath(raw: string): string {
  let p = raw.trim().replace(/\\/g, '/').normalize('NFC');
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

/**
 * Why a file cannot come with a guide, or null when it can. The path must be
 * relative, with no empty, "." or ".." parts; hidden files and folders (a
 * part starting with a dot) and formats the assistant cannot read are left
 * out; the text must be text (no NUL characters), not empty and not too long.
 */
export function guideFileProblem(path: string, text?: string): GuideFileProblem | null {
  if (!path || path.length > GUIDE_LIMITS.path || path.startsWith('/')) return 'path';
  const parts = path.split('/');
  if (parts.some((s) => s === '.' || s === '..' || s === '')) return 'path';
  if (parts.some((s) => s.startsWith('.'))) return 'hidden';
  if (!parts.every((s) => PATH_SEGMENT.test(s))) return 'path';
  const ext = /\.([^./]+)$/.exec(parts[parts.length - 1]!)?.[1]?.toLowerCase();
  if (!ext || !GUIDE_FILE_EXTENSIONS.includes(ext)) return 'extension';
  if (text === undefined) return null;
  if (text.includes('\u0000')) return 'binary';
  if (text.length > GUIDE_LIMITS.fileChars) return 'too_large';
  if (!text.trim()) return 'empty';
  return null;
}

/**
 * Where the SKILL.md of a folder's files is: at the root, or inside the one
 * folder that holds all the files (a folder chosen in the browser always
 * comes inside its own name). prefix is that folder, to strip from every
 * path; null when there is no SKILL.md in either place.
 */
export function findSkillFile(paths: string[]): { path: string; prefix: string; folder: string | null } | null {
  const clean = paths.map(cleanGuidePath);
  const root = clean.find((p) => p.toUpperCase() === SKILL_FILE.toUpperCase());
  if (root) return { path: root, prefix: '', folder: null };
  // Paths that could never be kept ("../x", "/x") do not count: they are left out later.
  const tops = new Set(clean.map((p) => p.split('/')[0]!).filter((top) => top && top !== '.' && top !== '..'));
  if (tops.size !== 1) return null;
  const top = [...tops][0]!;
  const inside = clean.find((p) => p.toUpperCase() === `${top}/${SKILL_FILE}`.toUpperCase());
  return inside ? { path: inside, prefix: `${top}/`, folder: top } : null;
}

/** A guide name made from a folder or file name: "Sales Drop" → "sales-drop". */
export function guideNameFrom(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, GUIDE_LIMITS.name)
    .replace(/-+$/, '');
}

export interface GuideText {
  name: string;
  description: string;
  body: string;
}

function unquote(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.startsWith('"') ? s.slice(1, -1).replace(/\\"/g, '"').replace(/\n/g, '\n') : s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Reads a SKILL.md file. The header is simple YAML: `key: value` lines, quoted
 * values, and folded (`>`) or literal (`|`) blocks of indented lines. Other
 * keys are ignored. Without a header, the whole text is the body.
 */
export function parseSkillFile(text: string): GuideText {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { name: '', description: '', body: src.trim() };
  const fields: Record<string, string> = {};
  const lines = m[1]!.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!;
    if (/^[>|][+-]?$/.test(value.trim())) {
      const literal = value.trim().startsWith('|');
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]!) || lines[i + 1] === '')) block.push(lines[++i]!.trim());
      value = literal ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim();
    } else {
      value = unquote(value);
    }
    fields[key] = value;
  }
  return { name: (fields['name'] ?? '').trim(), description: (fields['description'] ?? '').trim(), body: src.slice(m[0].length).trim() };
}

/** Writes a guide as a SKILL.md file, to download it or use it elsewhere. */
export function skillFile(g: GuideText): string {
  return `---\nname: ${g.name}\ndescription: ${JSON.stringify(g.description)}\n---\n\n${g.body.trim()}\n`;
}

/**
 * The lines that list the team's guides in the context message of every
 * assistant turn (contextMessage in src/ai/prompt.ts): a header, then each
 * guide's name and description. Shared with the administration, which shows
 * the leads these exact lines and what they cost on every message.
 */
export const GUIDES_CONTEXT_HEADER = "- The team's guides (read one with read_guide when it fits the request):";

export function guideContextLine(g: { name: string; description: string }): string {
  return `  - ${g.name}: ${JSON.stringify(g.description)}`;
}

/** No lines at all when the team has no guides. */
export function guideContextLines(guides: { name: string; description: string }[]): string[] {
  return guides.length ? [GUIDES_CONTEXT_HEADER, ...guides.map(guideContextLine)] : [];
}

/** What is wrong with a guide, as message keys for the person; empty when it can be saved. */
export function guideProblems(g: GuideText): ('guide.name' | 'guide.description' | 'guide.body')[] {
  const out: ('guide.name' | 'guide.description' | 'guide.body')[] = [];
  if (!GUIDE_NAME.test(g.name) || g.name.length > GUIDE_LIMITS.name) out.push('guide.name');
  if (!g.description.trim() || g.description.length > GUIDE_LIMITS.description) out.push('guide.description');
  if (!g.body.trim() || g.body.length > GUIDE_LIMITS.body) out.push('guide.body');
  return out;
}
