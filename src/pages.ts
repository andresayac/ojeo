import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SecretBox } from './crypto.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { parseSite } from './shares.js';
import { ZipReader, type ZipErrors } from './zip.js';

/**
 * Pages made outside the platform: a report someone already has (written with
 * an AI chat, exported from another tool), with its own HTML, styles and code,
 * published as a dashboard. It comes as one HTML file, a folder or a zip.
 *
 * Its files are kept as they came, the same files once per team, and served
 * under an address that names them and expires (a signed token), so whoever
 * may open the dashboard (a member, a share link, a site it is embedded in)
 * gets them without a session. Each file is served with a policy that sandboxes
 * it into an opaque origin: the page never reaches the platform's session, its
 * cookies or its API, and runs in a frame of its own.
 *
 * Until a team lead allows it, a page runs closed: its own files only, no other
 * site, no link that opens a window. Allowed, it may also load from the sites
 * it names (a CDN, a service of the team) and open links. A new upload is a
 * new set of files, closed again until allowed.
 *
 * The page reads the team's data through the platform (PAGE_BRIDGE): the
 * dashboard's data sources, with its filters, read as whoever looks at it,
 * like any dashboard. A manifest says which: platform.json beside the page, or
 * <script type="application/json" id="platform"> in its HTML.
 */

export const PAGE_LIMITS = {
  files: 200,
  /** All the files together, unpacked. */
  bytes: 10 * 1024 * 1024,
  file: 5 * 1024 * 1024,
  sites: 10,
  /** Characters of a file's path inside the page. */
  path: 200,
} as const;

/** The largest upload of a page: its files in base64 (a third more than the bytes), and room for the rest of the request. */
export const MAX_PAGE_UPLOAD_BYTES = Math.ceil((PAGE_LIMITS.bytes * 4) / 3) + 1024 * 1024;

/** How long an address of a page's files works: a day, renewed each time the dashboard is read. */
export const PAGE_TOKEN_SECONDS = 24 * 3600;

/** The file every page's HTML loads first: the platform's side of the page (PAGE_BRIDGE). */
export const BRIDGE_FILE = '__platform.js';
export const MANIFEST_FILE = 'platform.json';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

/** The type a page's file is served with, by its extension; null for kinds a page cannot carry. */
export function pageFileType(path: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return ext && Object.hasOwn(TYPES, ext) ? TYPES[ext]! : null;
}

const isHtml = (path: string) => /\.html?$/i.test(path);

export interface PageFile {
  path: string;
  content: Buffer;
}

export type SkipReason = 'type' | 'too_large' | 'hidden' | 'path';

/** A page as uploaded: its files, the one opened first, and those left out with why. */
export interface ReadPage {
  files: PageFile[];
  entry: string;
  skipped: { path: string; reason: SkipReason }[];
}

/**
 * A file's path inside the page, as an address names it: forward slashes, no
 * leading slash, no "." or ".." steps and nothing an address would read
 * otherwise. Null when it cannot be one.
 */
export function cleanPath(raw: string): string | null {
  const parts = raw.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) return null;
  const path = parts.join('/');
  // Characters an address reads as something else (a query, a fragment, an escape) or that no system names a file with.
  if (path.length > PAGE_LIMITS.path || /[\u0000-\u001f\u007f?#%\\"<>|*:]/.test(path)) return null;
  return path;
}

/** A dot file or a folder of a system (.DS_Store, __MACOSX, .git): not part of the page. */
const hiddenPath = (path: string) => path.split('/').some((p) => p.startsWith('.') || p === '__MACOSX');

const zipErrors: ZipErrors = {
  damaged: () => new UserError('The zip could not be read: it is damaged. Make it again and try once more.', 'invalid', 'page.bad_zip'),
  tooLarge: () =>
    new UserError(`The page unpacks to more than ${PAGE_LIMITS.bytes / 1024 / 1024} MB.`, 'invalid', 'page.too_large', { p1: `${PAGE_LIMITS.bytes / 1024 / 1024} MB` }),
  zip64: () => new UserError('The zip uses a format (ZIP64) the platform does not read. Make it again with fewer or smaller files.', 'invalid', 'page.bad_zip'),
  encrypted: () => new UserError('The zip is protected with a password. Make it without one.', 'invalid', 'page.bad_zip'),
};

/**
 * The files of an upload: each one checked (its path, its kind, its size),
 * the folder they share taken off their paths, and the HTML file opened first
 * found: index.html, or the only HTML file at the top.
 */
export function readPage(input: { files?: { path: string; content: Buffer }[]; zip?: Buffer }): ReadPage {
  const raw: { path: string; read: () => Buffer; size?: number }[] = [];
  if (input.zip) {
    const zip = new ZipReader(input.zip, { budget: PAGE_LIMITS.bytes, maxEntries: PAGE_LIMITS.files * 5, errors: zipErrors });
    for (const name of zip.names()) if (!name.endsWith('/')) raw.push({ path: name, read: () => zip.get(name)! });
  } else {
    for (const f of input.files ?? []) raw.push({ path: f.path, read: () => f.content, size: f.content.length });
  }
  const skipped: ReadPage['skipped'] = [];
  const picked: { path: string; read: () => Buffer; size?: number }[] = [];
  for (const r of raw) {
    const path = cleanPath(r.path);
    if (!path) skipped.push({ path: r.path.slice(0, PAGE_LIMITS.path), reason: 'path' });
    else if (hiddenPath(path)) skipped.push({ path, reason: 'hidden' });
    else if (!pageFileType(path)) skipped.push({ path, reason: 'type' });
    else picked.push({ ...r, path });
  }
  // A folder (or a zip of one) names every file under it: the page is what is inside.
  const first = picked[0]?.path.split('/')[0];
  const shared = first !== undefined && picked.length > 0 && picked.every((p) => p.path.startsWith(`${first}/`)) ? `${first}/` : '';
  const files: PageFile[] = [];
  let total = 0;
  for (const p of picked) {
    const path = p.path.slice(shared.length);
    if (p.size !== undefined && p.size > PAGE_LIMITS.file) {
      skipped.push({ path, reason: 'too_large' });
      continue;
    }
    const content = p.read();
    if (content.length > PAGE_LIMITS.file) {
      skipped.push({ path, reason: 'too_large' });
      continue;
    }
    total += content.length;
    if (total > PAGE_LIMITS.bytes) throw zipErrors.tooLarge();
    files.push({ path, content });
  }
  if (files.length > PAGE_LIMITS.files) {
    throw new UserError(`A page has at most ${PAGE_LIMITS.files} files; this one has ${files.length}.`, 'invalid', 'page.too_many_files', { p1: PAGE_LIMITS.files, p2: files.length });
  }
  const top = files.filter((f) => !f.path.includes('/') && isHtml(f.path));
  const entry = files.find((f) => f.path.toLowerCase() === 'index.html')?.path ?? (top.length === 1 ? top[0]!.path : null);
  if (!entry) {
    throw new UserError(
      top.length
        ? `Name the page's first HTML file index.html: there are several (${top.map((f) => f.path).join(', ')}).`
        : 'The page needs an HTML file: index.html, at the top of the folder or zip.',
      'invalid',
      'page.no_entry',
    );
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, entry, skipped };
}

/** What a page says about itself: its title, its data and filters (as a dashboard declares them), the sites it reaches. */
export const PageManifestSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  filters: z.array(z.unknown()).max(10).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  drill: z.record(z.string(), z.unknown()).optional(),
  sites: z.array(z.string().max(200)).max(PAGE_LIMITS.sites).optional(),
});
export type PageManifest = z.infer<typeof PageManifestSchema>;

const INLINE_MANIFEST = /<script\b(?=[^>]*\bid\s*=\s*["']platform["'])(?=[^>]*\btype\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script\s*>/i;

/** The manifest of a page: platform.json at its top, else the one in its first HTML file, else none. */
export function manifestOf(page: Pick<ReadPage, 'files' | 'entry'>): PageManifest {
  const file = page.files.find((f) => f.path === MANIFEST_FILE);
  let text: string | undefined = file?.content.toString('utf8');
  let where = MANIFEST_FILE;
  if (text === undefined) {
    const html = page.files.find((f) => f.path === page.entry)?.content.toString('utf8') ?? '';
    text = INLINE_MANIFEST.exec(html)?.[1];
    where = `<script id="platform"> in ${page.entry}`;
  }
  if (text === undefined || !text.trim()) return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UserError(`The page's manifest (${where}) is not valid JSON.`, 'invalid', 'page.bad_manifest', { p1: where });
  }
  const parsed = PageManifestSchema.safeParse(json);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`).join('; ');
    throw new UserError(`The page's manifest (${where}) has problems: ${problems}.`, 'invalid', 'page.bad_manifest', { p1: where });
  }
  return parsed.data;
}

/** The sites a page names, each as its origin; refused with the ones that are not sites. */
export function pageSites(list: readonly string[]): string[] {
  if (list.length > PAGE_LIMITS.sites) throw new UserError(`A page reaches at most ${PAGE_LIMITS.sites} sites.`, 'invalid', 'page.too_many_sites', { p1: PAGE_LIMITS.sites });
  const wrong = list.filter((s) => !parseSite(s));
  if (wrong.length) {
    throw new UserError(
      `These are not sites: ${wrong.join(', ')}. Write each as its address without a path, such as https://cdn.jsdelivr.net.`,
      'invalid',
      'page.bad_site',
      { p1: wrong.join(', ') },
    );
  }
  return [...new Set(list.map((s) => parseSite(s)!))].sort();
}

/** The title an HTML file gives itself, if any. */
export function htmlTitle(html: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const text = m?.[1]
    ?.replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 120) : null;
}

/** The same files, first file and sites hash the same: an identical upload reuses what is kept, and whether it is allowed. */
function bundleHash(page: Pick<ReadPage, 'files' | 'entry'>, sites: readonly string[]): string {
  const h = createHash('sha256');
  h.update(`entry:${page.entry}\nsites:${sites.join(',')}\n`);
  for (const f of page.files) h.update(`${f.path}\n${createHash('sha256').update(f.content).digest('hex')}\n`);
  return h.digest('hex');
}

export interface BundleInfo {
  id: string;
  entry: string;
  sites: string[];
  size: number;
  files: number;
  approved: boolean;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
}

/** Keeps a page's files for a team, or finds the same files kept already. */
export async function storeBundle(db: Db, who: { teamId: string; userId: string }, page: ReadPage, sites: string[]): Promise<{ id: string; approved: boolean }> {
  const sha = bundleHash(page, sites);
  const known = async () => (await db.query<{ id: string; approved_at: unknown }>('SELECT id, approved_at FROM page_bundles WHERE team_id = $1 AND sha256 = $2', [who.teamId, sha]))[0];
  const found = await known();
  if (found) return { id: found.id, approved: found.approved_at !== null };
  const id = randomUUID();
  const size = page.files.reduce((n, f) => n + f.content.length, 0);
  const stored = await db.transaction(async (tx) => {
    const rows = await tx.query(
      `INSERT INTO page_bundles (id, team_id, sha256, entry, sites, size, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (team_id, sha256) DO NOTHING RETURNING id`,
      [id, who.teamId, sha, page.entry, sites, size, who.userId],
    );
    if (!rows.length) return false;
    for (const f of page.files) await tx.query('INSERT INTO page_bundle_files (bundle_id, path, content) VALUES ($1, $2, $3)', [id, f.path, f.content]);
    return true;
  });
  if (stored) return { id, approved: false };
  // The same files were kept a moment ago by another upload.
  const again = await known();
  if (!again) throw new Error('The page could not be kept.');
  return { id: again.id, approved: again.approved_at !== null };
}

const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** A team's page files: what they are and whether a lead allowed them; null when the team has no such files. */
export async function bundleInfo(db: Db, bundle: string, teamId?: string): Promise<BundleInfo | null> {
  if (!/^[0-9a-f-]{36}$/.test(bundle)) return null;
  const rows = await db.query<{
    id: string;
    entry: string;
    sites: string[];
    size: number;
    files: string | number;
    approved_at: unknown;
    approved_name: string | null;
    created_at: unknown;
  }>(
    `SELECT b.id, b.entry, b.sites, b.size, b.approved_at, b.created_at, u.name AS approved_name,
            (SELECT count(*) FROM page_bundle_files f WHERE f.bundle_id = b.id) AS files
       FROM page_bundles b LEFT JOIN users u ON u.id = b.approved_by
      WHERE b.id = $1 ${teamId ? 'AND b.team_id = $2' : ''}`,
    teamId ? [bundle, teamId] : [bundle],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    entry: r.entry,
    sites: r.sites ?? [],
    size: Number(r.size),
    files: Number(r.files),
    approved: r.approved_at !== null,
    approved_by: r.approved_name,
    approved_at: iso(r.approved_at),
    created_at: iso(r.created_at)!,
  };
}

/** The list of a page's files, with their sizes. */
export async function bundleFileList(db: Db, bundle: string): Promise<{ path: string; size: number }[]> {
  const rows = await db.query<{ path: string; size: number }>('SELECT path, octet_length(content) AS size FROM page_bundle_files WHERE bundle_id = $1 ORDER BY path', [bundle]);
  return rows.map((r) => ({ path: r.path, size: Number(r.size) }));
}

export async function bundleFile(db: Db, bundle: string, path: string): Promise<Buffer | null> {
  const rows = await db.query<{ content: Uint8Array }>('SELECT content FROM page_bundle_files WHERE bundle_id = $1 AND path = $2', [bundle, path]);
  return rows[0] ? Buffer.from(rows[0].content) : null;
}

/** Every file of a page, to draw it on the server. */
export async function bundleFiles(db: Db, bundle: string): Promise<PageFile[]> {
  const rows = await db.query<{ path: string; content: Uint8Array }>('SELECT path, content FROM page_bundle_files WHERE bundle_id = $1', [bundle]);
  return rows.map((r) => ({ path: r.path, content: Buffer.from(r.content) }));
}

/** A team lead allows a page's files: it may then reach the sites it names and open links. */
export async function approveBundle(db: Db, who: { teamId: string; userId: string; role: string }, bundle: string): Promise<BundleInfo> {
  if (who.role !== 'lead') throw new UserError('Only a team lead allows a page made outside the platform.', 'forbidden', 'page.lead_only');
  const rows = await db.query('UPDATE page_bundles SET approved_by = $3, approved_at = now() WHERE id = $1 AND team_id = $2 AND approved_at IS NULL RETURNING id', [
    bundle,
    who.teamId,
    who.userId,
  ]);
  const info = await bundleInfo(db, bundle, who.teamId);
  if (!info) throw new UserError('There are no such page files in this team.', 'not_found', 'page.not_found');
  if (!rows.length && !info.approved) throw new UserError('The page files could not be allowed.', 'invalid', 'page.not_allowed');
  return info;
}

/**
 * Pages of a team waiting for a lead: files no lead allowed yet that the
 * latest draft of a dashboard draws. A lead reviews them in the team's
 * settings, even in a draft only its owner sees: until then nobody else may.
 */
export async function pendingPages(db: Db, teamId: string) {
  const rows = await db.query<{ id: string; entry: string; sites: string[]; size: number; created_at: unknown; slug: string; title: string; owner: string | null }>(
    `SELECT b.id, b.entry, b.sites, b.size, b.created_at, d.slug, v.doc->>'title' AS title, u.name AS owner
       FROM page_bundles b
       JOIN dashboards d ON d.team_id = b.team_id AND d.archived_at IS NULL
       JOIN dashboard_versions v ON v.dashboard_id = d.id AND v.version = d.draft_version AND v.doc->'page'->>'bundle' = b.id::text
       LEFT JOIN users u ON u.id = d.owner_id
      WHERE b.team_id = $1 AND b.approved_at IS NULL
      ORDER BY b.created_at DESC`,
    [teamId],
  );
  return Promise.all(
    rows.map(async (r) => ({
      bundle: r.id,
      dashboard: r.slug,
      title: r.title,
      owner: r.owner,
      uploaded_at: iso(r.created_at)!,
      entry: r.entry,
      sites: r.sites ?? [],
      size: Number(r.size),
      files: await bundleFileList(db, r.id),
    })),
  );
}

/** Page files no version of any dashboard draws any more, kept a day in case an upload is still on its way. */
export async function sweepBundles(db: Db): Promise<number> {
  const rows = await db.query(
    `DELETE FROM page_bundles b
      WHERE b.created_at < now() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM dashboard_versions v WHERE v.doc->'page'->>'bundle' = b.id::text)
      RETURNING 1`,
  );
  return rows.length;
}

// ---- the address of a page's files -----------------------------------------------

export interface PageGrant {
  bundle: string;
  /** Inside a share link: its start, so the sites the link may be embedded in may show the page too. */
  link?: string | undefined;
  /** Seconds since 1970 when the address stops working. */
  exp: number;
}

const TOKEN_PURPOSE = 'page-files';

/** An address for a page's files: what it grants, signed. */
export function pageToken(box: SecretBox, grant: Omit<PageGrant, 'exp'>, seconds = PAGE_TOKEN_SECONDS, now = Date.now()): string {
  const body = Buffer.from(
    JSON.stringify({ b: grant.bundle, e: Math.floor(now / 1000) + seconds, ...(grant.link ? { l: grant.link } : {}) }),
    'utf8',
  ).toString('base64url');
  return `${body}.${box.mac(TOKEN_PURPOSE, body)}`;
}

/** What an address grants, or null when it is not one, was changed or expired. */
export function readPageToken(box: SecretBox, token: string, now = Date.now()): PageGrant | null {
  const m = /^([A-Za-z0-9_-]{10,400})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return null;
  const expected = box.mac(TOKEN_PURPOSE, m[1]!);
  if (expected.length !== m[2]!.length || !timingSafe(expected, m[2]!)) return null;
  try {
    const v = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as { b?: unknown; e?: unknown; l?: unknown };
    if (typeof v.b !== 'string' || typeof v.e !== 'number' || v.e * 1000 < now) return null;
    return { bundle: v.b, exp: v.e, ...(typeof v.l === 'string' ? { link: v.l } : {}) };
  } catch {
    return null;
  }
}

function timingSafe(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Where a page's files are served: the first one's address, and the folder all of them sit in. */
export function pageAddress(token: string, entry: string): string {
  return `/page/${token}/${entry.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The policy each file of a page is served with. It sandboxes the page into an
 * opaque origin, whatever frames it (or none: opened at its address): no
 * session, no cookies, no storage of the platform's. Its own files, under the
 * address's folder, are all it loads; allowed, also the sites it names, and
 * links may open a window. It never submits a form, frames other pages, or is
 * framed but by the platform (and the sites a share link is embedded in).
 */
export function pageCsp(input: { folder: string; open: boolean; sites: readonly string[]; ancestors: readonly string[] }): string {
  const own = [input.folder, ...(input.open ? input.sites : [])].join(' ');
  return [
    "default-src 'none'",
    `script-src ${own} 'unsafe-inline' 'unsafe-eval'`,
    `style-src ${own} 'unsafe-inline'`,
    `img-src ${own} data: blob:`,
    `font-src ${own} data:`,
    `media-src ${own} data: blob:`,
    `connect-src ${own}`,
    "worker-src blob:",
    "frame-src 'none'",
    `base-uri ${input.folder}`,
    "form-action 'none'",
    `frame-ancestors 'self'${input.ancestors.map((s) => ` ${s}`).join('')}`,
    `sandbox allow-scripts allow-downloads${input.open ? ' allow-popups allow-popups-to-escape-sandbox' : ''}`,
  ].join('; ');
}

/** The iframe's sandbox for a page: the same flags its policy gives. */
export const pageSandbox = (open: boolean) => `allow-scripts allow-downloads${open ? ' allow-popups allow-popups-to-escape-sandbox' : ''}`;

/**
 * A page's HTML with the platform's script loaded first: after <head>, or
 * where the document starts when it has none.
 */
export function withBridge(html: string, src: string): string {
  const tag = `<script src="${src}"></script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${tag}</head>` + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + tag + html.slice(doctype[0].length);
  return tag + html;
}

/**
 * The platform's side of a page, loaded before the page's own scripts. It
 * gives the page window.platform:
 *
 *   platform.onData(fn)    calls fn now (when the data is there) and each time
 *                          it changes (a filter, a refresh) with the state:
 *                          { data, filters, locale, theme, currency, loading }.
 *                          data.<source> is { columns, rows, truncated }, rows
 *                          as objects ({ campaign: 'Spring', leads: 42 }), or
 *                          { error } when that source failed. Returns a function
 *                          that stops the calls.
 *   platform.ready         a promise of the first state.
 *   platform.state         the last state, or null before the first.
 *   platform.drill(name, inputs)   opens a detail list the page declares.
 *   platform.download(source)     downloads a data source as CSV.
 *
 * It tells the platform the page's height, so the frame grows with it, and
 * stops growing a page that grows with its own frame (height: 100vh plus a
 * margin) instead of growing forever.
 */
export const PAGE_BRIDGE = `(function () {
  'use strict';
  if (window.platform) return;
  // In its sandbox the page has no storage: reading localStorage throws, and a
  // page that remembers a choice there would stop. It gets storage that lasts
  // as long as the page is open.
  function memoryStorage() {
    var items = {};
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(items, k) ? items[k] : null; },
      setItem: function (k, v) { items[String(k)] = String(v); },
      removeItem: function (k) { delete items[k]; },
      clear: function () { items = {}; },
      key: function (i) { var keys = Object.keys(items); return i < keys.length ? keys[i] : null; },
      get length() { return Object.keys(items).length; }
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { window[name].getItem('pt'); } catch (e) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (e2) {}
    }
  });
  var listeners = [];
  var state = null;
  var resolveReady;
  var ready = new Promise(function (resolve) { resolveReady = resolve; });
  function send(message) { try { window.parent.postMessage(message, '*'); } catch (e) {} }
  function table(source) {
    if (!source || typeof source !== 'object') return { columns: [], rows: [], truncated: false, error: 'No data.' };
    if (source.error) return { columns: [], rows: [], truncated: false, error: String(source.error) };
    var columns = Array.isArray(source.columns) ? source.columns : [];
    var names = columns.map(function (c) { return c && c.name; });
    var rows = (Array.isArray(source.rows) ? source.rows : []).map(function (row) {
      var o = {};
      for (var i = 0; i < names.length; i++) o[names[i]] = row[i];
      return o;
    });
    return { columns: columns, rows: rows, truncated: !!source.truncated };
  }
  function deliver(s) {
    var data = {};
    var given = s.data && typeof s.data === 'object' ? s.data : {};
    Object.keys(given).forEach(function (k) { data[k] = table(given[k]); });
    state = Object.freeze({
      data: data,
      filters: s.filters && typeof s.filters === 'object' ? s.filters : {},
      locale: typeof s.locale === 'string' ? s.locale : 'en-US',
      theme: s.theme === 'dark' ? 'dark' : 'light',
      currency: typeof s.currency === 'string' ? s.currency : 'USD',
      loading: !!s.loading
    });
    document.documentElement.setAttribute('data-theme', state.theme);
    resolveReady(state);
    listeners.slice().forEach(function (fn) { try { fn(state); } catch (err) { console.error(err); } });
    requestAnimationFrame(function () { measure(); send({ type: 'rendered' }); });
  }
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var d = event.data;
    if (d && d.type === 'pt-page' && d.state && typeof d.state === 'object') deliver(d.state);
  });
  window.platform = Object.freeze({
    version: 1,
    ready: ready,
    get state() { return state; },
    onData: function (fn) {
      if (typeof fn !== 'function') return function () {};
      listeners.push(fn);
      if (state) { try { fn(state); } catch (err) { console.error(err); } }
      return function () { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
    },
    drill: function (name, inputs, title) {
      var values = {};
      // A list (for a list parameter of the detail list's dataset) goes one value per line.
      Object.keys(inputs || {}).forEach(function (k) { var v = inputs[k]; if (v !== null && v !== undefined) values[k] = Array.isArray(v) ? v.map(String).join('\\n') : String(v); });
      send({ type: 'drill', name: String(name), inputs: values, title: title ? String(title) : undefined });
    },
    download: function (source) { send({ type: 'download', source: String(source) }); }
  });

  // The page's height, for the frame. A page as tall as its frame plus something
  // (height: 100vh and a margin) would grow with each answer: after a few equal
  // steps up in a row, it stops growing.
  var last = 0, step = 0, steps = 0, frozen = false;
  function height() {
    var body = document.body;
    var html = document.documentElement;
    return Math.ceil(Math.max(html.getBoundingClientRect().height, body ? body.scrollHeight : 0));
  }
  function measure() {
    var h = height();
    if (!h || h === last) return;
    if (h > last && last > 0) {
      var grew = h - last;
      if (Math.abs(grew - step) <= 2) steps++; else steps = 1;
      step = grew;
      if (steps >= 4) frozen = true;
      if (frozen) return;
    } else {
      steps = 0;
      frozen = false;
    }
    last = h;
    send({ type: 'height', height: h });
  }
  function watch() {
    measure();
    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () { measure(); });
      ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
  else watch();
  window.addEventListener('load', measure);
  send({ type: 'ready' });
})();
`;
