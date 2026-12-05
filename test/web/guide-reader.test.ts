import { describe, expect, it } from 'vitest';
import {
  buildTree,
  COLLAPSE_AT,
  compactSize,
  findAnchor,
  guideIndex,
  guideUrl,
  highlight,
  linkTarget,
  nextAfter,
  outlineOf,
  readingLine,
  resolveGuidePath,
  startExpanded,
  tokensOf,
  treeOrder,
  treeRows,
  type TreeRow,
} from '../../web/src/guideReader';
import { parseMarkdown } from '../../web/src/markdown';

/**
 * What the guide reader works out from a guide: its tree, which words of a
 * file link to another file, the outline of a file, what the assistant reads
 * of it, and where a search found its words in a line.
 */

const file = (path: string, size = 100, mentioned = true) => ({ path, size, mentioned });
const columns = Array.from({ length: COLLAPSE_AT + 1 }, (_, i) => file(`model/columns/col-${i + 1}.md`, 10));
const FILES = [
  file('references/rules.md', 400),
  file('references/handbook.md', 50_000),
  file('references/old.md', 200, false),
  file('sql/orders.sql', 150),
  file('notes.md', 80, false),
  file('model/overview.md', 120),
  ...columns,
];

/** A row as a short line: the depth in spaces, then the folder (with /) or the file. */
const show = (rows: TreeRow[]) =>
  rows.map((r) => (r.kind === 'skill' ? 'SKILL.md' : `${' '.repeat(r.depth)}${r.kind === 'folder' ? `${r.folder.name}/${r.expanded ? '' : ' +'}` : r.file.name}`));

describe('the tree of a guide', () => {
  const tree = buildTree(FILES);

  it('puts folders before files and counts what each folder holds, numbers in order', () => {
    expect(tree.folders.map((d) => d.name)).toEqual(['model', 'references', 'sql']);
    expect(tree.files.map((f) => f.name)).toEqual(['notes.md']);
    const model = tree.folders[0]!;
    expect(model).toMatchObject({ path: 'model', count: COLLAPSE_AT + 2, size: 120 + 10 * (COLLAPSE_AT + 1) });
    // col-2 before col-10, as people count.
    expect(model.folders[0]!.files.slice(0, 3).map((f) => f.name)).toEqual(['col-1.md', 'col-2.md', 'col-3.md']);
    expect(tree.count).toBe(FILES.length);
  });

  it('starts with folders of many files collapsed, except the one holding the file on screen', () => {
    const open = startExpanded(tree);
    expect([...open].sort()).toEqual(['model', 'references', 'sql']);
    expect(show(treeRows(tree, { expanded: open }))).toEqual([
      'SKILL.md',
      'model/',
      ' columns/ +',
      ' overview.md',
      'references/',
      ' handbook.md',
      ' old.md',
      ' rules.md',
      'sql/',
      ' orders.sql',
      'notes.md',
    ]);
    expect(startExpanded(tree, 'model/columns/col-3.md').has('model/columns')).toBe(true);
  });

  it('shows only what is under open folders', () => {
    const rows = treeRows(tree, { expanded: new Set(['sql']) });
    expect(show(rows)).toEqual(['SKILL.md', 'model/ +', 'references/ +', 'sql/', ' orders.sql', 'notes.md']);
  });

  it('filters by the words of a path as typed, opening the folders that hold what passes', () => {
    expect(show(treeRows(tree, { expanded: new Set(), filter: 'RULES' }))).toEqual(['references/', ' rules.md']);
    expect(show(treeRows(tree, { expanded: new Set(), filter: 'col-1' }))).toEqual(['model/', ' columns/', '  col-1.md', '  col-10.md', '  col-11.md', '  col-12.md', '  col-13.md']);
    expect(show(treeRows(tree, { expanded: new Set(), filter: 'skill' }))).toEqual(['SKILL.md']);
    expect(treeRows(tree, { expanded: new Set(), filter: 'nothing like it' })).toEqual([]);
  });

  it('shows the files nothing mentions, alone or with a filter', () => {
    expect(show(treeRows(tree, { expanded: new Set(), unmentioned: true }))).toEqual(['references/', ' old.md', 'notes.md']);
    expect(show(treeRows(tree, { expanded: new Set(), unmentioned: true, filter: 'notes' }))).toEqual(['notes.md']);
  });

  it('opens the next file once one is deleted, else the one before, else the instructions', () => {
    const order = treeOrder(tree);
    expect(order[0]).toBe('model/columns/col-1.md');
    expect(order.at(-1)).toBe('notes.md');
    expect(nextAfter(order, 'references/old.md')).toBe('references/rules.md');
    expect(nextAfter(order, 'notes.md')).toBe('sql/orders.sql');
    expect(nextAfter(['only.md'], 'only.md')).toBeNull();
  });
});

describe('links between the files of a guide', () => {
  const index = guideIndex(FILES.map((f) => f.path).concat('archive/rules.md'));
  const go = (ref: string, from = 'SKILL.md') => resolveGuidePath(ref, from, index);

  it('follows paths from the guide’s top folder or from the file they are written in', () => {
    expect(go('references/rules.md')).toEqual({ kind: 'file', path: 'references/rules.md' });
    expect(go('./references/rules.md')).toEqual({ kind: 'file', path: 'references/rules.md' });
    expect(go('handbook.md', 'references/rules.md')).toEqual({ kind: 'file', path: 'references/handbook.md' });
    expect(go('../sql/orders.sql', 'references/rules.md')).toEqual({ kind: 'file', path: 'sql/orders.sql' });
    expect(go('sql/orders.sql', 'references/rules.md')).toEqual({ kind: 'file', path: 'sql/orders.sql' });
    expect(go('/sql/orders.sql', 'references/rules.md')).toEqual({ kind: 'file', path: 'sql/orders.sql' });
    expect(go('SKILL.md', 'references/rules.md')).toEqual({ kind: 'file', path: 'SKILL.md' });
  });

  it('keeps the section after # to go to it', () => {
    expect(go('references/handbook.md#3-returns')).toEqual({ kind: 'file', path: 'references/handbook.md', anchor: '3-returns' });
  });

  it('shows a folder in the tree, with or without its final slash', () => {
    expect(go('model/columns/')).toEqual({ kind: 'folder', path: 'model/columns' });
    expect(go('model/columns')).toEqual({ kind: 'folder', path: 'model/columns' });
    expect(go('columns/', 'model/overview.md')).toEqual({ kind: 'folder', path: 'model/columns' });
    // A file named with a final slash is not that file.
    expect(go('sql/orders.sql/')).toBeNull();
  });

  it('follows a bare file name only when one file has it', () => {
    expect(go('orders.sql')).toEqual({ kind: 'file', path: 'sql/orders.sql' });
    // Two files are rules.md: from the top folder, a bare name says nothing.
    expect(go('rules.md')).toBeNull();
  });

  it('leaves alone what is not a path of the guide', () => {
    for (const text of ['missing.md', 'references/missing.md', '../../etc/passwd', 'SELECT * FROM orders', 'orders', 'valid_sales', 'http://example.com/a.md', 'C:/x.md', '//cdn/x.md', '']) {
      expect(go(text)).toBeNull();
    }
  });

  it('opens web pages in a new tab, sections of the page, and files; anything else goes nowhere', () => {
    const link = (href: string, text = 'words', from = 'SKILL.md') => linkTarget({ href, text }, from, index);
    expect(link('https://example.com/style')).toEqual({ kind: 'web', href: 'https://example.com/style' });
    expect(link('#refunds')).toEqual({ kind: 'anchor', anchor: 'refunds' });
    expect(link('references/rules.md')).toEqual({ kind: 'file', path: 'references/rules.md' });
    // An address the guide does not have, named by words that are a path of the guide: the words win.
    expect(link('old/place.md', '`sql/orders.sql`')).toEqual({ kind: 'file', path: 'sql/orders.sql' });
    for (const unsafe of ['javascript:alert(1)', 'data:text/html,x', 'mailto:team@example.com', 'vbscript:x', 'missing.md', '#']) {
      expect(link(unsafe)).toBeNull();
    }
  });

  it('opens a file at an address that keeps the slashes of its path', () => {
    expect(guideUrl('acme/sales', 'sales-guide')).toBe('/admin/t/acme/sales?tab=guides&guide=sales-guide');
    expect(guideUrl('acme/sales', 'sales-guide', 'references/año 2.md')).toBe('/admin/t/acme/sales?tab=guides&guide=sales-guide&file=references/a%C3%B1o%202.md');
    expect(guideUrl('acme/sales', 'sales-guide', 'SKILL.md')).toBe('/admin/t/acme/sales?tab=guides&guide=sales-guide');
  });
});

describe('the outline of a document', () => {
  const blocks = parseMarkdown('# Handbook\n\n## 3. Returns\ntext\n### Examples\n## 4. **Sesión** de ventas\n### Examples\n> # not in the outline');

  it('lists the headings with their level, words without marks, line, and ids that do not repeat', () => {
    expect(outlineOf(blocks)).toEqual([
      { id: 'gh-handbook', level: 1, text: 'Handbook', line: 1 },
      { id: 'gh-3-returns', level: 2, text: '3. Returns', line: 3 },
      { id: 'gh-examples', level: 3, text: 'Examples', line: 5 },
      { id: 'gh-4-sesion-de-ventas', level: 2, text: '4. Sesión de ventas', line: 6 },
      { id: 'gh-examples-2', level: 3, text: 'Examples', line: 7 },
    ]);
  });

  it('finds the heading an anchor names, written as most sites write it, with accents or encoded', () => {
    const outline = outlineOf(blocks);
    expect(findAnchor(outline, '3-returns')?.line).toBe(3);
    expect(findAnchor(outline, 'examples-2')?.line).toBe(7);
    expect(findAnchor(outline, '4-sesión-de-ventas')?.line).toBe(6);
    expect(findAnchor(outline, '4-sesi%C3%B3n-de-ventas')?.line).toBe(6);
    expect(findAnchor(outline, 'pricing')).toBeUndefined();
  });
});

describe('what the assistant reads of a file', () => {
  it('counts about four characters a token, in two figures', () => {
    expect(tokensOf(9_200)).toBe(2_300);
    expect(tokensOf(84_500)).toBe(21_000);
    expect(tokensOf(150)).toBe(38);
    expect(tokensOf(1)).toBe(1);
  });

  it('says it in one line, by how read_guide gives the file', () => {
    expect(readingLine(9_200, 'whole', 'en')).toBe('≈ 2,300 tokens · the assistant reads it whole');
    expect(readingLine(84_000, 'outline', 'en')).toBe('≈ 21,000 tokens · the assistant reads its outline, then one section');
    expect(readingLine(60_000, 'lines', 'en')).toBe('≈ 15,000 tokens · the assistant reads its start, then the lines it needs');
    expect(readingLine(4_000, 'instructions', 'en')).toBe('≈ 1,000 tokens · the assistant reads it whole each time it uses the guide');
  });

  it('writes sizes in a few figures for the tree', () => {
    expect([312, 2_345, 48_210, 1_234_567].map((n) => compactSize(n, 'en'))).toEqual(['312', '2.3k', '48k', '1.2M']);
  });
});

describe('the words a search found, marked in a line', () => {
  const marked = (text: string, words: string[]) => highlight(text, words).map((p) => (p.hit ? `[${p.text}]` : p.text)).join('');

  it('marks every word, without regard to case or accents, and keeps the line as written', () => {
    expect(marked('La Sesión de ventas: la primera SESIÓN cuenta.', ['sesion', 'primera'])).toBe('La [Sesión] de ventas: la [primera] [SESIÓN] cuenta.');
    expect(marked('Refunds by week', ['refund', 'week'])).toBe('[Refund]s by [week]');
  });

  it('joins words that touch and leaves a line without them whole', () => {
    expect(highlight('orderstatus', ['order', 'status'])).toEqual([{ text: 'orderstatus', hit: true }]);
    expect(highlight('nothing here', ['refund'])).toEqual([{ text: 'nothing here', hit: false }]);
    expect(highlight('any', [])).toEqual([{ text: 'any', hit: false }]);
  });

  it('gives text, never markup: a line holding HTML stays text', () => {
    const pieces = highlight('<img src=x onerror=alert(1)> refund', ['refund']);
    expect(pieces).toEqual([
      { text: '<img src=x onerror=alert(1)> ', hit: false },
      { text: 'refund', hit: true },
    ]);
  });
});
