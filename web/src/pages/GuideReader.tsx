import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bot, ChevronDown, ChevronRight, Download, ListTree, PanelLeft, Pencil, Search, Trash2 } from 'lucide-react';
import { admin, errorText, type GuideFile, type TeamGuideSummary } from '../api';
import {
  buildTree,
  findAnchor,
  fold,
  foldersOf,
  formatOf,
  guideIndex,
  guideUrl,
  isMarkdownFile,
  lineCount,
  nextAfter,
  OUTLINE_MIN,
  outlineOf,
  readingLine,
  startExpanded,
  treeOrder,
  treeRows,
  type GuideTarget,
} from '../guideReader';
import { currentLanguage, plural, relativeTime, t } from '../i18n';
import { parseMarkdown } from '../markdown';
import { Link, useNavigate } from '../router';
import { confirmAction, ErrorText, Icon, Popover, scrollParent, useAction, useLoad } from '../ui';
import { GUIDE_READ, SKILL_FILE, skillFile } from '../../../src/shared/skill';
import { GuideForm, saveFile } from './AdminGuides';
import { CodeDocument, CopyTextButton, lineElement, MarkdownBody, type DocLinks } from './GuideDocument';
import { FileTree, fileKey, SearchResults, type SearchState } from './GuideTree';

/**
 * A guide opened in Administration › Guides, to read it and prune it: the
 * tree of its files on the left, the file in the middle (Markdown drawn for
 * reading, anything else as numbered code), its sections on the right. It
 * starts on SKILL.md, the guide's instructions, under the guide's description
 * and figures. Text naming another file of the guide links to it; a search
 * finds lines inside the files; files nothing mentions are marked, to spot
 * what is left over. The guide and file are in the address. Narrower screens
 * keep the room for the document: the sections become a menu, and below
 * 900 px the tree a panel over the document.
 */

type Jump = { path: string; line?: number; anchor?: string };

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Marks an element for a moment, to show where the page went. */
function flash(el: Element) {
  el.classList.remove('is-flash');
  void (el as HTMLElement).offsetWidth;
  el.classList.add('is-flash');
  setTimeout(() => el.classList.remove('is-flash'), 2000);
}

/** Whether a search has a word to look for: two letters or more, as the server asks. */
const searchable = (q: string) =>
  fold(q)
    .split(/[^\p{L}\p{N}]+/u)
    .some((w) => w.length >= 2);

/** The guide's description over its figures: a long one shows its first lines, and all of it on demand. */
function GuideDescription({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLParagraphElement>(null);
  const id = useId();
  // Clamped by its styles: it is long when its lines do not fit, which depends on the width of the page.
  useEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, open]);
  return (
    <div className="guide-description-box">
      <p id={id} ref={box} className={`guide-description${open ? '' : ' is-clamped'}`}>
        {text}
      </p>
      {(long || open) && (
        <button type="button" className="btn btn-small btn-ghost guide-description-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? t('team.guides.reader.showLess') : t('team.guides.reader.showAll')}
          <Icon icon={ChevronDown} className="guides-chevron" />
        </button>
      )}
    </div>
  );
}

export function GuideReader(props: {
  team: string;
  name: string;
  file: string | null;
  /** Start with the tree showing only the files nothing mentions (the list of guides links here so). */
  unmentioned?: boolean;
  summary: TeamGuideSummary | undefined;
  reload: () => Promise<void>;
}) {
  const { team, name, summary, reload } = props;
  const go = useNavigate();
  const locale = currentLanguage();
  const sideId = useId();
  const guide = useLoad(() => admin.guide(team, name), [team, name]);
  const list = useLoad(() => admin.guideFiles(team, name), [team, name]);
  const current = props.file && props.file.toUpperCase() !== SKILL_FILE.toUpperCase() ? props.file : SKILL_FILE;
  const isSkill = current === SKILL_FILE;

  // Files already read, so going back and forth between them is instant. A file that cannot be read says so
  // with its path: the error of one file never shows while the next one loads.
  const cache = useRef(new Map<string, GuideFile & { body: string }>());
  const doc = useLoad(async (): Promise<{ path: string; file?: GuideFile & { body: string }; error?: string } | null> => {
    if (isSkill) return null;
    const key = `${name}\n${current}`;
    const known = cache.current.get(key);
    if (known) return { path: current, file: known };
    try {
      const f = await admin.guideFile(team, name, current);
      cache.current.set(key, f);
      return { path: current, file: f };
    } catch (err) {
      return { path: current, error: errorText(err, t('app.error')) };
    }
  }, [team, name, current, isSkill]);
  const opened = doc.data?.path === current ? doc.data : null;

  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [focusKey, setFocusKey] = useState(fileKey(current));
  const [reveal, setReveal] = useState<{ key: string; n: number } | null>(null);
  const [mode, setMode] = useState<'names' | 'contents'>('names');
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [unmentioned, setUnmentioned] = useState(props.unmentioned ?? false);
  const [search, setSearch] = useState<SearchState>({ status: 'short' });
  // Opened to see the files nothing mentions: on a narrow screen, where the tree is a panel, it opens with them.
  const [filesOpen, setFilesOpen] = useState(() => Boolean(props.unmentioned) && matchMedia('(max-width: 899px)').matches);
  const [active, setActive] = useState<string | null>(null);
  const action = useAction();
  const jump = useRef<Jump | null>(null);
  const docTop = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const filesButton = useRef<HTMLButtonElement>(null);
  const outlineBox = useRef<HTMLUListElement>(null);

  const files = list.data?.files;
  const removed = list.data?.removed ?? [];
  const tree = useMemo(() => (files ? buildTree(files) : null), [files]);
  const index = useMemo(() => guideIndex(files?.map((f) => f.path) ?? []), [files]);
  const entry = files?.find((f) => f.path === current);
  const text = isSkill ? (guide.data?.body ?? null) : (opened?.file?.body ?? null);
  const markdown = isSkill || isMarkdownFile(current);
  const blocks = useMemo(() => (text !== null && markdown ? parseMarkdown(text, { frontMatter: !isSkill }) : null), [text, markdown, isSkill]);
  const outline = useMemo(() => (blocks ? outlineOf(blocks) : []), [blocks]);
  const ids = useMemo(() => new Map(outline.map((h) => [h.line, h])), [outline]);
  const hasOutline = outline.length >= OUTLINE_MIN;
  const top = outline.length ? Math.min(...outline.map((h) => h.level)) : 1;
  // Very deep headings would make the outline a second document.
  const shownOutline = outline.filter((h) => h.level <= top + 2);

  const unmentionedCount = files?.filter((f) => !f.mentioned).length ?? 0;
  // Once the last of those files is deleted, the filter goes with its button.
  const onlyUnmentioned = unmentioned && unmentionedCount > 0;
  const open = useMemo(() => expanded ?? (tree ? startExpanded(tree, current) : new Set<string>()), [expanded, tree, current]);
  const rows = useMemo(
    () => (tree ? treeRows(tree, { expanded: open, filter: mode === 'names' ? filter : '', unmentioned: onlyUnmentioned }) : []),
    [tree, open, mode, filter, onlyUnmentioned],
  );

  // A file opened from a link, a search or the address shows inside its folders.
  useEffect(() => {
    if (!tree) return;
    setExpanded((prev) => {
      const base = prev ?? startExpanded(tree, current);
      const missing = foldersOf(current).filter((f) => !base.has(f));
      return missing.length || !prev ? new Set([...base, ...missing]) : prev;
    });
    setFocusKey(fileKey(current));
  }, [tree, current]);

  // Searching inside the files: a moment after typing stops, and only the last answer counts.
  useEffect(() => {
    if (mode !== 'contents') return;
    const q = query.trim();
    if (!searchable(q)) {
      setSearch({ status: 'short' });
      return;
    }
    const stop = new AbortController();
    const timer = setTimeout(() => {
      setSearch({ status: 'loading', q });
      admin.searchGuide(team, name, q, stop.signal).then(
        (result) => setSearch({ status: 'done', q, result }),
        (err) => {
          if (!stop.signal.aborted) setSearch({ status: 'error', q, error: errorText(err, t('app.error')) });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [mode, query, team, name]);

  const goToElement = useCallback((el: Element | null, block: ScrollLogicalPosition, mark: boolean) => {
    if (!el) return false;
    el.scrollIntoView({ block, behavior: reducedMotion() ? 'auto' : 'smooth' });
    if (mark) flash(el);
    return true;
  }, []);

  /** Goes to a section of the document on screen by its anchor. */
  const goToAnchor = useCallback(
    (anchor: string, mark = false) => {
      const h = findAnchor(outline, anchor);
      if (!h) return false;
      setActive(h.id);
      return goToElement(document.getElementById(h.id), 'start', mark);
    },
    [outline, goToElement],
  );

  // Once the file asked for is drawn: to the line or section asked for, or to its top when another file
  // opens (from the tree, or the browser's back button). Opening the guide leaves the page where it is.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (text === null) return;
    const asked = jump.current?.path === current ? jump.current : null;
    const j = asked ?? (shown.current !== null && shown.current !== current ? { path: current } : null);
    shown.current = current;
    jump.current = null;
    if (!j) return;
    const frame = requestAnimationFrame(() => {
      if (j.anchor && goToAnchor(j.anchor, true)) return;
      if (j.line && body.current && goToElement(lineElement(body.current, j.line), 'center', true)) return;
      const head = docTop.current;
      const box = head && scrollParent(head);
      if (head && box && head.getBoundingClientRect().top < box.getBoundingClientRect().top) head.scrollIntoView({ block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [text, current, goToAnchor, goToElement]);

  // The section in view is marked in the outline as the page scrolls.
  useEffect(() => {
    const el = body.current;
    if (!el || outline.length < OUTLINE_MIN) return;
    const box: HTMLElement | Window = scrollParent(el) ?? window;
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = (box instanceof HTMLElement ? box.getBoundingClientRect().top : 0) + 120;
      let id = outline[0]!.id;
      for (const h of outline) {
        const node = document.getElementById(h.id);
        if (!node) continue;
        if (node.getBoundingClientRect().top > line) break;
        id = h.id;
      }
      setActive(id);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    box.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      box.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [outline, text]);

  // The marked section stays in view in a long outline.
  useEffect(() => {
    const boxEl = outlineBox.current;
    const item = boxEl?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!boxEl || !item) return;
    if (item.offsetTop < boxEl.scrollTop || item.offsetTop + item.offsetHeight > boxEl.scrollTop + boxEl.clientHeight) {
      boxEl.scrollTop = item.offsetTop - boxEl.clientHeight / 3;
    }
  }, [active]);

  const listUrl = `/admin/t/${team}?tab=guides`;

  /** Opens a file of the guide, maybe at a line or a section; the same file goes there without loading again. */
  const openFile = (path: string, at: Omit<Jump, 'path'> = {}) => {
    setFilesOpen(false);
    jump.current = { path, ...at };
    if (path === current) {
      jump.current = null;
      if (at.anchor) goToAnchor(at.anchor, true);
      else if (at.line && body.current) goToElement(lineElement(body.current, at.line), 'center', true);
      return;
    }
    go(guideUrl(team, name, path));
  };

  /** Shows a folder in the tree: opened, with everything above it, focused and marked. */
  const showFolder = (folder: string) => {
    setMode('names');
    setFilter('');
    setUnmentioned(false);
    setExpanded((prev) => new Set([...(prev ?? open), ...foldersOf(`${folder}/x`)]));
    const key = `d:${folder}`;
    setFocusKey(key);
    setFilesOpen(true);
    setReveal((r) => ({ key, n: (r?.n ?? 0) + 1 }));
  };

  const links: DocLinks = {
    from: current,
    index,
    urlOf: (path) => guideUrl(team, name, path),
    open: (target: GuideTarget) => (target.kind === 'folder' ? showFolder(target.path) : openFile(target.path, target.anchor ? { anchor: target.anchor } : {})),
    goTo: (anchor) => void goToAnchor(anchor),
  };

  const toggle = (folder: string, on: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev ?? open);
      if (on) next.add(folder);
      else next.delete(folder);
      return next;
    });

  const removeFile = async (path: string) => {
    if (!(await confirmAction(t('team.guides.file.confirmDelete', { path, name }), { danger: true, confirm: t('common.delete') }))) return;
    void action.run(async () => {
      await admin.deleteGuideFile(team, name, path);
      cache.current.delete(`${name}\n${path}`);
      const next = tree ? nextAfter(treeOrder(tree), path) : null;
      await Promise.all([list.reload(), guide.reload(), reload()]);
      jump.current = next ? { path: next } : null;
      go(guideUrl(team, name, next), { replace: true });
    });
  };

  const [allowedNote, setAllowedNote] = useState(false);
  const allowRemoved = () =>
    void action.run(async () => {
      await admin.allowRemovedFiles(team, name);
      await list.reload();
      setAllowedNote(true);
    });

  const removeGuide = async () => {
    if (!(await confirmAction(t('team.guides.confirmDelete', { name }), { danger: true, confirm: t('common.delete') }))) return;
    void action.run(async () => {
      await admin.deleteGuide(team, name);
      await reload();
      go(listUrl, { replace: true });
    });
  };

  const download = () => {
    if (isSkill && guide.data) saveFile(skillFile(guide.data), `${name}.SKILL.md`, 'text/markdown;charset=utf-8');
    else if (text !== null) saveFile(text, current.split('/').pop()!, 'text/plain;charset=utf-8');
  };

  if (editing) {
    return (
      <GuideForm
        team={team}
        name={name}
        onDone={async (saved) => {
          setEditing(false);
          await Promise.all([guide.reload(), reload()]);
          if (saved !== name) go(guideUrl(team, saved, props.file), { replace: true });
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }

  const head = (
    <header className="guide-head">
      <Link className="btn btn-small btn-ghost guide-back" href={listUrl}>
        <Icon icon={ArrowLeft} />
        {t('team.guides.reader.back')}
      </Link>
      <div className="guide-head-main">
        <h1 className="guide-title">{name}</h1>
        <div className="guide-head-actions">
          <button type="button" className="btn btn-small" onClick={() => setEditing(true)} disabled={!guide.data}>
            <Icon icon={Pencil} />
            {t('team.guides.edit')}
          </button>
          <button type="button" className="btn btn-small btn-ghost btn-danger" onClick={() => void removeGuide()} disabled={action.busy}>
            <Icon icon={Trash2} />
            {t('team.guides.reader.deleteGuide')}
          </button>
        </div>
      </div>
    </header>
  );

  if (guide.error || list.error) {
    return (
      <div className="guide-reader">
        {head}
        <ErrorText>{guide.error || list.error}</ErrorText>
      </div>
    );
  }
  if (!guide.data || !files || !tree) {
    return (
      <div className="guide-reader">
        {head}
        <p className="muted">{t('app.loading')}</p>
      </div>
    );
  }

  const g = guide.data;
  const total = g.body.length + files.reduce((n, f) => n + f.size, 0);
  const changedAt = summary?.updated_at ?? g.updated_at;
  const changedBy = summary?.updated_by ?? g.updated_by;
  const folders = isSkill ? [] : foldersOf(current);
  const who = isSkill ? g.updated_by : (entry?.updated_by ?? opened?.file?.updated_by ?? null);
  const when = isSkill ? g.updated_at : (entry?.updated_at ?? opened?.file?.updated_at);
  const format = formatOf(current);

  const searchMode = (next: 'names' | 'contents') => {
    setMode(next);
    input.current?.focus();
  };

  return (
    <div className="guide-reader" data-files={filesOpen ? 'open' : undefined}>
      {head}
      <div className="guide-layout">
        <aside
          id={sideId}
          className="guide-side"
          aria-label={t('team.guides.reader.filesLabel')}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !filesOpen) return;
            e.stopPropagation();
            setFilesOpen(false);
            filesButton.current?.focus();
          }}
        >
          <div className="guide-side-head">
            <div className="seg guide-modes" role="group" aria-label={t('team.guides.reader.lookIn')}>
              <button type="button" aria-pressed={mode === 'names'} onClick={() => searchMode('names')}>
                {t('team.guides.reader.modeNames')}
              </button>
              <button type="button" aria-pressed={mode === 'contents'} onClick={() => searchMode('contents')}>
                {t('team.guides.reader.modeContents')}
              </button>
            </div>
            <label className="search-field">
              <Icon icon={Search} />
              <span className="sr-only">{mode === 'names' ? t('team.guides.reader.filter') : t('team.guides.reader.search')}</span>
              <input
                ref={input}
                type="search"
                value={mode === 'names' ? filter : query}
                placeholder={mode === 'names' ? t('team.guides.reader.filter') : t('team.guides.reader.search')}
                onChange={(e) => (mode === 'names' ? setFilter(e.target.value) : setQuery(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' && mode === 'names') {
                    e.preventDefault();
                    e.currentTarget.closest('.guide-side')?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus();
                  } else if (e.key === 'Escape' && (mode === 'names' ? filter : query)) {
                    e.stopPropagation();
                    if (mode === 'names') setFilter('');
                    else setQuery('');
                  }
                }}
              />
            </label>
            {mode === 'names' && unmentionedCount > 0 && (
              <button
                type="button"
                className={`chip-btn guide-unmentioned${onlyUnmentioned ? ' on' : ''}`}
                aria-pressed={onlyUnmentioned}
                title={t('team.guides.reader.unmentionedHint')}
                onClick={() => setUnmentioned(!onlyUnmentioned)}
              >
                <span className="guide-dot" aria-hidden="true" />
                {t('team.guides.reader.unmentioned')}
                <span className="chip-count tnum">{unmentionedCount}</span>
              </button>
            )}
          </div>
          {mode === 'names' ? (
            rows.length ? (
              <FileTree
                rows={rows}
                current={current}
                focusKey={focusKey}
                onFocusKey={setFocusKey}
                reveal={reveal}
                onOpen={(path) => openFile(path)}
                onToggle={toggle}
                label={t('team.guides.reader.filesLabel')}
              />
            ) : (
              <p className="guide-side-note muted small">{t('team.guides.reader.noMatch')}</p>
            )
          ) : (
            <SearchResults state={search} onOpen={(file, line) => openFile(file, { line })} />
          )}
          {mode === 'names' && onlyUnmentioned && <p className="guide-side-note muted small">{t('team.guides.reader.unmentionedHint')}</p>}
        </aside>
        {filesOpen && <div className="guide-scrim" onClick={() => setFilesOpen(false)} />}

        <article className="guide-doc" ref={docTop} aria-labelledby={`${sideId}-file`}>
          {isSkill && (
            <section className="guide-overview" aria-label={t('team.guides.reader.overview')}>
              <GuideDescription text={g.description} />
              <dl className="guide-stats">
                <div>
                  <dt>{t('team.guides.reader.stats.files')}</dt>
                  <dd className="tnum">{files.length.toLocaleString(locale)}</dd>
                </div>
                <div>
                  <dt>{t('team.guides.reader.stats.size')}</dt>
                  <dd className="tnum">{t('team.guides.reader.sizeTitle', { size: total.toLocaleString(locale) })}</dd>
                </div>
                <div>
                  <dt>{t('team.guides.reader.stats.changed')}</dt>
                  <dd>{t('team.guides.reader.stats.changedValue', { when: relativeTime(changedAt), who: changedBy ?? '–' })}</dd>
                </div>
              </dl>
              <p className="muted small">{t('team.guides.filesHint')}</p>
              {removed.length > 0 && (
                <div className="guide-removed small">
                  <p>{t('team.guides.removed', { files: removed.join(', ') })}</p>
                  <button type="button" className="btn btn-small" disabled={action.busy} onClick={allowRemoved}>
                    {t('team.guides.removedAllow')}
                  </button>
                </div>
              )}
              {allowedNote && <p className="muted small" role="status">{t('team.guides.removedAllowed')}</p>}
            </section>
          )}
          <div className="guide-doc-bar">
            <button
              ref={filesButton}
              type="button"
              className="btn btn-small guide-files-button"
              aria-expanded={filesOpen}
              aria-controls={sideId}
              onClick={() => {
                setFilesOpen((v) => !v);
                requestAnimationFrame(() => input.current?.focus());
              }}
            >
              <Icon icon={PanelLeft} />
              {t('team.guides.reader.files')}
              <Icon icon={ChevronDown} />
            </button>
            <nav className="guide-crumb" aria-label={t('team.guides.reader.path')}>
              {folders.map((f) => (
                <span key={f} className="guide-crumb-part">
                  <button type="button" className="guide-crumb-dir" onClick={() => showFolder(f)} title={t('team.guides.reader.showFolder', { folder: `${f}/` })}>
                    {f.split('/').pop()}
                  </button>
                  <Icon icon={ChevronRight} />
                </span>
              ))}
              <span className="guide-crumb-file" id={`${sideId}-file`} aria-current="page">
                {current.split('/').pop()}
              </span>
              {isSkill && <span className="tag accent">{t('team.guides.reader.instructions')}</span>}
            </nav>
            <div className="guide-doc-actions">
              {hasOutline && (
                <span className="guide-sections">
                  <Popover
                    className="btn btn-small btn-ghost"
                    label={
                      <>
                        <Icon icon={ListTree} />
                        <span className="btn-text">{t('team.guides.reader.sections')}</span>
                        <Icon icon={ChevronDown} />
                      </>
                    }
                    title={t('team.guides.reader.sections')}
                    panelClass="menu guide-sections-menu"
                  >
                    {(close) =>
                      shownOutline.map((h) => (
                        <button
                          key={h.id}
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          aria-current={active === h.id ? 'location' : undefined}
                          style={{ paddingLeft: 8 + (h.level - top) * 14 }}
                          onClick={() => {
                            close();
                            goToAnchor(h.id.slice(3));
                          }}
                        >
                          <span className="ellipsis">{h.text}</span>
                        </button>
                      ))
                    }
                  </Popover>
                </span>
              )}
              <button type="button" className="btn btn-small btn-ghost" onClick={download} disabled={text === null} title={t('team.guides.file.download')}>
                <Icon icon={Download} />
                <span className="btn-text">{t('team.guides.file.download')}</span>
              </button>
              <CopyTextButton text={current} label={t('team.guides.reader.copyPath')} />
              {!isSkill && (
                <button type="button" className="btn btn-small btn-ghost btn-danger" onClick={() => void removeFile(current)} disabled={action.busy} title={t('team.guides.file.delete')}>
                  <Icon icon={Trash2} />
                  <span className="btn-text">{t('team.guides.file.delete')}</span>
                </button>
              )}
            </div>
          </div>
          <div className="guide-doc-meta">
            {text !== null && (
              <p className="muted small tnum">
                {[
                  format,
                  t('team.guides.reader.sizeTitle', { size: text.length.toLocaleString(locale) }),
                  plural(lineCount(text), 'count.lines.one', 'count.lines.other', { n: lineCount(text).toLocaleString(locale) }),
                  when ? t('team.guides.reader.changed', { who: who ?? '–', when: relativeTime(when) }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            {text !== null && (isSkill || entry) && (
              <p className="guide-reads small" title={t('team.guides.reader.readsHint', { long: GUIDE_READ.longFile.toLocaleString(locale) })}>
                <Icon icon={Bot} />
                {readingLine(text.length, isSkill ? 'instructions' : entry!.reads, locale)}
              </p>
            )}
            {entry && !entry.mentioned && (
              <p className="guide-unmentioned-note small">
                <span className="guide-dot" aria-hidden="true" />
                {t('team.guides.reader.notMentioned')}
              </p>
            )}
            <ErrorText small>{action.error}</ErrorText>
          </div>
          <div className="guide-doc-body" ref={body}>
            {text === null ? (
              opened?.error ? (
                <div className="stack">
                  <ErrorText>{opened.error}</ErrorText>
                  <p>
                    <Link className="btn btn-small" href={guideUrl(team, name)}>
                      {t('team.guides.reader.openInstructions')}
                    </Link>
                  </p>
                </div>
              ) : (
                <p className="muted">{t('app.loading')}</p>
              )
            ) : blocks ? (
              <div className="md">
                <MarkdownBody blocks={blocks} ids={ids} links={links} />
              </div>
            ) : (
              <CodeDocument text={text} path={current} />
            )}
          </div>
        </article>

        {hasOutline && (
          <nav className="guide-outline" aria-label={t('team.guides.reader.onThisPage')}>
            <p className="guide-outline-title">{t('team.guides.reader.onThisPage')}</p>
            <ul ref={outlineBox}>
              {shownOutline.map((h) => (
                <li key={h.id}>
                  <a
                    href={`#${h.id}`}
                    className="guide-outline-item"
                    aria-current={active === h.id ? 'location' : undefined}
                    style={{ paddingLeft: 10 + (h.level - top) * 12 }}
                    onClick={(e) => {
                      e.preventDefault();
                      goToAnchor(h.id.slice(3));
                    }}
                  >
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}
