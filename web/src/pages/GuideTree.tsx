import { Fragment, useEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { BookOpen, ChevronRight, File, FileCode, FileJson, FileSpreadsheet, FileText, Folder, FolderOpen, type LucideIcon } from 'lucide-react';
import type { GuideSearch } from '../api';
import { compactSize, highlight, isMarkdownFile, type TreeRow } from '../guideReader';
import { currentLanguage, plural, t } from '../i18n';
import { ErrorText, Icon } from '../ui';
import { SKILL_FILE } from '../../../src/shared/skill';

/**
 * The guide reader's side panel: the tree of the guide's files (SKILL.md
 * first, then folders and files, worked with the keyboard as a tree), or,
 * when searching inside the files, the lines found, grouped by file.
 */

export const rowKey = (row: TreeRow): string => (row.kind === 'skill' ? 'skill' : row.kind === 'folder' ? `d:${row.folder.path}` : `f:${row.file.path}`);

/** The key of the row of an open file. */
export const fileKey = (path: string): string => (path === SKILL_FILE ? 'skill' : `f:${path}`);

function fileIcon(path: string): LucideIcon {
  if (isMarkdownFile(path) || /\.txt$/i.test(path)) return FileText;
  if (/\.(json|jsonl)$/i.test(path)) return FileJson;
  if (/\.(csv|tsv)$/i.test(path)) return FileSpreadsheet;
  if (/\.(sql|py|js|mjs|ts|sh|r|yaml|yml|toml|xml|html?)$/i.test(path)) return FileCode;
  return File;
}

/**
 * Scrolls a box, and only it, so that el shows in the part of the box inside
 * the window (before the page scrolls, the box may reach below it):
 * scrollIntoView would move the page too.
 */
export function revealInBox(box: HTMLElement | null, el: HTMLElement | null) {
  if (!box || !el) return;
  const b = box.getBoundingClientRect();
  const top = Math.max(b.top, 0);
  const bottom = Math.min(b.bottom, window.innerHeight);
  const r = el.getBoundingClientRect();
  if (r.top < top) box.scrollTop -= top - r.top + 8;
  else if (r.bottom > bottom) box.scrollTop += r.bottom - bottom + 8;
}

export interface FileTreeProps {
  rows: TreeRow[];
  /** The file on screen (SKILL.md for the instructions). */
  current: string;
  /** The row that takes the focus from the keyboard (roving tabindex). */
  focusKey: string;
  onFocusKey: (key: string) => void;
  /** A row to scroll to, focus and mark for a moment (a folder a document named); n repeats it. */
  reveal: { key: string; n: number } | null;
  onOpen: (path: string) => void;
  onToggle: (folder: string, open: boolean) => void;
  label: string;
}

/** The files as a tree (role tree): ↑ ↓ move, → opens a folder or goes into it, ← closes it or goes up, Enter opens. */
export function FileTree({ rows, current, focusKey, onFocusKey, reveal, onOpen, onToggle, label }: FileTreeProps) {
  const box = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLLIElement>());
  const locale = currentLanguage();
  const keys = rows.map(rowKey);
  // The focus stays on a row that shows: the open file's, else the first.
  const active = keys.includes(focusKey) ? focusKey : keys.includes(fileKey(current)) ? fileKey(current) : (keys[0] ?? '');

  // The open file stays in view in the tree as files open from links, searches or the address.
  useEffect(() => {
    revealInBox(box.current, nodes.current.get(fileKey(current)) ?? null);
  }, [current]);

  useEffect(() => {
    if (!reveal) return;
    const el = nodes.current.get(reveal.key);
    if (!el) return;
    revealInBox(box.current, el);
    el.focus({ preventScroll: true });
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
    const timer = setTimeout(() => el.classList.remove('is-flash'), 2000);
    return () => clearTimeout(timer);
  }, [reveal]);

  const move = (key: string | undefined) => {
    if (!key) return;
    onFocusKey(key);
    const el = nodes.current.get(key);
    el?.focus({ preventScroll: true });
    revealInBox(box.current, el ?? null);
  };

  const activate = (row: TreeRow) => {
    if (row.kind === 'folder') onToggle(row.folder.path, !row.expanded);
    else onOpen(row.kind === 'skill' ? SKILL_FILE : row.file.path);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const at = keys.indexOf(active);
    const row = rows[at];
    if (!row) return;
    const handled = () => e.preventDefault();
    switch (e.key) {
      case 'ArrowDown':
        handled();
        move(keys[Math.min(at + 1, keys.length - 1)]);
        break;
      case 'ArrowUp':
        handled();
        move(keys[Math.max(at - 1, 0)]);
        break;
      case 'Home':
        handled();
        move(keys[0]);
        break;
      case 'End':
        handled();
        move(keys[keys.length - 1]);
        break;
      case 'ArrowRight':
        if (row.kind !== 'folder') break;
        handled();
        if (!row.expanded) onToggle(row.folder.path, true);
        else move(keys[at + 1]);
        break;
      case 'ArrowLeft': {
        handled();
        if (row.kind === 'folder' && row.expanded) {
          onToggle(row.folder.path, false);
          break;
        }
        // Up to the folder it is in: the nearest row above it, one level up.
        for (let i = at - 1; i >= 0; i--) {
          const above = rows[i]!;
          if (above.kind === 'folder' && above.depth === row.depth - 1) {
            move(keys[i]);
            break;
          }
        }
        break;
      }
      case 'Enter':
      case ' ':
        handled();
        activate(row);
        break;
    }
  };

  return (
    <div className="guide-tree-box" ref={box}>
      <ul className="guide-tree" role="tree" aria-label={label} onKeyDown={onKeyDown}>
        {rows.map((row, i) => {
          const key = keys[i]!;
          const common = {
            ref: (el: HTMLLIElement | null) => {
              if (el) nodes.current.set(key, el);
              else nodes.current.delete(key);
            },
            role: 'treeitem',
            tabIndex: key === active ? 0 : -1,
            'aria-level': row.depth + 1,
            onClick: () => {
              onFocusKey(key);
              activate(row);
            },
            style: { '--depth': row.depth } as CSSProperties,
          };
          if (row.kind === 'skill') {
            return (
              <li key={key} {...common} className="guide-node is-skill" aria-selected={current === SKILL_FILE}>
                <span className="guide-node-chevron" />
                <Icon icon={BookOpen} className="guide-node-ico" />
                <span className="guide-node-name">{SKILL_FILE}</span>
                <span className="tag accent guide-node-tag">{t('team.guides.reader.instructions')}</span>
              </li>
            );
          }
          if (row.kind === 'folder') {
            const d = row.folder;
            const meta = t('team.guides.filesMeta', { files: plural(d.count, 'count.files.one', 'count.files.other'), size: d.size.toLocaleString(locale) });
            return (
              <li key={key} {...common} className="guide-node is-folder" aria-expanded={row.expanded} aria-selected={false} title={`${d.path}/ · ${meta}`}>
                <Icon icon={ChevronRight} className="guide-node-chevron" />
                <Icon icon={row.expanded ? FolderOpen : Folder} className="guide-node-ico" />
                <span className="guide-node-name">{d.name}</span>
                <span className="guide-node-meta tnum" aria-hidden="true">
                  {d.count} · {compactSize(d.size, locale)}
                </span>
                <span className="sr-only">{meta}</span>
              </li>
            );
          }
          const f = row.file;
          return (
            <li key={key} {...common} className="guide-node is-file" aria-selected={current === f.path} title={f.path}>
              <span className="guide-node-chevron" />
              <Icon icon={fileIcon(f.path)} className="guide-node-ico" />
              <span className="guide-node-name">{f.name}</span>
              {!f.mentioned && <span className="guide-dot" title={t('team.guides.reader.notMentioned')} />}
              <span className="guide-node-meta tnum" aria-hidden="true">
                {compactSize(f.size, locale)}
              </span>
              <span className="sr-only">
                {t('team.guides.reader.sizeTitle', { size: f.size.toLocaleString(locale) })}
                {!f.mentioned && `, ${t('team.guides.reader.notMentioned')}`}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export type SearchState =
  | { status: 'short' }
  | { status: 'loading'; q: string }
  | { status: 'error'; q: string; error: string }
  | { status: 'done'; q: string; result: GuideSearch };

/** The lines a search found, by file: the line's number, its words with the ones searched for marked, its section. */
export function SearchResults({ state, onOpen }: { state: SearchState; onOpen: (file: string, line: number) => void }) {
  const locale = currentLanguage();
  if (state.status === 'short') return <p className="guide-side-note muted small">{t('team.guides.reader.searchShort')}</p>;
  if (state.status === 'loading') return <p className="guide-side-note muted small">{t('team.guides.reader.searching')}</p>;
  if (state.status === 'error') {
    return (
      <div className="guide-side-note">
        <ErrorText small>{state.error}</ErrorText>
      </div>
    );
  }
  const { result } = state;
  if (!result.matches.length) return <p className="guide-side-note muted small">{t('team.guides.reader.searchNone')}</p>;
  const groups: { file: string; matches: GuideSearch['matches'] }[] = [];
  for (const m of result.matches) {
    const last = groups.at(-1);
    if (last?.file === m.file) last.matches.push(m);
    else groups.push({ file: m.file, matches: [m] });
  }
  const lines = plural(result.total, 'count.lines.one', 'count.lines.other', { n: result.total.toLocaleString(locale) });
  return (
    <div className="guide-results">
      <p className="guide-side-note muted small" role="status">
        {result.total > result.matches.length
          ? t('team.guides.reader.searchMore', { shown: result.matches.length, total: result.total.toLocaleString(locale) })
          : t('team.guides.reader.searchCount', { lines, files: plural(groups.length, 'count.files.one', 'count.files.other') })}
      </p>
      <ul className="guide-hits">
        {groups.map((g) => {
          const slash = g.file.lastIndexOf('/');
          return (
            <li key={g.file} className="guide-hit-group">
              <p className="guide-hit-file" title={g.file}>
                <Icon icon={g.file === SKILL_FILE ? BookOpen : fileIcon(g.file)} />
                <span className="guide-hit-name">{g.file.slice(slash + 1)}</span>
                {slash > 0 && <span className="guide-hit-dir">{g.file.slice(0, slash)}</span>}
                <span className="count">{g.matches.length}</span>
              </p>
              <ul>
                {g.matches.map((m) => (
                  <li key={m.line}>
                    <button type="button" className="guide-hit" onClick={() => onOpen(m.file, m.line)}>
                      <span className="guide-hit-line tnum" aria-hidden="true">
                        {m.line}
                      </span>
                      <span className="sr-only">{t('team.guides.reader.line', { n: m.line })}</span>
                      <span className="guide-hit-text">
                        {/* Pieces of text, the words found in <mark>: drawn as text, never as HTML. */}
                        {highlight(m.text, result.words).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>))}
                      </span>
                      {m.heading && <span className="guide-hit-heading">{m.heading}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
