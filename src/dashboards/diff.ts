import { splitBlocks, type DashboardDoc } from './validate.js';

/** What changed between two versions of a dashboard, block by block. */
export interface BlockChanges {
  added: string[];
  changed: string[];
  removed: string[];
  /** Title, description, filters, tabs, data sources or detail lists changed. */
  settings: boolean;
}

/** A version split into what a diff compares, so a list of versions parses each page once. */
export interface ParsedVersion {
  blocks: Map<string, string>;
  settings: string;
}

function blocks(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of splitBlocks(html)) out.set(b.name, html.slice(b.start, b.end).replace(/\s+/g, ' ').trim());
  return out;
}

/** Objects with their keys sorted: a stored page (jsonb reorders keys) compares equal to the same page in memory. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

function settingsOf(doc: DashboardDoc): string {
  const { html: _html, ...rest } = doc;
  return JSON.stringify(canonical(rest));
}

export function parseVersion(doc: DashboardDoc): ParsedVersion {
  return { blocks: blocks(doc.html), settings: settingsOf(doc) };
}

export function diffParsed(before: ParsedVersion | null, after: ParsedVersion): BlockChanges {
  const a = before?.blocks ?? new Map<string, string>();
  const b = after.blocks;
  const changes: BlockChanges = { added: [], changed: [], removed: [], settings: before ? before.settings !== after.settings : false };
  for (const [name, html] of b) {
    const old = a.get(name);
    if (old === undefined) changes.added.push(name);
    else if (old !== html) changes.changed.push(name);
  }
  for (const name of a.keys()) if (!b.has(name)) changes.removed.push(name);
  return changes;
}

export function diffDashboards(before: DashboardDoc | null, after: DashboardDoc): BlockChanges {
  return diffParsed(before ? parseVersion(before) : null, parseVersion(after));
}

/** True when two versions show the same page. */
export function isEmptyChange(c: BlockChanges): boolean {
  return !c.added.length && !c.changed.length && !c.removed.length && !c.settings;
}
