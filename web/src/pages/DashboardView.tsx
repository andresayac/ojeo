import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  chat,
  type AiUsage,
  type ChatChange,
  type ChatContext,
  type Dashboard,
  type DashboardData,
  type DashboardFilter,
  type DrillRows,
  type FilterValues,
  type FrameSelection,
  type Look,
  type Me,
  type TouchEdit,
} from '../api';
import { ChatPanel } from './ChatPanel';
import { getJson } from '../api';
import { SharePanel } from './SharePanel';
import { downloadDataUrl, ExportMenu, exportName } from './exportPage';
import { LookPicker } from './LookPicker';
import { SelectionCard, selectionLabel } from './SelectionCard';
import { HistoryPanel } from './HistoryPanel';
import { relativeTime, t, type MessageKey } from '../i18n';
import { Link, navigate, useLocation } from '../router';

const PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month', 'this_year', 'custom'] as const;

export interface FramePayload {
  html: string;
  data: DashboardData['data'];
  filters: DashboardData['filters'];
  theme: 'light' | 'dark';
  locale: string;
  tab?: string;
  /** Blocks to mark as just changed by the assistant. */
  highlight?: string[];
  /** Format, accent and density of the page. */
  look?: Look;
  /** Currency of the money formats. */
  currency?: string;
}

/** What the page inside the frame may ask for. Everything else it sends is ignored. */
export type FrameRequest =
  | { type: 'drill'; name: string; inputs: Record<string, string>; title?: string }
  | { type: 'download'; source: string };

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/** A selection reported by the frame, checked and trimmed: the frame runs page code, so nothing is taken as is. */
function frameSelection(value: unknown): FrameSelection | null {
  if (!isRecord(value) || typeof value['node'] !== 'number' || !Number.isInteger(value['node'])) return null;
  const point = isRecord(value['point']) ? value['point'] : null;
  const path = Array.isArray(value['path']) ? value['path'] : [];
  return {
    node: value['node'],
    block: clip(value['block'], 120),
    tag: clip(value['tag'], 40),
    text: clip(value['text'], 300),
    rows: (Array.isArray(value['rows']) ? value['rows'] : []).slice(0, 5).map((r) => (isRecord(r) ? r : undefined)),
    sources: (Array.isArray(value['sources']) ? value['sources'] : []).filter((s): s is string => typeof s === 'string').slice(0, 10),
    attributes: isRecord(value['attributes'])
      ? Object.fromEntries(Object.entries(value['attributes']).filter((e): e is [string, string] => typeof e[1] === 'string').slice(0, 30))
      : {},
    ...(point
      ? {
          point: {
            ...(typeof point['label'] === 'string' ? { label: clip(point['label'], 200) } : {}),
            ...(typeof point['column'] === 'string' ? { column: clip(point['column'], 120) } : {}),
            ...(isRecord(point['row']) ? { row: point['row'] } : {}),
          },
        }
      : {}),
    path: path
      .filter(isRecord)
      .slice(0, 20)
      .map((p) => ({ node: Number(p['node']), tag: clip(p['tag'], 40), current: p['current'] === true })),
  };
}

const WIDTH_NAMES = new Set(['full', 'two-thirds', 'half', 'third', 'quarter']);

/** An edit reported by the frame, checked: the frame runs page code, so nothing is taken as is. */
function frameEdit(value: unknown): TouchEdit | null {
  if (!isRecord(value)) return null;
  const block = clip(value['block'], 60);
  switch (value['op']) {
    case 'text':
      return typeof value['node'] === 'number' && Number.isInteger(value['node']) && typeof value['text'] === 'string'
        ? { op: 'text', node: value['node'], text: value['text'].slice(0, 2000) }
        : null;
    case 'move': {
      const target = clip(value['target'], 60);
      const place = value['place'] === 'before' ? 'before' : value['place'] === 'after' ? 'after' : null;
      return block && target && place ? { op: 'move', block, target, place } : null;
    }
    case 'width':
      return block && typeof value['width'] === 'string' && WIDTH_NAMES.has(value['width'])
        ? { op: 'width', block, width: value['width'] as Extract<TouchEdit, { op: 'width' }>['width'] }
        : null;
    case 'duplicate':
    case 'remove':
      return block ? { op: value['op'], block } : null;
    default:
      return null;
  }
}

function frameRequest(msg: unknown): FrameRequest | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m['type'] === 'download' && typeof m['source'] === 'string') return { type: 'download', source: m['source'] };
  if (m['type'] === 'drill' && typeof m['name'] === 'string') {
    const inputs: Record<string, string> = {};
    if (m['inputs'] && typeof m['inputs'] === 'object') {
      for (const [k, v] of Object.entries(m['inputs'] as Record<string, unknown>)) if (typeof v === 'string') inputs[k] = v.slice(0, 500);
    }
    return { type: 'drill', name: m['name'], inputs, ...(typeof m['title'] === 'string' ? { title: m['title'].slice(0, 200) } : {}) };
  }
  return null;
}

/** The sandboxed frame the page is drawn in. It only receives the page and its data. */
interface SelectionEvents {
  select(selection: FrameSelection): void;
  cleared(): void;
  /** The person left selection mode from inside the frame (Esc). */
  stopped(): void;
  /** An edit made by touching the page, in edit mode. */
  edit(edit: TouchEdit): void;
  /** Ctrl+Z or Ctrl+Y pressed inside the frame. */
  key(key: 'undo' | 'redo'): void;
}

export function DashboardFrame({
  plugins,
  payload,
  onRequest,
  onFocus,
  selecting,
  editing,
  command,
  selection,
  onSnapshot,
}: {
  plugins: string[];
  payload: FramePayload | null;
  /** The frame drew the page as a PNG (a data URL), or could not. */
  onSnapshot?: ((url: string | null) => void) | undefined;
  onRequest: (r: FrameRequest) => void;
  /** The frame drew a marked block at this height of the page. */
  onFocus?: (pageTop: number) => void;
  /** Selection mode: a click selects instead of acting. */
  selecting: boolean;
  /** Edit mode: texts can be typed over and blocks arranged. */
  editing: boolean;
  /** A message for the frame (clear the selection, widen it); sent once per seq. */
  command: { seq: number; msg: Record<string, unknown> } | null;
  selection?: SelectionEvents | undefined;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(360);
  const handler = useRef(onRequest);
  handler.current = onRequest;
  const focus = useRef(onFocus);
  focus.current = onFocus;
  const events = useRef(selection);
  events.current = selection;
  const snap = useRef(onSnapshot);
  snap.current = onSnapshot;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return;
      const msg = event.data as { type?: string; height?: unknown } | null;
      if (msg?.type === 'ready') setReady(true);
      if (msg?.type === 'height' && typeof msg.height === 'number') setHeight(Math.min(Math.max(msg.height, 120), 30_000));
      const top = (msg as { top?: unknown } | null)?.top;
      if (msg?.type === 'focus' && typeof top === 'number' && Number.isFinite(top)) {
        focus.current?.(ref.current.getBoundingClientRect().top + window.scrollY + top);
      }
      if (msg?.type === 'select') {
        const s = frameSelection((msg as { selection?: unknown }).selection);
        if (s) events.current?.select(s);
      }
      if (msg?.type === 'select-cleared') events.current?.cleared();
      if (msg?.type === 'snapshot') {
        const url = (msg as { url?: unknown }).url;
        snap.current?.(typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length < 80_000_000 ? url : null);
      }
      if (msg?.type === 'edit') {
        const edit = frameEdit((msg as { edit?: unknown }).edit);
        if (edit) events.current?.edit(edit);
      }
      if (msg?.type === 'edit-key') {
        const key = (msg as { key?: unknown }).key;
        if (key === 'undo' || key === 'redo') events.current?.key(key);
      }
      if (msg?.type === 'select-mode' && (msg as { on?: unknown }).on === false) events.current?.stopped();
      const request = frameRequest(msg);
      if (request) handler.current(request);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    // The frame has an opaque origin, so the target origin cannot be named;
    // the message goes to this frame's window only.
    if (ready && payload) ref.current?.contentWindow?.postMessage({ type: 'render', ...payload }, '*');
  }, [ready, payload]);

  useEffect(() => {
    if (ready) ref.current?.contentWindow?.postMessage({ type: 'select-mode', on: selecting }, '*');
  }, [ready, selecting]);

  useEffect(() => {
    if (ready) ref.current?.contentWindow?.postMessage({ type: 'edit-mode', on: editing }, '*');
  }, [ready, editing]);

  useEffect(() => {
    if (ready && command) ref.current?.contentWindow?.postMessage(command.msg, '*');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, command?.seq]);

  return (
    <iframe
      ref={ref}
      className="dash-frame"
      title={t('dash.frameTitle')}
      sandbox="allow-scripts"
      src={`/frame?plugins=${encodeURIComponent(plugins.join(','))}`}
      style={{ height }}
    />
  );
}

type DateFilter = Extract<DashboardFilter, { type: 'date_range' }>;
type ListFilterDef = Extract<DashboardFilter, { type: 'list' }>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const many = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []);

/** Multi-select chips. The choices come from a data source of the dashboard. */
export function ListFilter(props: {
  filter: ListFilterDef;
  values: FilterValues;
  data: DashboardData | null;
  locale: string;
  onChange: (next: FilterValues) => void;
}) {
  const { filter, values, data, locale, onChange } = props;
  const selected = many(values[filter.name]);
  // Choices seen while nothing was selected, so they stay visible after choosing one.
  const remembered = useRef<{ value: string; count?: number }[]>([]);
  const source = data?.data[filter.options.data];
  if (source && !('error' in source) && selected.length === 0) {
    const vi = source.columns.findIndex((c) => c.name === filter.options.column);
    const ci = filter.options.count ? source.columns.findIndex((c) => c.name === filter.options.count) : -1;
    const seen = new Map<string, number | undefined>();
    for (const row of source.rows) {
      const v = row[vi];
      if (v === null || v === undefined || v === '') continue;
      const key = String(v);
      const n = ci >= 0 ? Number(row[ci]) : undefined;
      seen.set(key, n === undefined || Number.isNaN(n) ? seen.get(key) : (seen.get(key) ?? 0) + n);
    }
    remembered.current = [...seen.entries()].map(([value, count]) => (count === undefined ? { value } : { value, count }));
  }
  const fmt = new Intl.NumberFormat(locale);
  const toggle = (value: string) => {
    const next = selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value];
    const out = { ...values };
    if (next.length) out[filter.name] = next;
    else delete out[filter.name];
    onChange(out);
  };
  return (
    <div className="filter list-filter">
      <span className="filter-label">{filter.label ?? filter.name}</span>
      <div className="chips">
        <button
          type="button"
          className={`chip-btn${selected.length === 0 ? ' on' : ''}`}
          aria-pressed={selected.length === 0}
          onClick={() => {
            const out = { ...values };
            delete out[filter.name];
            onChange(out);
          }}
        >
          {t('filter.all')}
        </button>
        {remembered.current.map((o) => (
          <button
            key={o.value}
            type="button"
            className={`chip-btn${selected.includes(o.value) ? ' on' : ''}`}
            aria-pressed={selected.includes(o.value)}
            onClick={() => toggle(o.value)}
          >
            {o.value}
            {o.count !== undefined && selected.length === 0 && <span className="chip-count">{fmt.format(o.count)}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function DateRangeFilter(props: {
  filter: DateFilter;
  values: FilterValues;
  resolved?: { from: string; to: string };
  locale: string;
  onChange: (next: FilterValues) => void;
}) {
  const { filter, values, resolved, locale, onChange } = props;
  const preset = one(values[filter.name]) ?? filter.default ?? 'last_30_days';
  const label = filter.label ?? filter.name;
  const fmt = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }), [locale]);
  const show = (d: string) => fmt.format(new Date(`${d}T00:00:00Z`));

  const set = (patch: Record<string, string | undefined>) => {
    const next = { ...values };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === '') delete next[k];
      else next[k] = v;
    }
    onChange(next);
  };

  return (
    <div className="filter">
      <label className="field inline">
        <span>{label}</span>
        <select
          value={preset}
          onChange={(e) => {
            const p = e.target.value;
            if (p === 'custom') {
              set({ [filter.name]: 'custom', [`${filter.name}.from`]: resolved?.from, [`${filter.name}.to`]: resolved?.to });
            } else {
              set({ [filter.name]: p, [`${filter.name}.from`]: undefined, [`${filter.name}.to`]: undefined });
            }
          }}
        >
          {PRESETS.map((p) => (
            <option key={p} value={p}>
              {t(`filter.${p}` as MessageKey)}
            </option>
          ))}
        </select>
      </label>
      {preset === 'custom' ? (
        <>
          <label className="field inline">
            <span>{t('filter.from')}</span>
            <input
              type="date"
              value={one(values[`${filter.name}.from`]) ?? resolved?.from ?? ''}
              onChange={(e) => set({ [`${filter.name}.from`]: e.target.value })}
            />
          </label>
          <label className="field inline">
            <span>{t('filter.to')}</span>
            <input
              type="date"
              value={one(values[`${filter.name}.to`]) ?? resolved?.to ?? ''}
              onChange={(e) => set({ [`${filter.name}.to`]: e.target.value })}
            />
          </label>
        </>
      ) : (
        resolved && <span className="muted small">{t('filter.range', { from: show(resolved.from), to: show(resolved.to) })}</span>
      )}
    </div>
  );
}

/** The version a data request is for: draft, published, or an earlier one by number. */
function versionQuery(dash: Dashboard): string {
  return dash.version.kind === 'history' ? String(dash.version.number) : dash.version.kind;
}

export function filterValuesFrom(query: URLSearchParams): FilterValues {
  const out: FilterValues = {};
  for (const [k, v] of query) {
    if (k === 'version' || k === 'fresh' || k === 'tab' || k === 'chat') continue;
    const prev = out[k];
    out[k] = prev === undefined ? v : [...many(prev), v];
  }
  return out;
}

export function toParams(values: FilterValues): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) for (const item of many(v)) params.append(k, item);
  return params;
}

export function DashboardView(props: { name: string; me: Me; team: Me['teams'][number]; theme: 'light' | 'dark' }) {
  const { name, team, theme } = props;
  const { query } = useLocation();
  // draft, an earlier version by number (editors), or by default the published one.
  const asked = query.get('version');
  const version = asked === 'draft' ? 'draft' : asked && /^\d{1,6}$/.test(asked) ? asked : undefined;
  const [dash, setDash] = useState<Dashboard | null | 'missing'>(null);
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(query));
  const fresh = useRef(false);
  const [data, setData] = useState<(DashboardData & { tab?: string | undefined }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // Seconds spent waiting for the data, shown after a moment.
  const [waited, setWaited] = useState(0);
  const prefetched = useRef(new Set<string>());
  const [publishing, setPublishing] = useState(false);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'team'>('team');
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState(() => query.get('tab') ?? '');
  const [drill, setDrill] = useState<Extract<FrameRequest, { type: 'drill' }> | null>(null);
  const [snapshotting, setSnapshotting] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  // The "More" menu: duplicate, move to an area, archive.
  const [moreOpen, setMoreOpen] = useState(false);
  const [areas, setAreas] = useState<{ id: string; name: string }[] | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState('');
  // The assistant: open when a link names a conversation.
  const [chatOpen, setChatOpen] = useState(() => query.has('chat'));
  const [chatId] = useState(() => query.get('chat'));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);
  const [highlight, setHighlight] = useState<string[]>([]);
  // Selecting part of the dashboard: what it is and where it comes from.
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<FrameSelection | null>(null);
  const [frameCommand, setFrameCommand] = useState<{ seq: number; msg: Record<string, unknown> } | null>(null);
  const tellFrame = (msg: Record<string, unknown>) => setFrameCommand((c) => ({ seq: (c?.seq ?? 0) + 1, msg }));
  // Editing by touching, and undo/redo of any change made in this visit (by hand or by the assistant).
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<{ undo: { from: number; to: number }[]; redo: { from: number; to: number }[] }>({ undo: [], redo: [] });
  const [editStatus, setEditStatus] = useState<{ kind: 'saving' | 'saved' | 'error'; text: string } | null>(null);
  const editBusy = useRef(false);
  const [dashReload, setDashReload] = useState(0);
  /** Reload the document without clearing the page (after the assistant saved a draft). */
  const quiet = useRef(false);
  const focusPending = useRef(false);

  useEffect(() => {
    chat.status().then(setAiUsage, () => setAiUsage(null));
  }, []);

  const keys = useRef<{ undo: () => void; redo: () => void; active: boolean }>({ undo: () => undefined, redo: () => undefined, active: false });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keys.current.active || !(e.ctrlKey || e.metaKey)) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest('input, textarea, select, [contenteditable="true"]') || target.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'y') {
        e.preventDefault();
        if (k === 'y' || e.shiftKey) keys.current.redo();
        else keys.current.undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const tabs = dash && dash !== 'missing' ? (dash.doc.tabs ?? []) : [];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : tabs[0]?.id;

  useEffect(() => {
    let live = true;
    if (!quiet.current) setDash(null);
    quiet.current = false;
    api
      .dashboard(name, version)
      .then((d) => {
        if (!live) return;
        setDash(d);
        setVisibility(d.can_publish_team ? 'team' : 'private');
        document.title = `${d.title} · ${t('app.name')}`;
      })
      .catch(() => live && setDash('missing'));
    return () => {
      live = false;
    };
  }, [name, version, dashReload]);

  const valuesKey = JSON.stringify(values);
  useEffect(() => {
    if (!dash || dash === 'missing') return;
    const controller = new AbortController();
    const params = toParams(values);
    params.set('version', versionQuery(dash));
    if (activeTab) params.set('tab', activeTab);
    if (fresh.current) params.set('fresh', '1');
    fresh.current = false;
    setLoading(true);
    setError('');
    api
      .data(name, params)
      .then((d) => {
        // The frame shows the tab its data belongs to, so switching never draws a tab without its data.
        if (!controller.signal.aborted) setData({ ...d, tab: activeTab });
      })
      .catch((err: Error) => !controller.signal.aborted && setError(err.message))
      .finally(() => !controller.signal.aborted && setLoading(false));
    const url = toParams(values);
    if (version) url.set('version', version);
    if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
    const qs = url.toString();
    history.replaceState(null, '', `/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dash, valuesKey, reload, activeTab]);

  useEffect(() => {
    if (!loading) {
      setWaited(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - started) / 1000)), 500);
    return () => clearInterval(timer);
  }, [loading]);

  // Once the tab on screen has its data, the other tabs load quietly: the server keeps
  // their data for a few minutes, so switching tabs does not wait again.
  useEffect(() => {
    if (loading || !dash || dash === 'missing' || !data || tabs.length < 2) return;
    const timer = setTimeout(() => {
      for (const tab of tabs) {
        if (tab.id === activeTab) continue;
        const params = toParams(values);
        params.set('version', versionQuery(dash));
        params.set('tab', tab.id);
        const key = params.toString();
        if (prefetched.current.has(key)) continue;
        prefetched.current.add(key);
        void api.data(name, params).catch(() => prefetched.current.delete(key));
      }
    }, 1500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, data]);

  const payload = useMemo<FramePayload | null>(
    () =>
      dash && dash !== 'missing' && data
        ? {
            html: dash.frame_html,
            data: data.data,
            filters: data.filters,
            theme,
            locale: dash.locale,
            ...(data.tab ? { tab: data.tab } : {}),
            ...(highlight.length ? { highlight } : {}),
            ...(dash.doc.look ? { look: dash.doc.look } : {}),
            currency: dash.currency,
          }
        : null,
    [dash, data, theme, highlight],
  );

  /** Shows the draft with the changed blocks marked, scrolling to the first one. */
  const showChange = (change: ChatChange & { undone?: boolean }) => {
    if (change.dashboard !== name) return;
    // The page changed: element numbers may point elsewhere now.
    setSelection(null);
    if (!change.undone && change.from >= 1) setEdits((h) => ({ undo: [...h.undo, { from: change.from, to: change.to }].slice(-50), redo: [] }));
    setHighlight(change.undone ? [] : [...change.blocks.added, ...change.blocks.changed]);
    focusPending.current = !change.undone;
    quiet.current = true;
    if (version !== 'draft') {
      const url = toParams(values);
      url.set('version', 'draft');
      navigate(`/d/${encodeURIComponent(name)}?${url.toString()}`);
    } else setDashReload((n) => n + 1);
  };

  const scrollToChange = (pageTop: number) => {
    if (!focusPending.current) return;
    focusPending.current = false;
    window.scrollTo({ top: Math.max(pageTop - 90, 0), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };

  const chatContext = (): ChatContext => ({
    dashboard: name,
    version: dash && dash !== 'missing' ? (dash.version.kind === 'history' ? dash.version.number : dash.version.kind) : version === 'draft' ? 'draft' : 'published',
    ...(activeTab ? { tab: activeTab } : {}),
    filters: values,
    ...(selection ? { selection: { node: selection.node, text: selection.text, rows: selection.rows, ...(selection.point ? { point: selection.point } : {}) } } : {}),
  });

  const clearSelection = () => {
    setSelection(null);
    tellFrame({ type: 'select-clear' });
  };

  /** Reloads the draft after a change, without clearing the page. */
  const reloadDraft = () => {
    quiet.current = true;
    if (version !== 'draft') {
      const url = toParams(values);
      url.set('version', 'draft');
      navigate(`/d/${encodeURIComponent(name)}?${url.toString()}`);
    } else setDashReload((n) => n + 1);
  };

  /** Runs one change against the draft on screen, one at a time. */
  const change = async (run: (base: number) => Promise<{ version: number }>, record: (base: number, saved: number) => void) => {
    if (!dash || dash === 'missing' || editBusy.current) return;
    editBusy.current = true;
    // Changes always apply to the latest draft, even when an earlier version is on screen.
    const base = dash.draft_version;
    setEditStatus({ kind: 'saving', text: t('edit.saving') });
    try {
      const saved = await run(base);
      if (saved.version === base) {
        setEditStatus({ kind: 'saved', text: t('edit.unchanged') });
      } else {
        record(base, saved.version);
        setEditStatus({ kind: 'saved', text: t('edit.saved', { n: saved.version }) });
      }
    } catch (err) {
      setEditStatus({ kind: 'error', text: err instanceof Error ? err.message : t('app.error') });
    } finally {
      editBusy.current = false;
      setSelection(null);
      reloadDraft();
    }
  };

  const applyEdit = (edit: TouchEdit) =>
    void change(
      (base) => api.edit(name, edit, base, t('edit.copyLabel')),
      (base, saved) => setEdits((h) => ({ undo: [...h.undo, { from: base, to: saved }].slice(-50), redo: [] })),
    );

  const undo = () => {
    const last = edits.undo.at(-1);
    if (!last) return;
    void change(
      (base) => api.revert(name, last.from, base),
      (_base, saved) => setEdits((h) => ({ undo: h.undo.slice(0, -1), redo: [...h.redo, { from: saved, to: last.to }] })),
    );
  };

  const redo = () => {
    const next = edits.redo.at(-1);
    if (!next) return;
    void change(
      (base) => api.revert(name, next.to, base),
      (base, saved) => setEdits((h) => ({ undo: [...h.undo, { from: base, to: saved }], redo: h.redo.slice(0, -1) })),
    );
  };

  keys.current = { undo, redo, active: editing || edits.undo.length > 0 || edits.redo.length > 0 };

  const toggleEditing = () => {
    const on = !editing;
    setSelecting(false);
    setEditing(on);
    // Editing is always on the latest draft.
    if (on && version !== 'draft') reloadDraft();
  };

  if (dash === null) return <p className="muted page">{t('app.loading')}</p>;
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
  const canPublish = !archived && dash.version.kind === 'draft' && (dash.can_publish_team || dash.can_publish_private);

  /** Runs an action of the "More" menu or of the archived notice, and shows its error next to it. */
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

  const openMore = () => {
    setMoreOpen((v) => !v);
    setMoreError('');
    if (areas === null && dash.can_edit) api.areas().then((r) => setAreas(r.areas), () => setAreas([]));
  };

  const duplicate = () =>
    void housekeeping(async () => {
      const copy = await api.duplicate(name, t('edit.copyLabel'));
      setMoreOpen(false);
      navigate(`/d/${encodeURIComponent(copy.name)}?version=draft`);
    });

  const move = (area: string | null) =>
    void housekeeping(async () => {
      await api.moveDashboard(name, area);
      quiet.current = true;
      setDashReload((n) => n + 1);
    });

  const archive = () => {
    if (!confirm(t('dash.archive.confirm', { title: dash.doc.title }))) return;
    void housekeeping(async () => {
      await api.archive(name);
      setMoreOpen(false);
      setEditing(false);
      setChatOpen(false);
      reloadDraft();
    });
  };

  const restoreArchived = () =>
    void housekeeping(async () => {
      await api.restore(name);
      setNotice(t('dash.restored'));
      reloadDraft();
    });

  const deleteForGood = () => {
    if (!confirm(t('dash.delete.confirm', { title: dash.doc.title }))) return;
    void housekeeping(async () => {
      await api.deleteDashboard(name);
      navigate('/?scope=archived');
    });
  };
  const showSwitch = dash.published && dash.can_edit && (dash.unpublished_changes || dash.version.kind === 'history');
  const go = (kind: 'draft' | 'published') => {
    const url = toParams(values);
    if (kind === 'draft') url.set('version', 'draft');
    const qs = url.toString();
    navigate(`/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
  };

  /** Query for data requests: the filters as people see them, and the version. */
  const dataParams = () => {
    const params = toParams(values);
    params.set('version', versionQuery(dash));
    return params;
  };

  /** Shows a version: the latest draft by its name, an earlier one by its number. */
  const viewVersion = (n: number, latest: boolean) => {
    const url = toParams(values);
    url.set('version', latest ? 'draft' : String(n));
    navigate(`/d/${encodeURIComponent(name)}?${url.toString()}`);
  };

  /** Brings an earlier version back as the new draft; the history keeps everything. */
  const restore = (n: number) =>
    void change(
      (base) => api.revert(name, n, base),
      (base, saved) => setEdits((h) => ({ undo: [...h.undo, { from: base, to: saved }].slice(-50), redo: [] })),
    );

  const download = (source: string) => {
    if (!dash.doc.data?.[source]) return;
    const a = document.createElement('a');
    a.href = `/api/dashboards/${encodeURIComponent(name)}/csv/${encodeURIComponent(source)}?${dataParams().toString()}`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const onFrameRequest = (r: FrameRequest) => {
    if (r.type === 'download') download(r.source);
    else if (dash.doc.drill?.[r.name]) setDrill(r);
  };

  const loadedSources = Object.keys(data?.data ?? {}).filter((s) => !('error' in (data?.data[s] ?? {})));

  const publish = async () => {
    setPublishBusy(true);
    setPublishError('');
    try {
      await api.publish(name, visibility);
      setPublishing(false);
      setNotice(t('dash.publish.done'));
      go('published');
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setPublishBusy(false);
    }
  };

  return (
    <section className={`page wide${chatOpen || selection || historyOpen ? ' with-chat' : ''}`}>
      <div className={`dash-layout${chatOpen || selection || historyOpen ? ' open' : ''}`}>
        <div className="dash-main">
          <nav className="crumbs">
            <Link href="/">{t('dash.back')}</Link>
          </nav>
          <div className="page-head">
            <div className="stack-tight">
              <h1>{dash.doc.title}</h1>
              <div className="row">
                <span className={`tag ${dash.version.kind === 'published' ? 'good' : 'warn'}`}>{t(`dash.version.${dash.version.kind}` as MessageKey)}</span>
                <span className="tag">{t(`dash.visibility.${dash.visibility}` as MessageKey)}</span>
                <span className="muted small">
                  {t('dash.savedBy', { number: dash.version.number, author: dash.version.author ?? '–', when: relativeTime(dash.version.saved_at) })}
                </span>
              </div>
              {dash.doc.description && <p className="muted">{dash.doc.description}</p>}
            </div>
            <div className="row">
              {dash.can_edit && !archived && (
                <button type="button" className="btn" aria-pressed={editing} title={t('edit.modeHint')} onClick={toggleEditing}>
                  {t('edit.mode')}
                </button>
              )}
              {editing && dash.version.kind === 'draft' && (
                <div className="popover-anchor">
                  <button type="button" className="btn" aria-expanded={lookOpen} onClick={() => setLookOpen((v) => !v)}>
                    {t('look.button')}
                  </button>
                  {lookOpen && (
                    <div className="popover look-popover" role="dialog" aria-label={t('look.title')}>
                      <div className="row spread">
                        <strong>{t('look.title')}</strong>
                        <button type="button" className="btn btn-small btn-ghost" onClick={() => setLookOpen(false)} aria-label={t('chat.close')}>
                          ✕
                        </button>
                      </div>
                      <LookPicker look={dash.doc.look ?? {}} onChange={(look) => applyEdit({ op: 'look', look })} theme={theme} preview={false} disabled={editBusy.current} />
                    </div>
                  )}
                </div>
              )}
              {(editing || edits.undo.length > 0 || edits.redo.length > 0) && (
                <div className="seg" role="group" aria-label={t('edit.history')}>
                  <button type="button" onClick={undo} disabled={!edits.undo.length} title={t('edit.undoHint')}>
                    {t('edit.undo')}
                  </button>
                  <button type="button" onClick={redo} disabled={!edits.redo.length} title={t('edit.redoHint')}>
                    {t('edit.redo')}
                  </button>
                </div>
              )}
              <button
                type="button"
                className="btn"
                aria-pressed={selecting}
                title={t('sel.modeHint')}
                onClick={() => {
                  setEditing(false);
                  setSelecting((v) => !v);
                }}
              >
                {t('sel.mode')}
              </button>
              {dash.can_edit && (
                <button type="button" className="btn" aria-pressed={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
                  {t('hist.open')}
                </button>
              )}
              {aiUsage?.enabled && !archived && (
                <button type="button" className="btn" aria-pressed={chatOpen} onClick={() => setChatOpen((v) => !v)}>
                  {t('chat.open')}
                </button>
              )}
              {!archived && (
                <div className="popover-anchor">
                  <button type="button" className="btn" aria-expanded={moreOpen} onClick={openMore}>
                    {t('dash.more')}
                  </button>
                  {moreOpen && (
                    <div className="popover more-popover" role="dialog" aria-label={t('dash.more')}>
                      <button type="button" className="btn btn-small" onClick={duplicate} disabled={moreBusy}>
                        {t('dash.duplicate')}
                      </button>
                      <p className="muted small">{t('dash.duplicate.hint')}</p>
                      {dash.can_edit && (
                        <label className="field">
                          <span>{t('dash.move')}</span>
                          <select value={dash.area?.id ?? ''} disabled={moreBusy || areas === null} onChange={(e) => move(e.target.value || null)}>
                            <option value="">{t('dash.move.none')}</option>
                            {(areas ?? []).map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {dash.can_edit && (
                        <button type="button" className="btn btn-small" onClick={archive} disabled={moreBusy}>
                          {t('dash.archive')}
                        </button>
                      )}
                      {moreError && <p className="form-error small">{moreError}</p>}
                    </div>
                  )}
                </div>
              )}
              {showSwitch && (
                <div className="seg" role="group">
                  <button type="button" aria-pressed={dash.version.kind === 'published'} onClick={() => go('published')}>
                    {t('dash.version.published')}
                  </button>
                  <button type="button" aria-pressed={dash.version.kind === 'draft'} onClick={() => go('draft')}>
                    {t('dash.version.draft')}
                  </button>
                </div>
              )}
              {dash.can_edit && !archived && (
                <div className="popover-anchor">
                  <button type="button" className="btn" aria-expanded={shareOpen} onClick={() => setShareOpen((v) => !v)}>
                    {t('share.button')}
                  </button>
                  {shareOpen && <SharePanel name={name} published={dash.published} onClose={() => setShareOpen(false)} />}
                </div>
              )}
              {canPublish && (
                <div className="popover-anchor">
                  <button type="button" className="btn btn-primary" onClick={() => setPublishing((v) => !v)} aria-expanded={publishing}>
                    {t('dash.publish')}
                  </button>
                  {publishing && (
                    <div className="popover" role="dialog" aria-label={t('dash.publish.title')}>
                      <strong>{t('dash.publish.title')}</strong>
                      {dash.can_publish_private && (
                        <label className="radio">
                          <input type="radio" name="vis" checked={visibility === 'private'} onChange={() => setVisibility('private')} />
                          {t('dash.publish.private')}
                        </label>
                      )}
                      {dash.can_publish_team && (
                        <label className="radio">
                          <input type="radio" name="vis" checked={visibility === 'team'} onChange={() => setVisibility('team')} />
                          {t('dash.publish.team', { team: team.name })}
                        </label>
                      )}
                      {publishError && <p className="form-error small">{publishError}</p>}
                      <div className="row end">
                        <button type="button" className="btn" onClick={() => setPublishing(false)}>
                          {t('dash.publish.cancel')}
                        </button>
                        <button type="button" className="btn btn-primary" onClick={() => void publish()} disabled={publishBusy}>
                          {publishBusy ? t('dash.publish.busy') : t('dash.publish.confirm')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {archived && (
            <div className="notice hist-notice" role="status">
              <span>{t('dash.archived.notice', { who: dash.archived_by ?? '–', when: dash.archived_at ? relativeTime(dash.archived_at) : '' })}</span>
              <span className="row">
                <button type="button" className="btn btn-small btn-primary" onClick={restoreArchived} disabled={moreBusy}>
                  {t('dash.restore')}
                </button>
                {dash.can_delete && (
                  <button type="button" className="btn btn-small danger" onClick={deleteForGood} disabled={moreBusy}>
                    {t('dash.delete')}
                  </button>
                )}
              </span>
              {moreError && <span className="form-error small">{moreError}</span>}
            </div>
          )}
          {dash.version.kind === 'draft' && !archived && <p className="notice">{t('dash.draftNotice')}</p>}
          {dash.version.kind === 'draft' && dash.can_edit && (dash.doc.assumptions?.length ?? 0) > 0 && (
            <section className="panel assumptions" aria-label={t('assume.title')}>
              <div className="stack-tight">
                <h2>{t('assume.title')}</h2>
                <p className="muted small">{t('assume.intro')}</p>
              </div>
              <ul>
                {dash.doc.assumptions!.map((a, i) => (
                  <li key={i}>
                    <span>{a}</span>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={editBusy.current}
                      onClick={() => applyEdit({ op: 'assumptions', keep: dash.doc.assumptions!.filter((x) => x !== a) })}
                    >
                      {t('assume.checked')}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {dash.version.kind === 'history' && (
            <div className="notice hist-notice" role="status">
              <span>{t('hist.notice', { n: dash.version.number, when: relativeTime(dash.version.saved_at), draft: dash.draft_version })}</span>
              <span className="row">
                <button type="button" className="btn btn-small btn-primary" onClick={() => restore(dash.version.number)}>
                  {t('hist.restore')}
                </button>
                <button type="button" className="btn btn-small" onClick={() => go('draft')}>
                  {t('hist.toDraft')}
                </button>
              </span>
            </div>
          )}
          {notice && (
            <p className="notice good" role="status">
              {notice}
            </p>
          )}

          {tabs.length > 0 && (
            <div className="seg dash-tabs" role="tablist" aria-label={t('dash.tabs')}>
              {tabs.map((x) => (
                <button key={x.id} type="button" role="tab" aria-selected={x.id === activeTab} onClick={() => setTab(x.id)}>
                  {x.label}
                </button>
              ))}
            </div>
          )}

          <div className="filter-bar">
            {(dash.doc.filters ?? []).filter((f) => !f.tabs || !activeTab || f.tabs.includes(activeTab)).map((f) => {
              if (f.type === 'list') {
                return <ListFilter key={f.name} filter={f} values={values} data={data} locale={dash.locale} onChange={setValues} />;
              }
              const resolved = data?.filters[f.name];
              return (
                <DateRangeFilter
                  key={f.name}
                  filter={f}
                  values={values}
                  {...(resolved && !Array.isArray(resolved) ? { resolved } : {})}
                  locale={dash.locale}
                  onChange={setValues}
                />
              );
            })}
            <div className="filter-status">
              <span className="muted small" role="status">
                {loading ? t('dash.loading') : data ? t('dash.updated', { time: new Date(data.loaded_at).toLocaleTimeString(dash.locale, { hour: '2-digit', minute: '2-digit' }) }) : ''}
              </span>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  fresh.current = true;
                  setReload((n) => n + 1);
                }}
                disabled={loading}
              >
                {t('dash.refresh')}
              </button>
              <ExportMenu
                sources={loadedSources.map((s) => ({ id: s, label: dash.doc.data?.[s]?.label ?? s }))}
                onCsv={download}
                onImage={() => {
                  setSnapshotting(true);
                  tellFrame({ type: 'snapshot' });
                }}
                imageBusy={snapshotting}
                disabled={!payload}
              />
            </div>
          </div>

          {error && <p className="form-error">{error}</p>}
          {selecting && (
            <p className="notice sel-notice" role="status">
              {t('sel.modeNotice')}
            </p>
          )}
          {editing && (
            <p className="notice edit-notice" role="status">
              <span>{t('edit.notice')}</span>
              {editStatus && <strong className={`edit-status ${editStatus.kind}`}>{editStatus.text}</strong>}
            </p>
          )}
          {!editing && editStatus?.kind === 'error' && (
            <p className="form-error" role="alert">
              {editStatus.text}
            </p>
          )}
          <div className={`frame-wrap${loading ? ' is-loading' : ''}`} aria-busy={loading}>
            {loading && (
              <div className="frame-loading" role="status">
                <span className="spinner" aria-hidden="true" />
                <span>
                  {tabs.length > 1 && data?.tab !== activeTab
                    ? t('dash.loadingTab', { tab: tabs.find((x) => x.id === activeTab)?.label ?? '' })
                    : t('dash.loadingData')}
                  {waited >= 2 ? ` · ${t('dash.waited', { n: waited })}` : ''}
                </span>
              </div>
            )}
            <DashboardFrame
              key={dash.frame_plugins.join(',')}
              plugins={dash.frame_plugins}
              payload={payload}
              onRequest={onFrameRequest}
              onFocus={scrollToChange}
              selecting={selecting}
              editing={editing && dash.version.kind === 'draft'}
              command={frameCommand}
              selection={{
                select: (s) => {
                  setSelection(s);
                  setSelecting(false);
                },
                cleared: () => setSelection(null),
                stopped: () => setSelecting(false),
                // Only while the person edits the draft: the frame cannot start edits on its own.
                edit: (e) => {
                  if (editing && dash.version.kind === 'draft' && dash.can_edit) applyEdit(e);
                },
                key: (k) => {
                  if (dash.can_edit && keys.current.active) (k === 'undo' ? undo : redo)();
                },
              }}
              onSnapshot={(url) => {
                setSnapshotting(false);
                if (url) downloadDataUrl(url, exportName(name, 'png'));
                else setError(t('dash.export.imageFailed'));
              }}
            />
          </div>
          {drill && (
            <DrillPanel
              base={`/api/dashboards/${encodeURIComponent(name)}`}
              request={drill}
              label={dash.doc.drill?.[drill.name]?.label ?? drill.name}
              params={dataParams()}
              locale={dash.locale}
              onClose={() => setDrill(null)}
            />
          )}
        </div>
        {(chatOpen || selection || historyOpen) && (
          <div className="side">
            {historyOpen && (
              <HistoryPanel
                name={name}
                shown={dash.version.number}
                reloadKey={dash.draft_version}
                busy={editBusy.current}
                onView={viewVersion}
                onRestore={restore}
                onClose={() => setHistoryOpen(false)}
              />
            )}
            {selection && (
              <SelectionCard
                selection={selection}
                dashboard={dash}
                data={data}
                canAsk={Boolean(aiUsage?.enabled) && !chatOpen}
                onAsk={() => setChatOpen(true)}
                onClear={clearSelection}
                onPath={(depth) => tellFrame({ type: 'select-path', depth })}
                onSelectAnother={() => setSelecting(true)}
              />
            )}
            {chatOpen && (
              <ChatPanel
                dashboard={name}
                conversation={chatId}
                usage={aiUsage}
                context={chatContext}
                locale={dash.locale}
                selection={selection ? selectionLabel(selection) : null}
                onClearSelection={clearSelection}
                onChange={showChange}
                onShow={showChange}
                onClose={() => setChatOpen(false)}
              />
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** The rows behind a figure, in a dialog over the page, with a CSV download. */
export function DrillPanel(props: {
  /** Where the page came from: /api/dashboards/NAME or /api/shared/TOKEN. */
  base: string;
  /** Sent with every request of a shared page that has a password. */
  shareKey?: string | undefined;
  request: Extract<FrameRequest, { type: 'drill' }>;
  label: string;
  params: URLSearchParams;
  locale: string;
  onClose: () => void;
}) {
  const { base, request, onClose, shareKey } = props;
  const [rows, setRows] = useState<DrillRows | null>(null);
  const [error, setError] = useState('');
  const closeRef = useRef<HTMLButtonElement>(null);
  const params = new URLSearchParams(props.params);
  for (const [k, v] of Object.entries(request.inputs)) params.set(`in.${k}`, v);
  const qs = params.toString();
  const csvParams = new URLSearchParams(qs);
  if (shareKey) csvParams.set('key', shareKey);

  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setError('');
    getJson<DrillRows>(`${base}/drill/${encodeURIComponent(request.name)}?${qs}`, shareKey).then(
      (r) => !controller.signal.aborted && setRows(r),
      (err: Error) => !controller.signal.aborted && setError(err.message),
    );
    return () => controller.abort();
  }, [base, request.name, qs, shareKey]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, [onClose]);

  const number = new Intl.NumberFormat(props.locale, { maximumFractionDigits: 2 });
  const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'number' ? number.format(v) : String(v));
  // Columns empty in every row (e.g. order fields in a list of leads) are left out.
  const shown = rows ? rows.columns.map((_c, j) => j).filter((j) => rows.rows.some((r) => cell(r[j]) !== '')) : [];
  const csv = `${base}/drill/${encodeURIComponent(request.name)}/csv?${csvParams.toString()}`;

  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="drill-title">
        <div className="modal-head">
          <div className="stack-tight">
            <h2 id="drill-title">{request.title || props.label}</h2>
            <span className="muted small">
              {request.title ? `${props.label} · ` : ''}
              {rows
                ? t(rows.truncated ? 'drill.truncated' : 'drill.rows', { n: new Intl.NumberFormat(props.locale).format(rows.rows.length) })
                : t('app.loading')}
            </span>
          </div>
          <div className="row">
            {rows && rows.rows.length > 0 && (
              <a className="btn btn-small" href={csv} download>
                {t('drill.csv')}
              </a>
            )}
            <button ref={closeRef} type="button" className="btn btn-small btn-ghost" onClick={onClose}>
              {t('drill.close')}
            </button>
          </div>
        </div>
        {error && <p className="form-error">{error}</p>}
        {rows && rows.rows.length === 0 && <p className="muted">{t('drill.empty')}</p>}
        {rows && rows.rows.length > 0 && (
          <div className="modal-body">
            <table className="admin-table drill-table">
              <thead>
                <tr>
                  {shown.map((j) => (
                    <th key={rows.columns[j]!.name}>{rows.columns[j]!.title}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.rows.map((r, i) => (
                  <tr key={i}>
                    {shown.map((j) => (
                      <td key={j} className={typeof r[j] === 'number' ? 'num' : undefined}>
                        {cell(r[j])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
