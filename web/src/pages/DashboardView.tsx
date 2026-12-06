import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { api, chat, downloadFile, errorText, installationExtras, type AiUsage, type ChatChange, type ChatContext, type CreatedLink, type Me } from '../api';
import { ChatPanel } from './ChatPanel';
import { SharePanel } from './SharePanel';
import { AccessPanel } from './dashboard/AccessPanel';
import { ComponentControls, contextOf, useComponentSpecs } from './dashboard/ComponentControls';
import { SchedulePanel } from './dashboard/SchedulePanel';
import { TeamSharePanel } from './dashboard/TeamSharePanel';
import { downloadDataUrl, exportName } from './exportPage';
import { LookPicker, useDesignChoices } from './LookPicker';
import { SelectionCard, selectionLabel } from './SelectionCard';
import { HistoryPanel } from './HistoryPanel';
import { t } from '../i18n';
import { Link, useLocation, useNavigate } from '../router';
import { useTab, useTabActive, useTabTitle } from '../tabs';
import { useShell } from '../shell';
import { chooseDataFormat, confirmAction, copyText, ErrorText, Icon, scrollToPoint } from '../ui';
import { DashboardHeader, DashboardTitle } from './dashboard/DashboardHeader';
import { DrillPanel } from './dashboard/DrillPanel';
import { FilterBar, updatedText } from './dashboard/filters';
import { DashboardFrame, type FrameRequest } from './dashboard/frame';
import { PageFrame, usePageState } from './dashboard/PageFrame';
import { PagePanel } from './dashboard/PagePanel';
import { AssumptionsBody, BlockProperties, Inspector, InspectorEmpty, inspectorPanels, type Panel } from './dashboard/Inspector';
import { ReadingPanel } from './dashboard/ReadingPanel';
import { CommentsPanel } from './dashboard/CommentsPanel';
import { CopyLook } from './dashboard/CopyLook';
import { TemplatePanel } from './dashboard/TemplatePanel';
import { MoreMenu } from './dashboard/MoreMenu';
import { outlineOf } from './dashboard/outline';
import { frameWrapClass, own, useFramePayload } from './dashboard/payload';
import { PublishPopover } from './dashboard/PublishPopover';
import { StatusStrip } from './dashboard/StatusStrip';
import { StudioOutline } from './dashboard/StudioOutline';
import { shownVersionOf, useDashboardData } from './dashboard/useDashboardData';
import { useDashboardDoc } from './dashboard/useDashboardDoc';
import { useDraftHistory } from './dashboard/useDraftHistory';
import { useFilterAddress } from './dashboard/useFilterAddress';
import { useFrameSelection } from './dashboard/useFrameSelection';

/**
 * A dashboard of the team: read with its filters, selected to ask about a
 * part, edited by touching (the studio) or with the assistant, published,
 * shared and kept tidy. The pieces live in ./dashboard; this page holds them
 * together and keeps what they share: the side panel, edit mode, notices.
 */
export function DashboardView(props: { name: string; me: Me; team: Me['teams'][number]; theme: 'light' | 'dark' }) {
  const { name, team, theme } = props;
  const { query } = useLocation();
  const navigate = useNavigate();
  /** In front: a page left behind in a tab neither scrolls the window nor answers keys. */
  const workspaceTab = useTab();
  const active = useTabActive();
  const shell = useShell();
  // draft, an earlier version by number (editors), or by default the published one.
  const asked = query.get('version');
  const version = asked === 'draft' ? 'draft' : asked && /^\d{1,6}$/.test(asked) ? asked : undefined;

  // Each page read tells the draft history (declared below; this only runs once a page arrives) the newest draft.
  const { dash, loading: docLoading, error: docError, reload: reloadDoc } = useDashboardDoc({ name, version, team: team.id, onRead: (d) => drafts.reconcile(d) });
  const page = dash && dash !== 'missing' ? dash : null;
  const tabs = page ? (page.doc.tabs ?? []) : [];
  const address = useFilterAddress({ name, query, version, tabs, shownVersion: shownVersionOf(page) });
  const { values, activeTab } = address;
  const { data, loading, error, setError, waited, refresh, params: dataParams, shownVersion } = useDashboardData({ name, dash: page, values, activeTab });
  const { selecting, setSelecting, selection, setSelection, command: frameCommand, tell: tellFrame, clear: clearSelection } = useFrameSelection();
  // Editing by touching; undo/redo of any change made in this visit (by hand or by the assistant).
  const [editing, setEditing] = useState(false);
  const drafts = useDraftHistory({
    name,
    draftVersion: page?.draft_version ?? null,
    active,
    editing,
    settled: () => {
      setSelection(null);
      reloadDraft();
    },
  });
  // The team's components and their attributes, for the controls of the studio; loaded the first time it opens.
  const componentSpecs = useComponentSpecs(editing && page?.version.kind === 'draft');
  // The organization's design systems, for the look panel; loaded the first time the studio opens.
  const designChoices = useDesignChoices(editing && page?.version.kind === 'draft');

  const [notice, setNotice] = useState('');
  const [drill, setDrill] = useState<Extract<FrameRequest, { type: 'drill' }> | null>(null);
  // The one side panel: the assistant (open when a link names a conversation), the selection, the versions or the assumptions.
  const [panel, setPanel] = useState<Panel | null>(() => (query.has('chat') ? 'assistant' : query.has('comments') ? 'comments' : null));
  // Comments: the threads still open, a block to comment on (from a selection), and a thread an email's link names.
  const [openComments, setOpenComments] = useState<number | null>(null);
  const [commentOn, setCommentOn] = useState<string | null>(null);
  const [commentFocus] = useState(() => query.get('comments'));
  // Once opened, the assistant stays alive behind the other panels, so a running answer is not cut.
  const [chatAlive, setChatAlive] = useState(() => query.has('chat'));
  const [chatId] = useState(() => query.get('chat'));
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);
  /** Blocks the assistant just changed, marked once the version it saved is on screen. */
  const [highlight, setHighlight] = useState<{ blocks: string[]; version: number } | null>(null);
  /** The page in the frame could not be drawn: what the frame said. */
  const [frameError, setFrameError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Downloading the page as an image, and the housekeeping of the menu: duplicate, move to an area, archive.
  const [snapshotting, setSnapshotting] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState('');
  // The studio: the block picked to change, and a request prepared for the assistant.
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ seq: number; text: string } | null>(null);
  /** A share link just made: its address (and a signed link's secret) is shown once, and kept here until dismissed, wherever the panels go. */
  const [sharedLink, setSharedLink] = useState<CreatedLink | null>(null);
  const focusPending = useRef(false);

  useEffect(() => {
    chat.status().then(setAiUsage, () => setAiUsage(null));
  }, []);

  useEffect(() => {
    if (panel === 'assistant') setChatAlive(true);
  }, [panel]);

  // Ctrl+J (⌘J) opens or closes the assistant beside the dashboard, from anywhere on the page.
  const canAsk = Boolean(aiUsage?.enabled) && page !== null && !page.archived;
  useEffect(() => {
    if (!canAsk || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      setPanel((now) => (now === 'assistant' ? null : 'assistant'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canAsk, active]);

  const payload = useFramePayload(page, data, {
    theme,
    loading,
    tab: activeTab,
    version: shownVersion,
    rev: page?.version.number,
    highlight: highlight && page && highlight.version === page.version.number ? highlight.blocks : undefined,
  });
  // A page made outside the platform gets the same data, filters and theme, and draws itself.
  const pageState = usePageState(payload, loading);

  /** Goes to the latest draft, or reads it again when it is on screen. */
  const reloadDraft = () => {
    if (version !== 'draft') address.open('draft');
    else reloadDoc();
  };

  /** Shows a change of the assistant: the draft, with the blocks it changed marked, scrolled to the first one. */
  const reveal = (change: ChatChange & { undone?: boolean }) => {
    if (change.dashboard !== name) return;
    // The page changed: element numbers may point elsewhere now.
    setSelection(null);
    // Marked on the draft as it is now: for an earlier change, the blocks it touched in today's draft.
    setHighlight(change.undone ? null : { blocks: [...change.blocks.added, ...change.blocks.changed], version: Math.max(change.to, drafts.latestDraft() ?? 0) });
    focusPending.current = !change.undone;
    reloadDraft();
  };

  /** A change the assistant just saved (or pinned): it goes on the undo stack, then shows. */
  const record = (change: ChatChange & { undone?: boolean }) => {
    if (change.dashboard !== name) return;
    if (!change.undone) drafts.recordAssistant(change);
    reveal(change);
  };

  const scrollToChange = (viewportTop: number, frame: HTMLElement) => {
    if (!focusPending.current || !active) return;
    focusPending.current = false;
    scrollToPoint(frame, viewportTop - 110);
  };

  const chatContext = (): ChatContext => ({
    dashboard: name,
    version: page ? (page.version.kind === 'history' ? page.version.number : page.version.kind) : version === 'draft' ? 'draft' : 'published',
    ...(activeTab ? { tab: activeTab } : {}),
    filters: values,
    ...(selection ? { selection: { node: selection.node, text: selection.text, rows: selection.rows, ...(selection.point ? { point: selection.point } : {}) } } : {}),
  });

  const startSelecting = () => {
    setEditing(false);
    setSelecting(true);
  };

  const toggleEditing = () => {
    const on = !editing;
    setSelecting(false);
    setEditing(on);
    setPicked(null);
    setPanel(on ? 'block' : (p) => (p === 'block' || p === 'look' ? null : p));
    // Editing is always on the latest draft.
    if (on && version !== 'draft') reloadDraft();
  };

  // While editing, the navigation folds to make room for the studio.
  const { setCompact } = shell;
  useEffect(() => {
    if (!active) return;
    setCompact(editing);
    return () => setCompact(false);
  }, [editing, active, setCompact]);
  useTabTitle(page ? page.title : null);

  const outline = useMemo(() => (page ? outlineOf(page.doc.html) : []), [page]);

  const pick = (block: string, scroll: boolean) => {
    setPicked(block);
    setPanel('block');
    if (scroll) {
      focusPending.current = true;
      tellFrame({ type: 'edit-pick', block });
    }
  };

  /** Opens the assistant with a request ready to finish and send. */
  const prepare = (text: string) => {
    setPanel('assistant');
    setDraft((d) => ({ seq: (d?.seq ?? 0) + 1, text }));
  };

  if (dash === null) {
    if (!docError) return <p className="muted page">{t('app.loading')}</p>;
    return (
      <div className="empty">
        <ErrorText
          action={
            <button type="button" className="btn btn-small" onClick={reloadDoc} disabled={docLoading}>
              {t('common.retry')}
            </button>
          }
        >
          {docError}
        </ErrorText>
        <Link href="/" className="btn">
          {t('dash.back')}
        </Link>
      </div>
    );
  }
  if (dash === 'missing') {
    return (
      <div className="empty">
        <p>{t('dash.notFound')}</p>
        <Link href="/" className="btn">
          {t('dash.back')}
        </Link>
      </div>
    );
  }

  const archived = dash.archived;

  /** Runs an action of the menu or of the archived notice, and shows its error under the title. */
  const housekeeping = async (run: () => Promise<void>) => {
    setMoreBusy(true);
    setMoreError('');
    try {
      await run();
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setMoreBusy(false);
    }
  };

  const duplicate = () =>
    void housekeeping(async () => {
      const copy = await api.duplicate(name, t('edit.copyLabel'));
      navigate(`/d/${encodeURIComponent(copy.name)}?version=draft`);
    });

  const move = (area: string | null) =>
    void housekeeping(async () => {
      await api.moveDashboard(name, area);
      reloadDoc();
      shell.refreshLibrary();
    });

  const archive = async () => {
    if (!(await confirmAction(t('dash.archive.confirm', { title: dash.doc.title }), { confirm: t('dash.archive') }))) return;
    void housekeeping(async () => {
      await api.archive(name);
      setEditing(false);
      setPanel(null);
      reloadDraft();
      shell.refreshLibrary();
    });
  };

  const restoreArchived = () =>
    void housekeeping(async () => {
      await api.restore(name);
      setNotice(t('dash.restored'));
      reloadDraft();
      shell.refreshLibrary();
    });

  const deleteForGood = async () => {
    if (!(await confirmAction(t('dash.delete.confirm', { title: dash.doc.title }), { danger: true, confirm: t('dash.delete') }))) return;
    void housekeeping(async () => {
      await api.deleteDashboard(name);
      shell.refreshLibrary();
      navigate('/?scope=archived');
      // The dashboard is gone: its tab goes with it.
      workspaceTab?.close();
    });
  };

  const go = (kind: 'draft' | 'published') => address.open(kind === 'draft' ? 'draft' : null);

  /** Shows a version: the latest draft by its name, an earlier one by its number. */
  const viewVersion = (n: number, latest: boolean) => address.open(latest ? 'draft' : String(n));

  const download = (source: string) => {
    if (!own(dash.doc.data, source)) return;
    void (async () => {
      // CSV, or a format a plugin adds (Excel): asked only when there is more than CSV.
      const format = await chooseDataFormat(installationExtras().formats, dash.doc.data?.[source]?.label ?? source);
      if (!format) return;
      const params = dataParams();
      if (format.id !== 'csv') params.set('format', format.id);
      await downloadFile(`/api/dashboards/${encodeURIComponent(name)}/csv/${encodeURIComponent(source)}?${params.toString()}`, exportName(source, format.extension));
    })().catch((err: unknown) => setError(errorText(err, t('app.error'))));
  };

  const onFrameRequest = (r: FrameRequest) => {
    if (r.type === 'download') download(r.source);
    else if (own(dash.doc.drill, r.name)) setDrill(r);
  };

  const copyLink = () => {
    void copyText(location.href).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const assumptions = dash.version.kind === 'draft' && dash.can_edit ? (dash.doc.assumptions ?? []) : [];
  /** A page made outside the platform draws this dashboard: no blocks to select, edit by touching or comment on. */
  const outside = dash.page ?? null;
  const studio = editing && dash.version.kind === 'draft';
  // The outline lists the blocks of the tab on screen.
  const pageBlocks = outline.filter((b) => !tabs.length || !b.tab || b.tab === activeTab);
  const pickedBlock = picked ? (pageBlocks.find((b) => b.name === picked) ?? null) : null;
  // "How to read it" is there when the page has something to read, or for editors of the draft to add it.
  const draftEditable = dash.can_edit && !archived && dash.version.kind === 'draft';
  const readable = Boolean(dash.doc.description) || /\sdata-(description|if|when)(-off)?=/.test(dash.doc.html);
  const panels = inspectorPanels({
    studio,
    assistant: Boolean(aiUsage?.enabled),
    archived,
    canEdit: dash.can_edit,
    assumptions: assumptions.length,
    reading: readable || draftEditable,
    // Not on an earlier version: comments are on the dashboard, read with the version people see.
    ...(dash.version.kind !== 'history' && !outside ? { comments: openComments ?? dash.open_comments ?? 0 } : {}),
    ...(outside ? { outside: { files: dash.can_edit || Boolean(outside.can_allow) } } : {}),
  });
  const shown = panel && panels.some((p) => p.id === panel) ? panel : null;
  const toggle = (p: Panel) => setPanel((now) => (now === p ? null : p));

  const filters = (dash.doc.filters ?? []).filter((f) => !f.tabs || !activeTab || f.tabs.includes(activeTab));
  const dataStatus = loading
    ? `${
        data && tabs.length > 1 && data.tab !== activeTab ? t('dash.loadingTab', { tab: tabs.find((x) => x.id === activeTab)?.label ?? '' }) : t('dash.loading')
      }${waited >= 2 ? ` · ${t('dash.waited', { n: waited })}` : ''}`
    : data
      ? updatedText(data, dash.locale)
      : '';

  // The body of the side panel open (the assistant has its own place, kept alive behind the others).
  let body: ReactNode = null;
  if (shown === 'selection') {
    body = selection ? (
      <SelectionCard
        embedded
        selection={selection}
        dashboard={dash}
        data={data}
        canAsk={Boolean(aiUsage?.enabled)}
        onAsk={() => setPanel('assistant')}
        onComment={
          dash.version.kind !== 'history'
            ? () => {
                setCommentOn(selection.block);
                setPanel('comments');
              }
            : undefined
        }
        onClear={clearSelection}
        onPath={(depth) => tellFrame({ type: 'select-path', depth })}
        onSelectAnother={startSelecting}
      />
    ) : (
      <InspectorEmpty>
        <p>{t('sel.empty')}</p>
        <button type="button" className="btn" onClick={startSelecting} disabled={selecting}>
          {t('sel.start')}
        </button>
      </InspectorEmpty>
    );
  } else if (shown === 'share') {
    body = (
      <>
        {dash.can_share && <AccessPanel name={name} onChanged={reloadDoc} />}
        {dash.can_share && <TeamSharePanel name={name} published={dash.published} visibility={dash.visibility} />}
        {dash.can_share && <TemplatePanel dash={dash} onChanged={reloadDoc} />}
        <SchedulePanel name={name} published={dash.published} me={props.me.user.email} />
        <SharePanel
          name={name}
          title={dash.doc.title}
          filters={(dash.doc.filters ?? []).map((f) => f.name)}
          published={dash.published}
          created={sharedLink}
          onCreated={setSharedLink}
          onDismiss={() => setSharedLink(null)}
        />
      </>
    );
  } else if (shown === 'versions') {
    body = <HistoryPanel name={name} shown={dash.version.number} reloadKey={dash.draft_version} busy={drafts.busy} onView={viewVersion} onRestore={drafts.restore} />;
  } else if (shown === 'block') {
    body = pickedBlock ? (
      <BlockProperties
        block={pickedBlock}
        index={pageBlocks.indexOf(pickedBlock)}
        blocks={pageBlocks}
        busy={drafts.busy}
        canAsk={Boolean(aiUsage?.enabled)}
        onEdit={drafts.applyEdit}
        onAsk={() => prepare(t('studio.askPrefix', { block: pickedBlock.label }))}
      >
        <ComponentControls
          block={pickedBlock.name}
          frameHtml={dash.frame_html}
          specs={componentSpecs.specs}
          failed={componentSpecs.failed}
          context={contextOf(dash.doc, data)}
          busy={drafts.busy}
          onEdit={(edit) => drafts.applyEdit(edit, dash.version.number)}
        />
      </BlockProperties>
    ) : (
      <InspectorEmpty>
        <p>{t('studio.none')}</p>
        <p className="small">{t('studio.textHint')}</p>
      </InspectorEmpty>
    );
  } else if (shown === 'look') {
    body = (
      <>
        <p className="muted small">{t('look.title')}</p>
        <LookPicker
          look={dash.doc.look ?? {}}
          onChange={(look) => drafts.applyEdit({ op: 'look', look })}
          theme={theme}
          designs={designChoices}
          preview={false}
          disabled={drafts.busy}
        />
        <CopyLook current={name} disabled={drafts.busy} onCopy={(look) => drafts.applyEdit({ op: 'look', look })} />
      </>
    );
  } else if (shown === 'reading') {
    body = (
      <ReadingPanel
        description={dash.doc.description}
        frameHtml={dash.frame_html}
        tabs={tabs}
        canEdit={draftEditable}
        onDraftElsewhere={dash.can_edit && !archived && dash.version.kind !== 'draft'}
        busy={drafts.busy}
        error={drafts.status?.kind === 'error' ? drafts.status.text : undefined}
        onEdit={(edit) => drafts.applyEdit(edit, dash.version.number)}
      />
    );
  } else if (shown === 'comments') {
    body = (
      <CommentsPanel
        name={name}
        blocks={outline.map((b) => ({ name: b.name, label: b.label }))}
        startOn={commentOn}
        onStarted={() => setCommentOn(null)}
        focus={commentFocus}
        onOpenCount={setOpenComments}
        readOnly={archived}
      />
    );
  } else if (shown === 'page') {
    body = (
      <PagePanel
        dash={dash}
        onUploaded={(saved) => {
          setNotice(saved.status === 'unchanged' ? t('page.unchanged') : t('page.uploaded', { n: saved.version }));
          reloadDraft();
          shell.refreshLibrary();
        }}
        onAllowed={reloadDoc}
      />
    );
  } else if (shown === 'assumptions') {
    body = <AssumptionsBody assumptions={assumptions} busy={drafts.busy} onChecked={(keep) => drafts.applyEdit({ op: 'assumptions', keep })} />;
  }

  return (
    <div className={`dash${shown ? ' has-inspector' : ''}${studio ? ' is-editing' : ' is-reading'}`}>
      {studio && <StudioOutline blocks={pageBlocks} picked={picked} onPick={(block) => pick(block, true)} canAsk={Boolean(aiUsage?.enabled)} onPrepare={prepare} />}
      <div className="dash-main">
        <DashboardHeader
          dash={dash}
          editing={editing}
          studio={studio}
          canUndo={drafts.undoSteps.length > 0}
          canRedo={drafts.redoSteps.length > 0}
          onUndo={drafts.undo}
          onRedo={drafts.redo}
          onToggleEditing={toggleEditing}
          aiEnabled={Boolean(aiUsage?.enabled)}
          shown={shown}
          comments={dash.version.kind !== 'history' && !outside ? (openComments ?? dash.open_comments ?? 0) : undefined}
          onToggle={toggle}
          outside={Boolean(outside)}
        >
          <MoreMenu
            dash={dash}
            busy={moreBusy}
            onSelect={outside ? undefined : startSelecting}
            onHistory={() => setPanel('versions')}
            onSwitch={() => go(dash.version.kind === 'published' ? 'draft' : 'published')}
            onCopyLink={copyLink}
            onDuplicate={duplicate}
            onMove={move}
            onArchive={() => void archive()}
          />
          <PublishPopover
            name={name}
            dash={dash}
            team={team.name}
            assumptions={assumptions.length}
            onPublished={() => {
              setNotice(t('dash.publish.done'));
              shell.refreshLibrary();
              go('published');
              // A dashboard never published before opens at the address of its published version already:
              // going there changes nothing, so the page is read again to show what was published.
              reloadDoc();
            }}
            onStale={reloadDraft}
          />
        </DashboardHeader>

        <div className="dash-body">
          <DashboardTitle dash={dash} copied={copied} onRead={panels.some((p) => p.id === 'reading') ? () => setPanel('reading') : undefined} />

          <StatusStrip
            dash={dash}
            editing={editing}
            editStatus={drafts.status}
            selecting={selecting}
            notice={notice}
            assumptions={assumptions.length}
            busy={moreBusy}
            onRestoreArchived={restoreArchived}
            onDelete={() => void deleteForGood()}
            onRestoreVersion={drafts.restore}
            onToDraft={() => go('draft')}
            onStopSelecting={() => setSelecting(false)}
            onDismissNotice={() => setNotice('')}
            onShowAssumptions={() => setPanel('assumptions')}
          />
          <ErrorText>{moreError}</ErrorText>
          {!editing && drafts.status?.kind === 'error' && <ErrorText>{drafts.status.text}</ErrorText>}
          {docError && (
            <ErrorText
              action={
                <button type="button" className="btn btn-small" onClick={reloadDoc} disabled={docLoading}>
                  {t('common.retry')}
                </button>
              }
            >
              {docError}
            </ErrorText>
          )}

          {tabs.length > 0 && (
            <div className="tabs dash-tabs" role="tablist" aria-label={t('dash.tabs')}>
              {tabs.map((x) => (
                <button key={x.id} type="button" role="tab" aria-selected={x.id === activeTab} onClick={() => address.setTab(x.id)}>
                  {x.label}
                </button>
              ))}
            </div>
          )}

          <FilterBar
            filters={filters}
            values={values}
            data={data}
            locale={dash.locale}
            onChange={address.setValues}
            deps={dash.filter_deps}
            sources={dash.doc.data}
            status={dataStatus}
            loading={loading}
            onRefresh={refresh}
            onCsv={download}
            onImage={
              outside
                ? undefined
                : () => {
                    setSnapshotting(true);
                    tellFrame({ type: 'snapshot' });
                  }
            }
            imageBusy={snapshotting}
          />

          <ErrorText>{error}</ErrorText>
          {frameError && <ErrorText>{t('dash.frameError', { message: frameError })}</ErrorText>}
          <div className={frameWrapClass(loading || docLoading, Boolean(data))} aria-busy={loading || docLoading}>
            {/* New data over the old: a line moves along the top (the bar above says it in words). */}
            {(loading || docLoading) && data && (
              <div className="frame-progress" aria-hidden="true">
                <span />
              </div>
            )}
            {outside ? (
              <PageFrame page={outside} state={pageState} onRequest={onFrameRequest} />
            ) : (
              <DashboardFrame
              // A new script of the team's own components needs a new frame: its policy names the script's hash.
              key={`${dash.frame_plugins.join(',')}|${dash.frame_components?.sha256 ?? ''}`}
              plugins={dash.frame_plugins}
              components={dash.frame_components}
              payload={payload}
              onRequest={onFrameRequest}
              onFocus={scrollToChange}
              selecting={selecting}
              selected={selection !== null}
              editing={editing && dash.version.kind === 'draft'}
              command={frameCommand}
              onError={setFrameError}
              selection={{
                select: (s) => {
                  setSelection(s);
                  setSelecting(false);
                  setPanel((p) => (p === 'assistant' ? p : 'selection'));
                },
                cleared: () => setSelection(null),
                stopped: () => setSelecting(false),
                // Only while the person edits the draft: the frame cannot start edits on its own.
                edit: (e, rev) => {
                  if (editing && dash.version.kind === 'draft' && dash.can_edit) drafts.applyEdit(e, rev);
                },
                key: (k) => {
                  if (dash.can_edit && drafts.keysActive) (k === 'undo' ? drafts.undo : drafts.redo)();
                },
                pick: (block) => {
                  if (studio && outline.some((b) => b.name === block)) pick(block, false);
                },
              }}
              onSnapshot={(url, reason) => {
                setSnapshotting(false);
                if (url) downloadDataUrl(url, exportName(name, 'png'));
                else setError(reason || t('dash.export.imageFailed'));
              }}
            />
            )}
          </div>
          {drill && (
            <DrillPanel
              base={`/api/dashboards/${encodeURIComponent(name)}`}
              formats={installationExtras().formats}
              request={drill}
              label={own(dash.doc.drill, drill.name)?.label ?? drill.name}
              params={dataParams()}
              locale={dash.locale}
              onClose={() => setDrill(null)}
            />
          )}
        </div>
        {canAsk && !studio && !shown && !editing && !selecting && (
          <div className="ask-dock">
            <button type="button" className="ask-bar" onClick={() => setPanel('assistant')} title={`${t('dash.ask')} (Ctrl J)`}>
              <Icon icon={Sparkles} />
              <span className="ask-bar-text">{t('dash.ask')}</span>
              <span className="kbd ask-bar-kbd">Ctrl J</span>
            </button>
          </div>
        )}
      </div>

      <Inspector
        panels={panels}
        shown={shown}
        studio={studio}
        onShow={setPanel}
        chat={
          chatAlive && aiUsage?.enabled ? (
            <ChatPanel
              embedded
              draft={draft}
              dashboard={name}
              conversation={chatId}
              usage={aiUsage}
              context={chatContext}
              locale={dash.locale}
              selection={selection ? selectionLabel(selection) : null}
              onClearSelection={clearSelection}
              onChange={record}
              onShow={reveal}
            />
          ) : null
        }
      >
        {body}
      </Inspector>
    </div>
  );
}
