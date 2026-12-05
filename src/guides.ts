import type { Db } from './db.js';
import { UserError } from './errors.js';
import {
  accentPattern,
  byPath,
  cutText,
  fileIndex,
  fileTitle,
  findLines,
  findSections,
  fold,
  headingPath,
  headings,
  isMarkdown,
  lineAt,
  lineRange,
  mentionedFiles,
  outline,
  type FileEntry,
  type Heading,
} from './guide-text.js';
import {
  cleanGuidePath,
  findSkillFile,
  GUIDE_LIMITS,
  GUIDE_NAME,
  GUIDE_READ,
  guideFileProblem,
  guideNameFrom,
  guideReadMode,
  parseSkillFile,
  SKILL_FILE,
  skillFile,
  type GuideFileProblem,
  type GuideText,
} from './shared/skill.js';
import { zipFiles } from './zip.js';

/**
 * Team guides (Agent Skills format): instructions the team's leads write for
 * the assistant, such as how to investigate a kind of question, which
 * datasets hold the business rules or how the team names things. Every
 * member's assistant sees their names and descriptions and reads the full
 * text of the one that fits. A guide may come with files (references,
 * examples, SQL), imported with it as a skill folder: the assistant opens
 * only the file, or the section of a file, a question needs. Only the team's
 * leads write them.
 */

export interface GuideSummary {
  name: string;
  description: string;
}

export interface Guide extends GuideText {
  updated_at: string;
  updated_by: string | null;
}

/** Matches a search in the administration returns: a person scans a longer list than the assistant should read. */
export const GUIDE_ADMIN_MATCHES = 50;

/**
 * Largest import request: a guide's 4,000,000 characters fit with room, once
 * written as JSON (escaped line breaks and quotes) in UTF-8 (where an
 * accented letter takes two bytes).
 */
export const MAX_GUIDE_IMPORT_BYTES = 8 * 1024 * 1024;
/** Most files an import request may list, kept or not. */
const MAX_IMPORT_ENTRIES = 2_000;

export async function listGuides(db: Db, teamId: string): Promise<GuideSummary[]> {
  return db.query<GuideSummary>('SELECT name, description FROM team_guides WHERE team_id = $1 ORDER BY name', [teamId]);
}

/**
 * How many files of each guide nothing mentions, kept by guide and version.
 * Counting means reading every file, so it is done once per version: a
 * guide's updated_at moves with its instructions and with every file added
 * or removed (saveGuide, importGuide, deleteGuideFile), and the next list
 * counts that guide again. Each server process keeps its own few numbers.
 */
const unmentionedCounts = new Map<string, { version: string; count: number }>();
const MAX_KEPT_COUNTS = 10_000;

function keepUnmentioned(teamId: string, name: string, version: string, count: number) {
  // Renamed and deleted guides leave entries behind: past a bound, they all go and are counted again.
  if (unmentionedCounts.size >= MAX_KEPT_COUNTS) unmentionedCounts.clear();
  unmentionedCounts.set(`${teamId}\n${name}`, { version, count });
}

/**
 * The guides with who changed each and when, their files, and how many of
 * those nothing mentions (the guide reader's "Not mentioned" filter), for the
 * team's administration.
 */
export async function listGuidesForAdmin(db: Db, teamId: string) {
  const rows = await db.query<{
    name: string;
    description: string;
    size: number;
    updated_at: Date | string;
    version: string;
    updated_by: string | null;
    files: number | string;
    files_size: number | string;
  }>(
    `SELECT g.name, g.description, length(g.body) AS size, g.updated_at, g.updated_at::text AS version, u.name AS updated_by,
            coalesce(f.files, 0) AS files, coalesce(f.size, 0) AS files_size
       FROM team_guides g
       LEFT JOIN users u ON u.id = g.updated_by
       LEFT JOIN (SELECT guide_name, count(*) AS files, sum(length(body)) AS size
                    FROM team_guide_files WHERE team_id = $1 GROUP BY guide_name) f ON f.guide_name = g.name
      WHERE g.team_id = $1 ORDER BY g.name`,
    [teamId],
  );
  const out = [];
  for (const { version, ...r } of rows) {
    const files = Number(r.files);
    let unmentioned = 0;
    if (files > 0) {
      const known = unmentionedCounts.get(`${teamId}\n${r.name}`);
      unmentioned = known?.version === version ? known.count : await countUnmentioned(db, teamId, r.name, version);
    }
    out.push({ ...r, size: Number(r.size), files, files_size: Number(r.files_size), unmentioned, updated_at: new Date(r.updated_at).toISOString() });
  }
  return out;
}

/** Reads one guide's texts to count the files nothing mentions, and keeps the count for that version. */
async function countUnmentioned(db: Db, teamId: string, name: string, version: string): Promise<number> {
  const guide = await db.query<{ body: string }>('SELECT body FROM team_guides WHERE team_id = $1 AND name = $2', [teamId, name]);
  const files = await db.query<{ path: string; body: string }>('SELECT path, body FROM team_guide_files WHERE team_id = $1 AND guide_name = $2', [teamId, name]);
  const count = files.length - mentionedFiles(guide[0]?.body ?? '', files).size;
  keepUnmentioned(teamId, name, version, count);
  return count;
}

async function notFound(db: Db, teamId: string, name: string): Promise<UserError> {
  const all = await listGuides(db, teamId);
  return new UserError(
    `There is no guide "${name}" in this team. Guides: ${all.map((x) => x.name).join(', ') || 'none'}.`,
    'not_found',
    'guide.not_found',
    { p1: name },
  );
}

async function mustExist(db: Db, teamId: string, name: string): Promise<void> {
  if (!(await db.query('SELECT 1 FROM team_guides WHERE team_id = $1 AND name = $2', [teamId, name])).length) throw await notFound(db, teamId, name);
}

export async function readGuide(db: Db, teamId: string, name: string): Promise<Guide> {
  const rows = await db.query<{ name: string; description: string; body: string; updated_at: Date | string; updated_by: string | null }>(
    `SELECT g.name, g.description, g.body, g.updated_at, u.name AS updated_by
       FROM team_guides g LEFT JOIN users u ON u.id = g.updated_by
      WHERE g.team_id = $1 AND g.name = $2`,
    [teamId, name],
  );
  const g = rows[0];
  if (!g) throw await notFound(db, teamId, name);
  return { ...g, updated_at: new Date(g.updated_at).toISOString() };
}

/** A guide's name, description and instructions, trimmed and checked. */
function checkGuide(g: GuideText): GuideText {
  const name = g.name.trim();
  const description = g.description.trim();
  const body = g.body.trim();
  if (!GUIDE_NAME.test(name) || name.length > GUIDE_LIMITS.name) {
    throw new UserError(
      `Invalid guide name "${name}". Use lowercase letters, digits and hyphens, up to ${GUIDE_LIMITS.name} characters, e.g. sales-drop.`,
      'invalid',
      'guide.invalid_name',
      { p1: name },
    );
  }
  if (!description || description.length > GUIDE_LIMITS.description) {
    throw new UserError(`Describe when to use the guide, in up to ${GUIDE_LIMITS.description} characters.`, 'invalid', 'guide.invalid_description', {
      p1: GUIDE_LIMITS.description,
    });
  }
  if (!body || body.length > GUIDE_LIMITS.body) {
    throw new UserError(`Write the guide's instructions, in up to ${GUIDE_LIMITS.body} characters.`, 'invalid', 'guide.invalid_body', { p1: GUIDE_LIMITS.body });
  }
  return { name, description, body };
}

const exists = (name: string) => new UserError(`There is already a guide "${name}".`, 'invalid', 'guide.exists', { p1: name });

async function roomForAnother(tx: Db, teamId: string): Promise<void> {
  const count = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM team_guides WHERE team_id = $1', [teamId]);
  if (Number(count[0]?.n ?? 0) >= GUIDE_LIMITS.perTeam) {
    throw new UserError(`A team can have up to ${GUIDE_LIMITS.perTeam} guides.`, 'invalid', 'guide.too_many', { p1: GUIDE_LIMITS.perTeam });
  }
}

/**
 * Creates a guide, or changes the one named previous (renaming it when the
 * name changes; its files follow the new name). A new guide never replaces
 * one with the same name.
 */
export async function saveGuide(db: Db, input: { teamId: string; userId: string; guide: GuideText; previous?: string | undefined }) {
  const { name, description, body } = checkGuide(input.guide);
  return db.transaction(async (tx) => {
    const taken = async () => (await tx.query('SELECT 1 FROM team_guides WHERE team_id = $1 AND name = $2', [input.teamId, name])).length > 0;
    if (input.previous === undefined) {
      if (await taken()) throw exists(name);
      await roomForAnother(tx, input.teamId);
      await tx.query('INSERT INTO team_guides (team_id, name, description, body, updated_by) VALUES ($1, $2, $3, $4, $5)', [
        input.teamId,
        name,
        description,
        body,
        input.userId,
      ]);
      return { name, status: 'created' as const };
    }
    if (input.previous !== name && (await taken())) throw exists(name);
    const changed = await tx.query(
      'UPDATE team_guides SET name = $3, description = $4, body = $5, updated_by = $6, updated_at = now() WHERE team_id = $1 AND name = $2 RETURNING name',
      [input.teamId, input.previous, name, description, body, input.userId],
    );
    if (!changed.length) throw new UserError(`There is no guide "${input.previous}" in this team.`, 'not_found', 'guide.not_found', { p1: input.previous });
    return { name, status: 'updated' as const };
  });
}

export async function deleteGuide(db: Db, teamId: string, name: string): Promise<void> {
  const rows = await db.query('DELETE FROM team_guides WHERE team_id = $1 AND name = $2 RETURNING name', [teamId, name]);
  if (!rows.length) throw new UserError(`There is no guide "${name}" in this team.`, 'not_found', 'guide.not_found', { p1: name });
}

// ------------------------------------------------------------ a guide's files

/** A file's text as kept: no byte order mark, \n line ends, letters in one Unicode form (so searches find them). */
function cleanText(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').normalize('NFC');
}

export interface GuideImport {
  name: string;
  status: 'created' | 'replaced';
  /** Files kept, and their characters. */
  files: number;
  characters: number;
  /** Files left out, as they were sent, and why. */
  skipped: { path: string; reason: GuideFileProblem }[];
}

/**
 * Imports a skill folder: its SKILL.md (at the root, or inside the one
 * folder that holds everything) becomes the guide, and the other files come
 * with it. Files the assistant could not read (hidden, binary, other
 * formats, too long) are left out and listed; a guide or team over its
 * limits is refused whole. With replace, a guide of the same name gets the
 * folder's instructions and files instead of its own, in one transaction.
 */
export async function importGuide(
  db: Db,
  input: { teamId: string; userId: string; files: { path: string; text: string }[]; replace: boolean },
): Promise<GuideImport> {
  if (input.files.length > MAX_IMPORT_ENTRIES) throw tooManyFiles(input.files.length);
  const skill = findSkillFile(input.files.map((f) => f.path));
  if (!skill) {
    throw new UserError(
      `The folder has no ${SKILL_FILE}: put it at the top of the folder, with the guide's name, description and instructions.`,
      'invalid',
      'guide.no_skill_file',
    );
  }
  const parsed = parseSkillFile(input.files.find((f) => cleanGuidePath(f.path) === skill.path)!.text);
  // Agent Skills name a skill after its folder: a SKILL.md without a name takes the folder's.
  const guide = checkGuide({ ...parsed, name: parsed.name || guideNameFrom(skill.folder ?? '') });

  const files = new Map<string, string>();
  const skipped: GuideImport['skipped'] = [];
  for (const f of input.files) {
    const sent = cleanGuidePath(f.path);
    if (sent === skill.path) continue;
    const path = sent.startsWith(skill.prefix) ? sent.slice(skill.prefix.length) : '';
    const text = cleanText(f.text);
    const problem = files.has(path) ? 'duplicate' : guideFileProblem(path, text);
    if (problem) skipped.push({ path: sent, reason: problem });
    else files.set(path, text);
  }
  const characters = [...files.values()].reduce((n, t) => n + t.length, 0);

  return db.transaction(async (tx) => {
    const existing = await tx.query<{ removed_files: string[] }>('SELECT removed_files FROM team_guides WHERE team_id = $1 AND name = $2 FOR UPDATE', [
      input.teamId,
      guide.name,
    ]);
    const found = existing.length > 0;
    if (found && !input.replace) throw exists(guide.name);
    if (!found) await roomForAnother(tx, input.teamId);
    // Files a lead removed from this guide stay out when its folder comes again.
    let kept = characters;
    for (const path of existing[0]?.removed_files ?? []) {
      const text = files.get(path);
      if (text === undefined) continue;
      files.delete(path);
      kept -= text.length;
      skipped.push({ path: skill.prefix + path, reason: 'removed' });
    }
    if (files.size > GUIDE_LIMITS.files) throw tooManyFiles(files.size);
    if (guide.body.length + kept > GUIDE_LIMITS.guideChars) {
      throw new UserError(
        `A guide can have up to ${GUIDE_LIMITS.guideChars} characters with its files; this folder has ${guide.body.length + kept}.`,
        'invalid',
        'guide.too_large',
        { p1: GUIDE_LIMITS.guideChars, p2: guide.body.length + kept },
      );
    }
    const others = await tx.query<{ n: number | string }>(
      `SELECT (SELECT coalesce(sum(length(body)), 0) FROM team_guides WHERE team_id = $1 AND name <> $2)
            + (SELECT coalesce(sum(length(body)), 0) FROM team_guide_files WHERE team_id = $1 AND guide_name <> $2) AS n`,
      [input.teamId, guide.name],
    );
    if (Number(others[0]?.n ?? 0) + guide.body.length + kept > GUIDE_LIMITS.teamChars) {
      throw new UserError(
        `A team's guides can have up to ${GUIDE_LIMITS.teamChars} characters with their files. Remove files or guides it no longer needs.`,
        'invalid',
        'guide.team_too_large',
        { p1: GUIDE_LIMITS.teamChars },
      );
    }
    if (found) {
      await tx.query('UPDATE team_guides SET description = $3, body = $4, updated_by = $5, updated_at = now() WHERE team_id = $1 AND name = $2', [
        input.teamId,
        guide.name,
        guide.description,
        guide.body,
        input.userId,
      ]);
      await tx.query('DELETE FROM team_guide_files WHERE team_id = $1 AND guide_name = $2', [input.teamId, guide.name]);
    } else {
      await tx.query('INSERT INTO team_guides (team_id, name, description, body, updated_by) VALUES ($1, $2, $3, $4, $5)', [
        input.teamId,
        guide.name,
        guide.description,
        guide.body,
        input.userId,
      ]);
    }
    await insertFiles(tx, input.teamId, guide.name, input.userId, [...files]);
    return { name: guide.name, status: found ? ('replaced' as const) : ('created' as const), files: files.size, characters: kept, skipped };
  });
}

function tooManyFiles(n: number): UserError {
  return new UserError(`A guide can have up to ${GUIDE_LIMITS.files} files; this folder has ${n}.`, 'invalid', 'guide.too_many_files', {
    p1: GUIDE_LIMITS.files,
    p2: n,
  });
}

/** Writes files in a few statements: a guide may have hundreds. */
async function insertFiles(tx: Db, teamId: string, guide: string, userId: string, files: [path: string, text: string][]): Promise<void> {
  for (let i = 0; i < files.length; i += 100) {
    const params: unknown[] = [teamId, guide, userId];
    const rows = files.slice(i, i + 100).map(([path, text]) => {
      params.push(path, fileTitle(path, text), text);
      const n = params.length;
      return `($1, $2, $${n - 2}, $${n - 1}, $${n}, $3)`;
    });
    await tx.query(`INSERT INTO team_guide_files (team_id, guide_name, path, title, body, updated_by) VALUES ${rows.join(', ')}`, params);
  }
}

/**
 * A guide's files for its administration: path, size, first heading, who
 * changed each and when, how the assistant reads it (whole, its outline or
 * its lines), and whether the instructions or another file mention it: a
 * file nothing mentions is one the assistant only finds by searching, worth
 * a look when the guide is pruned. Reading every body for that is fine for a
 * page a lead opens now and then; the assistant's tools never do it.
 */
export async function listGuideFiles(db: Db, teamId: string, name: string) {
  const guide = await db.query<{ body: string; version: string }>('SELECT body, updated_at::text AS version FROM team_guides WHERE team_id = $1 AND name = $2', [
    teamId,
    name,
  ]);
  if (!guide[0]) throw await notFound(db, teamId, name);
  const rows = await db.query<{ path: string; body: string; title: string; updated_at: Date | string; updated_by: string | null }>(
    `SELECT f.path, f.body, f.title, f.updated_at, u.name AS updated_by
       FROM team_guide_files f LEFT JOIN users u ON u.id = f.updated_by
      WHERE f.team_id = $1 AND f.guide_name = $2 ORDER BY f.path`,
    [teamId, name],
  );
  const mentioned = mentionedFiles(guide[0].body, rows);
  // Counted anyway: the list of guides needs not read this version again.
  keepUnmentioned(teamId, name, guide[0].version, rows.length - mentioned.size);
  return rows.sort((a, b) => byPath(a.path, b.path)).map(({ body, ...r }) => ({
    ...r,
    size: body.length,
    updated_at: new Date(r.updated_at).toISOString(),
    // Headings are looked for only in a long file: a short one goes whole either way.
    reads: guideReadMode(body.length, body.length > GUIDE_READ.longFile && isMarkdown(r.path) && headings(body).length > 0),
    mentioned: mentioned.has(r.path),
  }));
}

function noFile(guide: string, path: string, near: string[] = []): UserError {
  return new UserError(
    `The guide "${guide}" has no file "${path}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''}`,
    'not_found',
    'guide.file_not_found',
    { p1: path, p2: guide },
  );
}

/** One of a guide's files, whole, to view or download it. */
export async function readGuideFile(db: Db, teamId: string, name: string, path: string) {
  await mustExist(db, teamId, name);
  const rows = await db.query<{ path: string; body: string; updated_at: Date | string; updated_by: string | null }>(
    `SELECT f.path, f.body, f.updated_at, u.name AS updated_by
       FROM team_guide_files f LEFT JOIN users u ON u.id = f.updated_by
      WHERE f.team_id = $1 AND f.guide_name = $2 AND f.path = $3`,
    [teamId, name, cleanGuidePath(path)],
  );
  const f = rows[0];
  if (!f) throw noFile(name, path);
  return { ...f, size: f.body.length, updated_at: new Date(f.updated_at).toISOString() };
}

/** Removes one file from a guide; the guide counts as changed by whoever removed it. */
export async function deleteGuideFile(db: Db, input: { teamId: string; userId: string; name: string; path: string }): Promise<void> {
  await mustExist(db, input.teamId, input.name);
  await db.transaction(async (tx) => {
    const rows = await tx.query('DELETE FROM team_guide_files WHERE team_id = $1 AND guide_name = $2 AND path = $3 RETURNING path', [
      input.teamId,
      input.name,
      cleanGuidePath(input.path),
    ]);
    if (!rows.length) throw noFile(input.name, input.path);
    // Remembered, so importing the folder again does not bring it back.
    await tx.query(
      `UPDATE team_guides SET updated_by = $3, updated_at = now(),
              removed_files = CASE WHEN $4 = ANY(removed_files) THEN removed_files ELSE array_append(removed_files, $4) END
        WHERE team_id = $1 AND name = $2`,
      [input.teamId, input.name, input.userId, cleanGuidePath(input.path)],
    );
  });
}

/** The files removed from a guide that its next import leaves out. */
export async function removedGuideFiles(db: Db, teamId: string, name: string): Promise<string[]> {
  const rows = await db.query<{ removed_files: string[] }>('SELECT removed_files FROM team_guides WHERE team_id = $1 AND name = $2', [teamId, name]);
  if (!rows[0]) throw await notFound(db, teamId, name);
  return rows[0].removed_files;
}

/** Lets the files removed from a guide come back with its next import. */
export async function allowRemovedFiles(db: Db, input: { teamId: string; name: string }): Promise<{ allowed: number }> {
  const rows = await db.query<{ n: number }>(
    `UPDATE team_guides g SET removed_files = '{}' FROM (SELECT cardinality(removed_files) AS n FROM team_guides WHERE team_id = $1 AND name = $2) old
      WHERE g.team_id = $1 AND g.name = $2 RETURNING old.n`,
    [input.teamId, input.name],
  );
  if (!rows[0]) throw await notFound(db, input.teamId, input.name);
  return { allowed: Number(rows[0].n) };
}

/**
 * A guide as the skill folder it can be imported from: a folder named after
 * it, with its SKILL.md (name, description and instructions) and its files.
 */
export async function guideZip(db: Db, teamId: string, name: string): Promise<Buffer> {
  const guide = await readGuide(db, teamId, name);
  const files = await db.query<{ path: string; body: string }>('SELECT path, body FROM team_guide_files WHERE team_id = $1 AND guide_name = $2 ORDER BY path', [
    teamId,
    name,
  ]);
  return zipFiles([{ path: `${guide.name}/${SKILL_FILE}`, text: skillFile(guide) }, ...files.map((f) => ({ path: `${guide.name}/${f.path}`, text: f.body }))]);
}

// ------------------------------------------------------ the assistant reading

async function fileEntries(db: Db, teamId: string, guide: string, folder = ''): Promise<FileEntry[]> {
  const rows = await db.query<{ path: string; size: number | string; title: string }>(
    `SELECT path, length(body) AS size, title FROM team_guide_files
      WHERE team_id = $1 AND guide_name = $2 AND starts_with(path, $3) ORDER BY path`,
    [teamId, guide, folder],
  );
  return rows.map((r) => ({ path: r.path, size: Number(r.size), title: r.title }));
}

/** What the assistant may ask of a guide: the guide, one of its files or folders, one section or some lines of it. */
export interface GuideRead {
  name: string;
  file?: string | undefined;
  section?: string | undefined;
  /** "120-180", or "120" for line 120 to the end. */
  lines?: string | undefined;
}

/**
 * What the assistant reads of a guide, as little as the question needs:
 * the guide with an index of its files; a file (a long one as its outline);
 * a folder's files; one section of a file; or a range of its lines.
 */
export async function readGuideForAssistant(db: Db, teamId: string, input: GuideRead) {
  const guide = await readGuide(db, teamId, input.name);
  if (input.section !== undefined && input.lines !== undefined) throw new UserError('Ask for a section or for lines, not both.', 'invalid');
  const path = input.file === undefined ? '' : cleanGuidePath(input.file).replace(/^\/+|\/+$/g, '');
  if (!path && input.section === undefined && input.lines === undefined) {
    const files = await fileEntries(db, teamId, guide.name);
    if (!files.length) return guide;
    const total = files.reduce((n, f) => n + f.size, 0);
    return {
      ...guide,
      files: fileIndex(files),
      files_note: `${files.length} files, ${total} characters in all. Open only what the question needs: read_guide with file (a folder lists its files) and, for a long file, section or lines; search_guides finds a passage.`,
    };
  }
  if (!path || path.toUpperCase() === SKILL_FILE.toUpperCase()) return readText(guide.name, SKILL_FILE, guide.body, input, true);
  const rows = await db.query<{ path: string; body: string }>('SELECT path, body FROM team_guide_files WHERE team_id = $1 AND guide_name = $2 AND path = $3', [
    teamId,
    guide.name,
    path,
  ]);
  if (rows[0]) return readText(guide.name, rows[0].path, rows[0].body, input, false);
  const inside = await fileEntries(db, teamId, guide.name, `${path}/`);
  if (inside.length) {
    if (input.section !== undefined || input.lines !== undefined) {
      throw new UserError(`"${path}/" is a folder: name one of its files.`, 'invalid', 'guide.file_is_folder', { p1: path });
    }
    return { guide: guide.name, folder: `${path}/`, files: fileIndex(inside, `${path}/`) };
  }
  // A near name helps the assistant recover in one step: the same file name elsewhere, or a path that contains it.
  const base = fold(path.split('/').pop() ?? path);
  const all = await fileEntries(db, teamId, guide.name);
  const near = all
    .map((f) => f.path)
    .filter((p) => fold(p.split('/').pop()!) === base || fold(p).includes(base))
    .slice(0, 5);
  throw noFile(guide.name, path, near);
}

function parseLines(lines: string): { first: number; last?: number } {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)?\s*)?$/.exec(lines);
  if (!m) throw new UserError(`Write lines as a range, e.g. "120-180", or one line to read from, e.g. "120".`, 'invalid', 'guide.invalid_lines');
  return { first: Number(m[1]), ...(m[2] ? { last: Number(m[2]) } : {}) };
}

/** One file's text, or the part of it asked for. The guide's own instructions are short enough to go whole. */
function readText(guide: string, file: string, text: string, input: GuideRead, instructions: boolean) {
  const markdown = instructions || isMarkdown(file);
  const head = { guide, file, size: text.length };
  if (input.lines !== undefined) {
    const { first, last } = parseLines(input.lines);
    const range = lineRange(text, first, last);
    const part = cutText(range.text, GUIDE_READ.maxText);
    if (!part.cut) return { ...head, lines: `${range.first}-${range.last} of ${range.total}`, text: part.text };
    const end = range.first + part.text.split('\n').length - 1;
    // A line too long to cut at its end was cut inside: reading on starts with it again.
    const next = range.text[part.text.length] === '\n' ? end + 1 : end;
    return {
      ...head,
      lines: `${range.first}-${end} of ${range.total}`,
      text: part.text,
      truncated: true,
      note: `Cut at ${GUIDE_READ.maxText} characters. Read on with lines "${next}-${range.last}".`,
    };
  }
  if (input.section !== undefined) {
    const all = markdown ? headings(text) : [];
    if (!all.length) throw new UserError(`${file} has no sections: read it by lines, e.g. "1-200".`, 'invalid', 'guide.no_sections', { p1: file });
    const found = findSections(all, input.section);
    if (!found.length) {
      const top = outline(all.filter((h) => h.level <= Math.min(...all.map((x) => x.level)) + 1)).lines.slice(0, 40);
      throw new UserError(`${file} has no section "${input.section}". Its sections: ${top.join('; ')}.`, 'not_found', 'guide.section_not_found', {
        p1: input.section,
        p2: file,
      });
    }
    if (found.length > 1) {
      return {
        ...head,
        matches: found.slice(0, 30).map((h) => `${headingPath(h)} (${h.size} chars)`),
        note: 'Several sections match: pass one of these as section.',
      };
    }
    return section(head, text, found[0]!, all);
  }
  // The same rule the administration shows for each file (guideReadMode): a long file goes as its outline, or its start.
  if (guideReadMode(text.length, false, instructions) === 'whole') return { ...head, text };
  return fileOutline(head, text, markdown);
}

/** One section, from its heading to the next of the same or a higher level; a long one is cut, with its parts listed. */
function section(head: { guide: string; file: string; size: number }, text: string, h: Heading, all: Heading[]) {
  const whole = text.slice(h.start, h.end).trimEnd();
  const part = cutText(whole, GUIDE_READ.maxText);
  const out = { ...head, section: headingPath(h), text: part.text };
  if (!part.cut) return out;
  const next = lineAt(text, h.start + part.text.length + 1);
  const last = lineAt(text, h.start + whole.length);
  const inner = all.filter((x) => x.start > h.start && x.end <= h.end);
  const parts = inner.length ? ` Or read one of its parts: ${outline(inner).lines.slice(0, 40).join('; ')}.` : '';
  return { ...out, truncated: true, note: `Cut at ${GUIDE_READ.maxText} of ${whole.length} characters. Read on with lines "${next}-${last}".${parts}` };
}

/** A long file as its outline and the text before its first heading: the assistant then reads one section. */
function fileOutline(head: { guide: string; file: string; size: number }, text: string, markdown: boolean) {
  const all = markdown ? headings(text) : [];
  const lines = text.split('\n').length;
  if (!all.length) {
    return {
      ...head,
      lines,
      intro: cutText(text, GUIDE_READ.intro).text,
      note: `Long file without headings (${lines} lines): read a range with lines, e.g. "1-200", or find a passage with search_guides.`,
    };
  }
  // What a file says before its sections: above its first heading, or under its title when it starts with one.
  const first = all[0]!;
  const intro = text.slice(0, first.start).trim() || (all[1] ? text.slice(text.indexOf('\n', first.start) + 1, all[1].start).trim() : '');
  const shown = outline(all);
  return {
    ...head,
    lines,
    outline: shown.lines,
    ...(intro ? { intro: cutText(intro, GUIDE_READ.intro).text } : {}),
    note: `Long file: read only the section the question needs, with section (its heading or number, e.g. "${(all.find((h) => h.level > first.level) ?? first).text}")${shown.partial ? '; deeper headings are left out of this outline' : ''}.`,
  };
}

/**
 * The words a search looks for: folded (no case or accents), without the
 * quotes and punctuation around them ("valid sale", → valid, sale), at most 8.
 */
export function searchWords(query: string): string[] {
  return [
    ...new Set(
      fold(query)
        .split(/\s+/)
        .map((w) => w.replace(/^["'“”‘’«»,;:!?¿¡()[\]{}]+|["'“”‘’«»,;:!?¿¡()[\]{}.]+$/g, ''))
        .filter(Boolean),
    ),
  ].slice(0, 8);
}

/**
 * Finds the lines of the team's guides, and their files, that hold every
 * word of the query, without regard to case or accents. The database picks
 * the guides and files that hold every word somewhere; the lines are found
 * here. The assistant gets up to cap matches (its own limit); the
 * administration asks for more.
 */
export async function searchGuides(
  db: Db,
  teamId: string,
  input: { query: string; guide?: string | undefined; limit?: number | undefined },
  cap: number = GUIDE_READ.maxMatches,
) {
  const keep = Math.max(1, Math.min(Math.trunc(input.limit ?? GUIDE_READ.matches), cap));
  const words = searchWords(input.query);
  if (!words.some((w) => w.length >= 2)) {
    throw new UserError('Search for at least one word of two or more letters.', 'invalid', 'guide.search_too_short');
  }
  if (input.guide !== undefined) await mustExist(db, teamId, input.guide);
  const params: unknown[] = [teamId];
  const only = (column: string) => {
    if (input.guide === undefined) return '';
    if (params.length === 1) params.push(input.guide);
    return `AND ${column} = $2`;
  };
  const guideFilter = only('name');
  const fileFilter = only('guide_name');
  const holds = words.map((w) => `body ~* $${params.push(accentPattern(w))}`).join(' AND ');
  const rows = await db.query<{ guide: string; path: string | null; body: string }>(
    `SELECT name AS guide, NULL::text AS path, body FROM team_guides WHERE team_id = $1 ${guideFilter} AND ${holds}
     UNION ALL
     SELECT guide_name AS guide, path, body FROM team_guide_files WHERE team_id = $1 ${fileFilter} AND ${holds}`,
    params,
  );
  // Each guide's instructions first, then its files in order.
  rows.sort((a, b) => (a.guide !== b.guide ? (a.guide < b.guide ? -1 : 1) : a.path === null ? -1 : b.path === null ? 1 : byPath(a.path, b.path)));
  let total = 0;
  const matches: { guide: string; file: string; line: number; heading?: string; text: string }[] = [];
  for (const r of rows) {
    const found = findLines(r.body, words, r.path === null || isMarkdown(r.path), keep - matches.length);
    total += found.count;
    for (const m of found.first) matches.push({ guide: r.guide, file: r.path ?? SKILL_FILE, ...m });
  }
  const note =
    total === 0
      ? 'Nothing found: every word must be on the same line. Try fewer or other words.'
      : total > matches.length
        ? `The first ${matches.length} of ${total} lines: add a word, or name a guide, to narrow it (or ask for up to ${GUIDE_READ.maxMatches} with limit).`
        : undefined;
  return { query: input.query, total, matches, ...(note ? { note } : {}) };
}
