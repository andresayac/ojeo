import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow,
  Archive,
  ArrowDown,
  ArrowUp,
  ChartColumn,
  ChartLine,
  Check,
  ChevronRight,
  Copy,
  Hash,
  Table2,
  Trash2,
  Type,
  type LucideIcon,
  CircleCheck,
  CopyPlus,
  Ellipsis,
  Eye,
  FilePen,
  FolderInput,
  History,
  Link as LinkIcon,
  MousePointerClick,
  PanelLeftClose,
  PanelRightClose,
  Pencil,
  Redo2,
  RefreshCw,
  Send,
  Share2,
  Sparkles,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react';
import {
  api,
  chat,
  downloadFile,
  errorText,
  getJson,
  isApiError,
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
import { SharePanel } from './SharePanel';
import { downloadDataUrl, ExportMenu, exportName } from './exportPage';
import { LookPicker } from './LookPicker';
import { kindOf, SelectionCard, selectionLabel } from './SelectionCard';
import { HistoryPanel } from './HistoryPanel';
import { answerScriptRequest } from '../frameScripts';
import { plural, relativeTime, t, type MessageKey } from '../i18n';
import { Link, useLocation, useNavigate } from '../router';
import { useTab, useTabActive, useTabTitle } from '../tabs';
import { rememberDashboard, useShell } from '../shell';
import { confirmAction, copyText, ErrorText, Icon, Popover, scrollToPoint, useDialogFocus } from '../ui';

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
  /** The data is on its way: the frame draws the blocks with placeholders. */
  skeleton?: boolean;
  /** The version drawn: the frame names it in every edit, so a text edit applies to the page it was typed on. */
  rev?: number;
}

/** What a page needs to be drawn: a dashboard, or what a share link shows of one. */
export interface FramePage {
  frame_html: string;
  locale: string;
  currency: string;
  doc: { look?: Look };
}

/** Data for the page, with the tab and the version it was read for. */
export type PageData = DashboardData & { tab?: string | undefined; version?: string | undefined };

/** What the frame draws while a dashboard's first data loads: its blocks, without numbers. */
export function skeletonPayload(dash: FramePage, theme: 'light' | 'dark', tab?: string): FramePayload {
  return {
    html: dash.frame_html,
    data: {},
    filters: {},
    theme,
    locale: dash.locale,
    ...(tab ? { tab } : {}),
    ...(dash.doc.look ? { look: dash.doc.look } : {}),
    currency: dash.currency,
    skeleton: true,
  };
}

/**
 * What the frame is asked to draw. Each new payload rebuilds the page and every
 * chart in the frame (and forgets how a table was sorted), so a new one is made
 * only when what is drawn changes: the page, its data, the theme, the marked
 * blocks. Waiting for data, or a reload that brings the same page, sends nothing.
 * Data read for another version than the page on screen is not drawn with it:
 * the frame keeps what it has until the matching data comes.
 */
export function useFramePayload(
  page: FramePage | null,
  data: PageData | null,
  o: { theme: 'light' | 'dark'; loading: boolean; tab?: string | undefined; version?: string | undefined; rev?: number | undefined; highlight?: string[] | undefined },
): FramePayload | null {
  const html = page?.frame_html ?? '';
  const locale = page?.locale ?? '';
  const currency = page?.currency ?? '';
  const lookKey = page?.doc.look ? JSON.stringify(page.doc.look) : '';
  const current = data && (o.version === undefined || data.version === o.version) ? data : null;
  const highlightKey = (o.highlight ?? []).join('\n');
  const drawn = useMemo<FramePayload | null>(() => {
    if (!page || !current) return null;
    const look = lookKey ? (JSON.parse(lookKey) as Look) : undefined;
    const highlight = highlightKey ? highlightKey.split('\n') : [];
    return {
      html,
      data: current.data,
      filters: current.filters,
      theme: o.theme,
      locale,
      ...(current.tab ? { tab: current.tab } : {}),
      ...(highlight.length ? { highlight } : {}),
      ...(look ? { look } : {}),
      currency,
      ...(o.rev !== undefined ? { rev: o.rev } : {}),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, locale, currency, lookKey, current, o.theme, highlightKey, o.rev]);
  const waiting = !data && o.loading;
  const skeleton = useMemo<FramePayload | null>(
    () => (page && waiting ? skeletonPayload(page, o.theme, o.tab) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [html, locale, currency, lookKey, o.theme, o.tab, waiting],
  );
  const last = useRef<FramePayload | null>(null);
  if (drawn) last.current = drawn;
  return drawn ?? (data ? last.current : skeleton);
}

/** An entry of a record the page wrote (its data sources, its detail lists), by its own name only. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The frame's wrapper: placeholders while the first data loads, the page softened while new data comes. */
export function frameWrapClass(loading: boolean, hasData: boolean): string {
  if (loading) return hasData ? 'frame-wrap is-refreshing' : 'frame-wrap is-waiting';
  return hasData ? 'frame-wrap' : 'frame-wrap is-empty';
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

/** What the drawn page reports while the person selects or edits. */
interface SelectionEvents {
  select(selection: FrameSelection): void;
  cleared(): void;
  /** The person left selection mode from inside the frame (Esc). */
  stopped(): void;
  /** An edit made by touching the page, in edit mode; rev is the version the frame had drawn. */
  edit(edit: TouchEdit, rev: number | undefined): void;
  /** Ctrl+Z or Ctrl+Y pressed inside the frame. */
  key(key: 'undo' | 'redo'): void;
  /** A block picked by clicking it, in edit mode. */
  pick(block: string): void;
}

/** A command for the frame (clear the selection, widen it, draw a picture of the page). */
export type FrameCommand = { seq: number; msg: Record<string, unknown> };

/** How long the frame may take to draw the page as an image before it counts as failed. */
const SNAPSHOT_TIMEOUT = 30_000;

/**
 * Whether the person just clicked or typed. Activation inside the frame counts for this page too; a
 * browser without the API is trusted, as before it existed.
 */
const userActed = () => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true;

/**
 * The sandboxed frame the page is drawn in. It only receives the page and its data.
 * The page in it runs code the assistant wrote, so what it sends back is only taken
 * when it makes sense now: a selection while selecting, an edit while editing, a
 * picture when one was asked for, a download or a detail list right after a click.
 */
export function DashboardFrame({
  plugins,
  payload,
  onRequest,
  onFocus,
  selecting,
  selected = false,
  editing,
  command,
  selection,
  onSnapshot,
  onError,
}: {
  plugins: string[];
  payload: FramePayload | null;
  /** The frame drew the page as a PNG (a data URL), or could not (null). */
  /** The picture as a data URL, or null with the frame's reason when it could not make one. */
  onSnapshot?: ((url: string | null, reason?: string) => void) | undefined;
  onRequest: (r: FrameRequest) => void;
  /** The frame drew a marked block this far from the top of the window; frame is the iframe. */
  onFocus?: (viewportTop: number, frame: HTMLElement) => void;
  /** Selection mode: a click selects instead of acting. */
  selecting: boolean;
  /** Something is selected: the frame may report it again, wider or narrower. */
  selected?: boolean;
  /** Edit mode: texts can be typed over and blocks arranged. */
  editing: boolean;
  /** A message for the frame; each seq is sent once, and only to the frame that was there when it was given. */
  command: FrameCommand | null;
  selection?: SelectionEvents | undefined;
  /** The page could not be drawn (its message), or it was drawn again (null). */
  onError?: ((message: string | null) => void) | undefined;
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
  const failed = useRef(onError);
  failed.current = onError;
  const modes = useRef({ selecting, selected, editing });
  modes.current = { selecting, selected, editing };
  // Commands given before this frame existed are not for it (a picture asked of the frame before it).
  const sent = useRef(command?.seq ?? 0);
  /** A picture was asked for and not answered yet: its timer. */
  const snapshotTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const snapshotDone = (url: string | null, reason?: string) => {
    if (!snapshotTimer.current) return;
    clearTimeout(snapshotTimer.current);
    snapshotTimer.current = null;
    snap.current?.(url, reason);
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (answerScriptRequest(msg, ref.current.contentWindow!)) return;
      const type = msg['type'];
      const mode = modes.current;
      if (type === 'ready') setReady(true);
      else if (type === 'height' && typeof msg['height'] === 'number') setHeight(Math.min(Math.max(msg['height'], 120), 30_000));
      else if (type === 'focus' && typeof msg['top'] === 'number' && Number.isFinite(msg['top'])) {
        focus.current?.(ref.current.getBoundingClientRect().top + msg['top'], ref.current);
      } else if (type === 'select') {
        if (!mode.selecting && !mode.selected) return;
        const s = frameSelection(msg['selection']);
        if (s) events.current?.select(s);
      } else if (type === 'select-cleared') events.current?.cleared();
      else if (type === 'snapshot') {
        const url = msg['url'];
        // The frame says why it made no picture (too many parts, too tall); the text is its own, cut short.
        const reason = typeof msg['error'] === 'string' ? msg['error'].slice(0, 300) : undefined;
        snapshotDone(typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length < 80_000_000 ? url : null, reason);
      } else if (type === 'edit') {
        if (!mode.editing) return;
        const edit = frameEdit(msg['edit']);
        const rev = typeof msg['rev'] === 'number' && Number.isInteger(msg['rev']) && msg['rev'] > 0 ? msg['rev'] : undefined;
        if (edit) events.current?.edit(edit, rev);
      } else if (type === 'edit-pick') {
        if (!mode.editing) return;
        const block = clip(msg['block'], 60);
        if (block) events.current?.pick(block);
      } else if (type === 'edit-key') {
        if (!mode.editing) return;
        const key = msg['key'];
        if (key === 'undo' || key === 'redo') events.current?.key(key);
      } else if (type === 'select-mode') {
        if (msg['on'] === false) events.current?.stopped();
      } else if (type === 'error') failed.current?.(clip(msg['message'], 300) || t('dash.frameError.unknown'));
      else if (type === 'rendered') failed.current?.(null);
      else {
        // A download or a detail list: only right after the person clicked something in the page.
        const request = frameRequest(msg);
        if (request && userActed()) handler.current(request);
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (snapshotTimer.current) clearTimeout(snapshotTimer.current);
    };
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
    if (!ready || !command || command.seq <= sent.current) return;
    sent.current = command.seq;
    if (command.msg['type'] === 'snapshot') {
      if (snapshotTimer.current) clearTimeout(snapshotTimer.current);
      // A page that never answers does not leave the download button spinning.
      snapshotTimer.current = setTimeout(() => {
        snapshotTimer.current = null;
        snap.current?.(null);
      }, SNAPSHOT_TIMEOUT);
    }
    ref.current?.contentWindow?.postMessage(command.msg, '*');
  }, [ready, command]);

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
  // Choices seen while nothing was selected, so they stay visible after choosing one
  // (the source may be filtered by this same filter, and then shows only what is chosen).
  const remembered = useRef<{ value: string; count?: number }[]>([]);
  const source = own(data?.data, filter.options.data);
  let read: { value: string; count?: number }[] = [];
  if (source && !('error' in source)) {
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
    read = [...seen.entries()].map(([value, count]) => (count === undefined ? { value } : { value, count }));
    if (selected.length === 0) remembered.current = read;
  }
  // A page opened with a choice made (from a link, a restored tab) has not seen the whole list yet: it shows what
  // the data has now, and whatever is chosen is always there to be unchosen.
  const known = remembered.current.length ? remembered.current : read;
  const choices = [...known, ...selected.filter((v) => !known.some((o) => o.value === v)).map((value) => ({ value }))];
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
        {choices.map((o: { value: string; count?: number }) => (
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

type Panel = 'block' | 'look' | 'assistant' | 'selection' | 'share' | 'versions' | 'assumptions';

const WIDTHS = ['full', 'two-thirds', 'half', 'third', 'quarter'] as const;
type Width = (typeof WIDTHS)[number];

/** A block of the page as the outline lists it. */
interface OutlineBlock {
  name: string;
  label: string;
  kind: string;
  width: Width;
  tab: string | null;
}

/** The blocks of a page, in order, read from its markup without running anything in it. */
function outlineOf(html: string): OutlineBlock[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const out: OutlineBlock[] = [];
  for (const el of Array.from(doc.body.children)) {
    const name = el.getAttribute('data-block');
    if (el.tagName.toLowerCase() !== 'section' || !name) continue;
    const heading = el.querySelector('h1, h2, h3, h4')?.textContent?.replace(/\s+/g, ' ').trim();
    const custom = Array.from(el.querySelectorAll('*')).find((x) => x.tagName.includes('-'))?.tagName.toLowerCase();
    const plain = el.querySelector('table') ? 'table' : el.querySelector('ul, ol') ? 'ul' : 'p';
    const width = el.getAttribute('data-width');
    out.push({
      name,
      label: heading || name,
      kind: kindOf(custom ?? plain),
      width: (WIDTHS as readonly string[]).includes(width ?? '') ? (width as Width) : 'full',
      tab: el.getAttribute('data-tab'),
    });
  }
  return out;
}

/** What the palette offers: each one starts a request to the assistant. */
const ELEMENTS: { id: string; icon: LucideIcon; label: MessageKey; prompt: MessageKey }[] = [
  { id: 'kpi', icon: Hash, label: 'studio.el.kpi', prompt: 'studio.el.kpi.prompt' },
  { id: 'bar', icon: ChartColumn, label: 'studio.el.bar', prompt: 'studio.el.bar.prompt' },
  { id: 'line', icon: ChartLine, label: 'studio.el.line', prompt: 'studio.el.line.prompt' },
  { id: 'table', icon: Table2, label: 'studio.el.table', prompt: 'studio.el.table.prompt' },
  { id: 'text', icon: Type, label: 'studio.el.text', prompt: 'studio.el.text.prompt' },
];

/** A change on the undo or redo stack: the draft went from one version to another. */
interface Step {
  from: number;
  to: number;
}

/** How long a filter waits for the next one before asking for data: picking several chips asks once. */
const DATA_DEBOUNCE = 250;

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
  const [dash, setDash] = useState<Dashboard | null | 'missing'>(null);
  /** The page is being read again (another version, a new draft): what is on screen stays, softened. */
  const [docLoading, setDocLoading] = useState(false);
  /** Reading the page failed for a reason other than it not existing: said, with a way to try again. */
  const [docError, setDocError] = useState('');
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(query));
  const fresh = useRef(false);
  const [data, setData] = useState<PageData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // Seconds spent waiting for the data, shown after a moment.
  const [waited, setWaited] = useState(0);
  const prefetched = useRef(new Set<string>());
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState('');
  /** The visibility the person picked in the publish dialog; until then, the dashboard's own. */
  const [visibility, setVisibility] = useState<'private' | 'team' | null>(null);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState(() => query.get('tab') ?? '');
  const [drill, setDrill] = useState<Extract<FrameRequest, { type: 'drill' }> | null>(null);
  // The one side panel: the assistant (open when a link names a conversation), the selection, the versions or the assumptions.
  const [panel, setPanel] = useState<Panel | null>(() => (query.has('chat') ? 'assistant' : null));
  // Once opened, the assistant stays alive behind the other panels, so a running answer is not cut.
  const [chatAlive, setChatAlive] = useState(() => query.has('chat'));
  const [chatId] = useState(() => query.get('chat'));
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);
  /** Blocks the assistant just changed, marked once the version it saved is on screen. */
  const [highlight, setHighlight] = useState<{ blocks: string[]; version: number } | null>(null);
  // Selecting part of the dashboard: what it is and where it comes from.
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<FrameSelection | null>(null);
  const [frameCommand, setFrameCommand] = useState<FrameCommand | null>(null);
  const tellFrame = (msg: Record<string, unknown>) => setFrameCommand((c) => ({ seq: (c?.seq ?? 0) + 1, msg }));
  /** The page in the frame could not be drawn: what the frame said. */
  const [frameError, setFrameError] = useState<string | null>(null);
  // Editing by touching, and undo/redo of any change made in this visit (by hand or by the assistant).
  const [editing, setEditing] = useState(false);
  const [editStatus, setEditStatus] = useState<{ kind: 'saving' | 'saved' | 'error'; text: string } | null>(null);
  /*
   * Changes run one after another, in the order they were made, each on the draft the one before it
   * saved: latest is the newest draft version known (from saves and reads), so a change made right
   * after another is not refused as "someone saved it". The undo stack knows the version it leads to
   * (stackAt); when the draft moved without it (another person, another window), it is cleared.
   */
  const stack = useRef<{ undo: Step[]; redo: Step[] }>({ undo: [], redo: [] });
  const [, redrawStack] = useState(0);
  const setStack = (next: { undo: Step[]; redo: Step[] }) => {
    stack.current = { undo: next.undo.slice(-50), redo: next.redo.slice(-50) };
    redrawStack((n) => n + 1);
  };
  const stackAt = useRef<number | null>(null);
  const latest = useRef<number | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pendingRef = useRef(0);
  const [pending, setPending] = useState(0);
  const editBusy = pending > 0;
  const [dashReload, setDashReload] = useState(0);
  const [copied, setCopied] = useState(false);
  // Downloading the page as an image, and the housekeeping of the menu: duplicate, move to an area, archive.
  const [snapshotting, setSnapshotting] = useState(false);
  const [areas, setAreas] = useState<{ id: string; name: string }[] | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState('');
  // The studio: the block picked to change, and a request prepared for the assistant.
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ seq: number; text: string } | null>(null);
  /** A share link just made: its address is shown once, and kept here until dismissed, wherever the panels go. */
  const [sharedLink, setSharedLink] = useState<string | null>(null);
  const focusPending = useRef(false);
  const hasDash = useRef(false);

  useEffect(() => {
    chat.status().then(setAiUsage, () => setAiUsage(null));
  }, []);

  useEffect(() => {
    if (panel === 'assistant') setChatAlive(true);
  }, [panel]);

  // The areas a dashboard can move to, for the menu.
  const canEdit = typeof dash === 'object' && dash !== null && dash.can_edit;
  useEffect(() => {
    if (canEdit && areas === null) api.areas().then((r) => setAreas(r.areas), () => setAreas([]));
  }, [canEdit, areas]);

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
  // Ctrl+J (⌘J) opens or closes the assistant beside the dashboard, from anywhere on the page.
  const canAsk = Boolean(aiUsage?.enabled) && dash !== null && dash !== 'missing' && !dash.archived;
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
  const tabs = dash && dash !== 'missing' ? (dash.doc.tabs ?? []) : [];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : tabs[0]?.id;

  /** A page read from the server: the newest draft known, and whether the undo stack still leads to it. */
  const reconcile = (d: Dashboard) => {
    const known = latest.current ?? 0;
    // An older answer (read while a change was saving) says nothing new.
    if (d.draft_version < known) return;
    latest.current = d.draft_version;
    if (pendingRef.current === 0 && stackAt.current !== null && d.draft_version !== stackAt.current) {
      // The draft moved without this page: undoing now would overwrite someone else's change.
      stackAt.current = null;
      setStack({ undo: [], redo: [] });
    }
  };

  // The page. Once one is on screen it is never taken away: another version, a new draft or a reload
  // soften it while the next one comes, so the frame and a running answer of the assistant stay.
  useEffect(() => {
    let live = true;
    setDocLoading(true);
    api
      .dashboard(name, version)
      .then((d) => {
        if (!live) return;
        hasDash.current = true;
        reconcile(d);
        setDash(d);
        setDocError('');
        rememberDashboard(team.id, name, d.title);
      })
      .catch((err: unknown) => {
        if (!live) return;
        // Only a first read that the server answers "not found" or "not yours" means there is no such dashboard.
        if (!hasDash.current && (isApiError(err, 404) || isApiError(err, 403))) setDash('missing');
        else setDocError(errorText(err, t('app.error')));
      })
      .finally(() => live && setDocLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, version, dashReload, team.id]);

  /** The version on screen, as data requests name it; its number changes with each new draft. */
  const shownVersion = dash && dash !== 'missing' ? `${versionQuery(dash)}:${dash.version.number}` : '';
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
    const forVersion = shownVersion;
    const forTab = activeTab;
    // The first data comes at once; later ones wait a moment for the next filter.
    const timer = setTimeout(
      () => {
        api
          .data(name, params, controller.signal)
          .then((d) => {
            // The frame shows the tab its data belongs to, so switching never draws a tab without its data.
            if (!controller.signal.aborted) setData({ ...d, tab: forTab, version: forVersion });
          })
          .catch((err: unknown) => {
            if (!controller.signal.aborted) setError(errorText(err, t('app.error')));
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      data ? DATA_DEBOUNCE : 0,
    );
    const url = toParams(values);
    if (version) url.set('version', version);
    if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
    const qs = url.toString();
    navigate(`/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`, { silent: true });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownVersion, valuesKey, reload, activeTab]);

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

  const page = dash && dash !== 'missing' ? dash : null;
  const payload = useFramePayload(page, data, {
    theme,
    loading,
    tab: activeTab,
    version: shownVersion,
    rev: page?.version.number,
    highlight: highlight && page && highlight.version === page.version.number ? highlight.blocks : undefined,
  });

  /** Goes to the latest draft, or reads it again when it is on screen. */
  const reloadDraft = () => {
    if (version !== 'draft') {
      const url = toParams(values);
      url.set('version', 'draft');
      navigate(`/d/${encodeURIComponent(name)}?${url.toString()}`);
    } else setDashReload((n) => n + 1);
  };

  /** Shows a change of the assistant: the draft, with the blocks it changed marked, scrolled to the first one. */
  const reveal = (change: ChatChange & { undone?: boolean }) => {
    if (change.dashboard !== name) return;
    // The page changed: element numbers may point elsewhere now.
    setSelection(null);
    // Marked on the draft as it is now: for an earlier change, the blocks it touched in today's draft.
    setHighlight(change.undone ? null : { blocks: [...change.blocks.added, ...change.blocks.changed], version: Math.max(change.to, latest.current ?? 0) });
    focusPending.current = !change.undone;
    reloadDraft();
  };

  /** A change the assistant just saved (or pinned): it goes on the undo stack, then shows. */
  const record = (change: ChatChange & { undone?: boolean }) => {
    if (change.dashboard !== name) return;
    if (!change.undone) {
      latest.current = Math.max(latest.current ?? 0, change.to);
      if (change.from >= 1) {
        setStack({ undo: [...stack.current.undo, { from: change.from, to: change.to }], redo: [] });
        stackAt.current = change.to;
      }
    }
    reveal(change);
  };

  const scrollToChange = (viewportTop: number, frame: HTMLElement) => {
    if (!focusPending.current || !active) return;
    focusPending.current = false;
    scrollToPoint(frame, viewportTop - 110);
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

  const startSelecting = () => {
    setEditing(false);
    setSelecting(true);
  };

  /**
   * Runs one change against the latest draft, after the ones before it. base is the draft
   * version it applies to: the one the frame drew for a text typed over it, else the newest known.
   */
  const change = (
    run: (base: number) => Promise<{ version: number }>,
    on: { saved?: (base: number, saved: number) => void; failed?: (stale: boolean) => void },
    drawnOn?: number,
  ) => {
    if (!dash || dash === 'missing') return;
    const fallback = dash.draft_version;
    pendingRef.current += 1;
    setPending(pendingRef.current);
    setEditStatus({ kind: 'saving', text: t('edit.saving') });
    queue.current = queue.current.then(async () => {
      // Changes always apply to the latest draft, even when an earlier version is on screen.
      const base = drawnOn ?? latest.current ?? fallback;
      try {
        const saved = await run(base);
        latest.current = Math.max(latest.current ?? 0, saved.version);
        if (saved.version === base) {
          stackAt.current = base;
          setEditStatus({ kind: 'saved', text: t('edit.unchanged') });
        } else {
          stackAt.current = saved.version;
          on.saved?.(base, saved.version);
          setEditStatus({ kind: 'saved', text: t('edit.saved', { n: saved.version }) });
        }
      } catch (err) {
        const stale = isApiError(err, 400, 'dashboard.stale') || isApiError(err, 409, 'dashboard.stale');
        if (stale) {
          // Someone else saved the draft: the stack would undo their change, so it goes.
          stackAt.current = null;
          setStack({ undo: [], redo: [] });
        }
        on.failed?.(stale);
        setEditStatus({ kind: 'error', text: errorText(err, t('app.error')) });
      } finally {
        pendingRef.current -= 1;
        setPending(pendingRef.current);
        setSelection(null);
        reloadDraft();
      }
    });
  };

  const applyEdit = (edit: TouchEdit, drawnOn?: number) =>
    change((base) => api.edit(name, edit, base, t('edit.copyLabel')), {
      saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: [] }),
    }, edit.op === 'text' ? drawnOn : undefined);

  const undo = () => {
    const last = stack.current.undo.at(-1);
    if (!last) return;
    // Off the stack now, so a second undo goes one further back instead of repeating this one.
    setStack({ undo: stack.current.undo.slice(0, -1), redo: stack.current.redo });
    change((base) => api.revert(name, last.from, base), {
      saved: (_base, saved) => setStack({ undo: stack.current.undo, redo: [...stack.current.redo, { from: saved, to: last.to }] }),
      failed: (stale) => {
        if (!stale) setStack({ undo: [...stack.current.undo, last], redo: stack.current.redo });
      },
    });
  };

  const redo = () => {
    const next = stack.current.redo.at(-1);
    if (!next) return;
    setStack({ undo: stack.current.undo, redo: stack.current.redo.slice(0, -1) });
    change((base) => api.revert(name, next.to, base), {
      saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: stack.current.redo }),
      failed: (stale) => {
        if (!stale) setStack({ undo: stack.current.undo, redo: [...stack.current.redo, next] });
      },
    });
  };

  const edits = stack.current;
  keys.current = { undo, redo, active: active && (editing || edits.undo.length > 0 || edits.redo.length > 0) };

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
  useTabTitle(dash && dash !== 'missing' ? dash.title : null);

  const outline = useMemo(() => (dash && dash !== 'missing' ? outlineOf(dash.doc.html) : []), [dash]);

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
            <button type="button" className="btn btn-small" onClick={() => setDashReload((n) => n + 1)} disabled={docLoading}>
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
  const canPublish = !archived && dash.version.kind === 'draft' && (dash.can_publish_team || dash.can_publish_private);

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
      setDashReload((n) => n + 1);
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
    change((base) => api.revert(name, n, base), {
      saved: (base, saved) => setStack({ undo: [...stack.current.undo, { from: base, to: saved }], redo: [] }),
    });

  const download = (source: string) => {
    if (!own(dash.doc.data, source)) return;
    void downloadFile(`/api/dashboards/${encodeURIComponent(name)}/csv/${encodeURIComponent(source)}?${dataParams().toString()}`, exportName(source, 'csv')).catch(
      (err: unknown) => setError(errorText(err, t('app.error'))),
    );
  };

  const onFrameRequest = (r: FrameRequest) => {
    if (r.type === 'download') download(r.source);
    else if (own(dash.doc.drill, r.name)) setDrill(r);
  };

  const loadedSources = Object.keys(data?.data ?? {}).filter((s) => !('error' in (data?.data[s] ?? {})));

  // The person's pick, or the dashboard's own visibility once published, else the widest it may have.
  const allowed = (v: 'private' | 'team') => (v === 'team' ? dash.can_publish_team : dash.can_publish_private);
  const wanted = visibility ?? (dash.published ? dash.visibility : dash.can_publish_team ? 'team' : 'private');
  const publishAs: 'private' | 'team' = allowed(wanted) ? wanted : wanted === 'team' ? 'private' : 'team';

  const publish = async (close: () => void) => {
    setPublishBusy(true);
    setPublishError('');
    try {
      // The draft the person reviewed: if it moved since, nothing is published and they see the new one first.
      await api.publish(name, publishAs, dash.draft_version);
      close();
      setVisibility(null);
      setNotice(t('dash.publish.done'));
      shell.refreshLibrary();
      go('published');
      // A dashboard never published before opens at the address of its published version already:
      // going there changes nothing, so the page is read again to show what was published.
      setDashReload((n) => n + 1);
    } catch (err) {
      setPublishError(errorText(err, t('app.error')));
      if (isApiError(err, 400, 'dashboard.stale') || isApiError(err, 409, 'dashboard.stale')) reloadDraft();
    } finally {
      setPublishBusy(false);
    }
  };

  const copyLink = () => {
    void copyText(location.href).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const assumptions = dash.version.kind === 'draft' && dash.can_edit ? (dash.doc.assumptions ?? []) : [];
  const studio = editing && dash.version.kind === 'draft';
  // The outline lists the blocks of the tab on screen.
  const pageBlocks = outline.filter((b) => !tabs.length || !b.tab || b.tab === activeTab);
  const pickedBlock = picked ? (pageBlocks.find((b) => b.name === picked) ?? null) : null;
  const panels: { id: Panel; label: string; count?: number }[] = [
    ...(studio
      ? [
          { id: 'block' as const, label: t('studio.props') },
          { id: 'look' as const, label: t('look.button') },
        ]
      : []),
    ...(aiUsage?.enabled && !archived ? [{ id: 'assistant' as const, label: t('chat.title') }] : []),
    ...(studio ? [] : [{ id: 'selection' as const, label: t('sel.title') }]),
    ...(dash.can_edit && !archived && !studio ? [{ id: 'share' as const, label: t('share.button') }] : []),
    ...(dash.can_edit ? [{ id: 'versions' as const, label: t('hist.title') }] : []),
    ...(assumptions.length ? [{ id: 'assumptions' as const, label: t('insp.assumptions'), count: assumptions.length }] : []),
  ];
  const shown = panel && panels.some((p) => p.id === panel) ? panel : null;
  const toggle = (p: Panel) => setPanel((now) => (now === p ? null : p));

  // One line says what state the page is in, the most important first.
  let strip: ReactNode = null;
  if (archived) {
    strip = (
      <div className="strip neutral" role="status">
        <Icon icon={Archive} />
        <span className="strip-text">{t('dash.archived.notice', { who: dash.archived_by ?? '–', when: dash.archived_at ? relativeTime(dash.archived_at) : '' })}</span>
        <span className="strip-actions">
          <button type="button" className="btn btn-primary" onClick={restoreArchived} disabled={moreBusy}>
            {t('dash.restore')}
          </button>
          {dash.can_delete && (
            <button type="button" className="btn btn-danger" onClick={() => void deleteForGood()} disabled={moreBusy}>
              {t('dash.delete')}
            </button>
          )}
        </span>
      </div>
    );
  } else if (dash.version.kind === 'history') {
    strip = (
      <div className="strip neutral" role="status">
        <Icon icon={History} />
        <span className="strip-text">{t('hist.notice', { n: dash.version.number, when: relativeTime(dash.version.saved_at), draft: dash.draft_version })}</span>
        <span className="strip-actions">
          <button type="button" className="btn btn-primary" onClick={() => restore(dash.version.number)}>
            {t('hist.restore')}
          </button>
          <button type="button" className="btn" onClick={() => go('draft')}>
            {t('hist.toDraft')}
          </button>
        </span>
      </div>
    );
  } else if (editing) {
    strip = (
      <div className="strip accent" role="status">
        <Icon icon={Pencil} />
        <span className="strip-text">{t('edit.notice')}</span>
        {editStatus && (
          <strong className={`edit-status ${editStatus.kind}`}>
            {editStatus.kind === 'error' && <Icon icon={TriangleAlert} />}
            {editStatus.text}
          </strong>
        )}
      </div>
    );
  } else if (selecting) {
    strip = (
      <div className="strip accent" role="status">
        <Icon icon={MousePointerClick} />
        <span className="strip-text">{t('sel.modeNotice')}</span>
        <span className="strip-actions">
          <button type="button" className="btn" onClick={() => setSelecting(false)}>
            {t('sel.cancel')}
          </button>
        </span>
      </div>
    );
  } else if (notice) {
    strip = (
      <div className="strip good" role="status">
        <Icon icon={CircleCheck} />
        <span className="strip-text">{notice}</span>
        <button type="button" className="btn btn-icon btn-ghost" onClick={() => setNotice('')} aria-label={t('common.dismiss')}>
          <Icon icon={X} />
        </button>
      </div>
    );
  } else if (dash.version.kind === 'draft') {
    strip = (
      <div className="strip neutral" role="status">
        <Icon icon={FilePen} />
        <span className="strip-text">{t('dash.draftNotice')}</span>
        {assumptions.length > 0 && (
          <span className="strip-actions">
            <button type="button" className="btn" onClick={() => setPanel('assumptions')}>
              {t('dash.assumptions', { n: assumptions.length })}
            </button>
          </span>
        )}
      </div>
    );
  }

  const status = archived ? (
    <span className="tag">{t('home.card.archived')}</span>
  ) : dash.version.kind === 'history' ? (
      <span className="tag">{t('hist.version', { n: dash.version.number })}</span>
    ) : dash.version.kind === 'draft' ? (
      <span className="tag dot">{dash.published ? t('dash.unpublished') : t('dash.version.draft')}</span>
    ) : (
      <span className="tag good dot">{t('dash.version.published')}</span>
    );

  const filters = (dash.doc.filters ?? []).filter((f) => !f.tabs || !activeTab || f.tabs.includes(activeTab));

  return (
    <div className={`dash${shown ? ' has-inspector' : ''}${studio ? ' is-editing' : ' is-reading'}`}>
      {studio && (
        <aside className="studio-outline" aria-label={t('studio.outline')}>
          <div className="studio-section">
            <p className="nav-label">{t('studio.outline')}</p>
            <ol className="outline-list">
              {pageBlocks.map((b, i) => (
                <li key={`${b.name}-${i}`}>
                  <button type="button" className="outline-item" aria-current={picked === b.name ? 'true' : undefined} onClick={() => pick(b.name, true)}>
                    <span className="outline-kind">{b.kind}</span>
                    <span className="outline-label ellipsis">{b.label}</span>
                    <span className="outline-width" title={t('studio.width')}>
                      {t(`studio.width.${b.width}` as MessageKey)}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
          {aiUsage?.enabled && (
            <div className="studio-section">
              <p className="nav-label">{t('studio.elements')}</p>
              <div className="palette-grid">
                {ELEMENTS.map((el) => (
                  <button key={el.id} type="button" className="palette-tile" onClick={() => prepare(t(el.prompt))}>
                    <Icon icon={el.icon} />
                    <span>{t(el.label)}</span>
                  </button>
                ))}
              </div>
              <p className="muted small">{t('studio.elementsHint')}</p>
            </div>
          )}
        </aside>
      )}
      <div className="dash-main">
        <header className="dash-top">
          <nav className="crumbs" aria-label={t('dash.crumbs')}>
            <Link href="/">{t('dash.back')}</Link>
            {dash.area && (
              <>
                <Icon icon={ChevronRight} />
                <Link href={`/?area=${encodeURIComponent(dash.area.id)}`}>{dash.area.name}</Link>
              </>
            )}
            <Icon icon={ChevronRight} />
            <span aria-current="page" className="ellipsis">
              {dash.doc.title}
            </span>
          </nav>
          <div className="dash-actions">
            {(editing || edits.undo.length > 0 || edits.redo.length > 0) && (
              <div className="seg" role="group" aria-label={t('edit.history')}>
                <button type="button" onClick={undo} disabled={!edits.undo.length} title={t('edit.undoHint')} aria-label={t('edit.undo')}>
                  <Icon icon={Undo2} />
                </button>
                <button type="button" onClick={redo} disabled={!edits.redo.length} title={t('edit.redoHint')} aria-label={t('edit.redo')}>
                  <Icon icon={Redo2} />
                </button>
              </div>
            )}
            {dash.can_edit && !archived && (
              <button type="button" className="btn" aria-pressed={editing} title={t('edit.modeHint')} onClick={toggleEditing}>
                <Icon icon={editing ? Check : Pencil} />
                <span className="btn-label">{editing ? t('edit.done') : t('edit.mode')}</span>
              </button>
            )}
            {aiUsage?.enabled && !archived && (
              <button type="button" className="btn btn-ai" aria-pressed={shown === 'assistant'} onClick={() => toggle('assistant')}>
                <Icon icon={Sparkles} />
                <span className="btn-label">{t('chat.open')}</span>
              </button>
            )}
            {dash.can_edit && !archived && !studio && (
              <button type="button" className="btn" aria-pressed={shown === 'share'} onClick={() => toggle('share')}>
                <Icon icon={Share2} />
                <span className="btn-label">{t('share.button')}</span>
              </button>
            )}
            <Popover className="btn btn-icon" title={t('dash.more')} label={<Icon icon={Ellipsis} />}>
              {(close) => (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      startSelecting();
                    }}
                  >
                    <Icon icon={MousePointerClick} />
                    <span>{t('sel.start')}</span>
                  </button>
                  {dash.can_edit && (
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        close();
                        setPanel('versions');
                      }}
                    >
                      <Icon icon={History} />
                      <span>{t('hist.title')}</span>
                    </button>
                  )}
                  {showSwitch && (
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        close();
                        go(dash.version.kind === 'published' ? 'draft' : 'published');
                      }}
                    >
                      <Icon icon={Eye} />
                      <span>{dash.version.kind === 'published' ? t('dash.viewDraft') : t('dash.viewPublished')}</span>
                    </button>
                  )}
                  <hr className="menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      copyLink();
                      close();
                    }}
                  >
                    <Icon icon={LinkIcon} />
                    <span>{t('dash.copyLink')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      // The same view, with its filters, in a tab of its own: to compare, or to keep one while changing the other.
                      navigate(location.pathname + location.search, { tab: 'focus' });
                    }}
                  >
                    <Icon icon={AppWindow} />
                    <span>{t('tabs.openAnother')}</span>
                  </button>
                  {!archived && (
                    <>
                      <hr className="menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        disabled={moreBusy}
                        title={t('dash.duplicate.hint')}
                        onClick={() => {
                          close();
                          duplicate();
                        }}
                      >
                        <Icon icon={CopyPlus} />
                        <span>{t('dash.duplicate')}</span>
                      </button>
                      {dash.can_edit && areas !== null && (
                        <>
                          <p className="menu-label">
                            <Icon icon={FolderInput} />
                            {t('dash.moveTo')}
                          </p>
                          {[{ id: '', name: t('dash.move.none') }, ...areas].map((a) => (
                            <button
                              key={a.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={(dash.area?.id ?? '') === a.id}
                              className="menu-item sub"
                              disabled={moreBusy}
                              onClick={() => {
                                close();
                                if ((dash.area?.id ?? '') !== a.id) move(a.id || null);
                              }}
                            >
                              <span className="ellipsis">{a.name}</span>
                              {(dash.area?.id ?? '') === a.id && <Icon icon={Check} />}
                            </button>
                          ))}
                        </>
                      )}
                      {(dash.can_edit || dash.can_manage) && (
                        <>
                          <hr className="menu-sep" />
                          <button
                            type="button"
                            role="menuitem"
                            className="menu-item"
                            disabled={moreBusy}
                            onClick={() => {
                              close();
                              void archive();
                            }}
                          >
                            <Icon icon={Archive} />
                            <span>{t('dash.archive')}</span>
                          </button>
                        </>
                      )}
                    </>
                  )}
                </>
              )}
            </Popover>
            {canPublish && (
              <Popover
                className="btn btn-primary"
                role="dialog"
                panelClass="form"
                label={
                  <>
                    <Icon icon={Send} />
                    <span className="btn-label">{t('dash.publish')}</span>
                  </>
                }
              >
                {(close) => (
                  <>
                    <strong>{t('dash.publish.title')}</strong>
                    {dash.can_publish_private && (
                      <label className="radio">
                        <input type="radio" name="vis" checked={publishAs === 'private'} onChange={() => setVisibility('private')} />
                        {t('dash.publish.private')}
                      </label>
                    )}
                    {dash.can_publish_team && (
                      <label className="radio">
                        <input type="radio" name="vis" checked={publishAs === 'team'} onChange={() => setVisibility('team')} />
                        {t('dash.publish.team', { team: team.name })}
                      </label>
                    )}
                    {assumptions.length > 0 && <p className="small muted">{t('dash.publish.assumptions', { n: assumptions.length })}</p>}
                    <ErrorText small>{publishError}</ErrorText>
                    <div className="row end">
                      <button type="button" className="btn" onClick={close}>
                        {t('dash.publish.cancel')}
                      </button>
                      <button type="button" className="btn btn-primary" onClick={() => void publish(close)} disabled={publishBusy}>
                        {publishBusy ? t('dash.publish.busy') : t('dash.publish.confirm')}
                      </button>
                    </div>
                  </>
                )}
              </Popover>
            )}
          </div>
        </header>

        <div className="dash-body">
          <div className="dash-head">
            <div className="dash-titles">
              <h1>{dash.doc.title}</h1>
              {status}
              {copied && (
                <span className="tag accent" role="status">
                  {t('dash.linkCopied')}
                </span>
              )}
            </div>
            <p className="dash-meta">
              {t(`dash.visibility.${dash.visibility}` as MessageKey)} ·{' '}
              {t('dash.savedBy', { number: dash.version.number, author: dash.version.author ?? '–', when: relativeTime(dash.version.saved_at) })}
            </p>
            {dash.doc.description && <p className="dash-desc">{dash.doc.description}</p>}
          </div>

          {strip}
          <ErrorText>{moreError}</ErrorText>
          {!editing && editStatus?.kind === 'error' && <ErrorText>{editStatus.text}</ErrorText>}
          {docError && (
            <ErrorText
              action={
                <button type="button" className="btn btn-small" onClick={() => setDashReload((n) => n + 1)} disabled={docLoading}>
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
                <button key={x.id} type="button" role="tab" aria-selected={x.id === activeTab} onClick={() => setTab(x.id)}>
                  {x.label}
                </button>
              ))}
            </div>
          )}

          <div className="dash-filters">
            <div className="dash-filter-list">
              {filters.map((f) => {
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
            </div>
            <div className="dash-data">
              <span className="muted small" role="status">
                {loading
                  ? `${
                      data && tabs.length > 1 && data.tab !== activeTab
                        ? t('dash.loadingTab', { tab: tabs.find((x) => x.id === activeTab)?.label ?? '' })
                        : t('dash.loading')
                    }${waited >= 2 ? ` · ${t('dash.waited', { n: waited })}` : ''}`
                  : data
                    ? t('dash.updated', { time: new Date(data.loaded_at).toLocaleTimeString(dash.locale, { hour: '2-digit', minute: '2-digit' }) })
                    : ''}
              </span>
              <button
                type="button"
                className="btn btn-icon btn-ghost"
                title={t('dash.refresh')}
                aria-label={t('dash.refresh')}
                onClick={() => {
                  fresh.current = true;
                  setReload((n) => n + 1);
                }}
                disabled={loading}
              >
                <Icon icon={RefreshCw} {...(loading ? { className: 'spin' } : {})} />
              </button>
              <ExportMenu
                sources={loadedSources.map((s) => ({ id: s, label: own(dash.doc.data, s)?.label ?? s }))}
                onCsv={download}
                onImage={() => {
                  setSnapshotting(true);
                  tellFrame({ type: 'snapshot' });
                }}
                imageBusy={snapshotting}
                disabled={!data}
              />
            </div>
          </div>

          <ErrorText>{error}</ErrorText>
          {frameError && <ErrorText>{t('dash.frameError', { message: frameError })}</ErrorText>}
          <div className={frameWrapClass(loading || docLoading, Boolean(data))} aria-busy={loading || docLoading}>
            {/* New data over the old: a line moves along the top (the bar above says it in words). */}
            {(loading || docLoading) && data && (
              <div className="frame-progress" aria-hidden="true">
                <span />
              </div>
            )}
            <DashboardFrame
              key={dash.frame_plugins.join(',')}
              plugins={dash.frame_plugins}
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
                  if (editing && dash.version.kind === 'draft' && dash.can_edit) applyEdit(e, rev);
                },
                key: (k) => {
                  if (dash.can_edit && keys.current.active) (k === 'undo' ? undo : redo)();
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
          </div>
          {drill && (
            <DrillPanel
              base={`/api/dashboards/${encodeURIComponent(name)}`}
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

      {shown && <div className="inspector-scrim" onClick={() => setPanel(null)} aria-hidden="true" />}
      {(shown || (chatAlive && aiUsage?.enabled)) && (
        <aside className="inspector" aria-label={t('insp.label')} hidden={!shown}>
          <div className="inspector-head">
            <div className="tabs inspector-tabs" role="tablist" aria-label={t('insp.label')}>
              {panels.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  id={`insp-tab-${p.id}`}
                  aria-selected={shown === p.id}
                  aria-controls={`insp-${p.id}`}
                  onClick={() => setPanel(p.id)}
                >
                  {p.label}
                  {p.count ? <span className="count">{p.count}</span> : null}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-icon btn-ghost" onClick={() => setPanel(null)} aria-label={t('insp.close')} title={t('insp.close')}>
              <Icon icon={studio ? PanelRightClose : PanelLeftClose} />
            </button>
          </div>
          {chatAlive && aiUsage?.enabled && (
            <div className="inspector-body chat-body" role="tabpanel" id="insp-assistant" aria-labelledby="insp-tab-assistant" hidden={shown !== 'assistant'}>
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
            </div>
          )}
          {shown === 'selection' && (
            <div className="inspector-body" role="tabpanel" id="insp-selection" aria-labelledby="insp-tab-selection">
              {selection ? (
                <SelectionCard
                  embedded
                  selection={selection}
                  dashboard={dash}
                  data={data}
                  canAsk={Boolean(aiUsage?.enabled)}
                  onAsk={() => setPanel('assistant')}
                  onClear={clearSelection}
                  onPath={(depth) => tellFrame({ type: 'select-path', depth })}
                  onSelectAnother={startSelecting}
                />
              ) : (
                <div className="inspector-empty">
                  <Icon icon={MousePointerClick} />
                  <p>{t('sel.empty')}</p>
                  <button type="button" className="btn" onClick={startSelecting} disabled={selecting}>
                    {t('sel.start')}
                  </button>
                </div>
              )}
            </div>
          )}
          {shown === 'share' && (
            <div className="inspector-body" role="tabpanel" id="insp-share" aria-labelledby="insp-tab-share">
              <SharePanel name={name} published={dash.published} created={sharedLink} onCreated={setSharedLink} onDismiss={() => setSharedLink(null)} />
            </div>
          )}
          {shown === 'versions' && (
            <div className="inspector-body" role="tabpanel" id="insp-versions" aria-labelledby="insp-tab-versions">
              <HistoryPanel name={name} shown={dash.version.number} reloadKey={dash.draft_version} busy={editBusy} onView={viewVersion} onRestore={restore} />
            </div>
          )}
          {shown === 'block' && (
            <div className="inspector-body" role="tabpanel" id="insp-block" aria-labelledby="insp-tab-block">
              {pickedBlock ? (
                <BlockProperties
                  block={pickedBlock}
                  index={pageBlocks.indexOf(pickedBlock)}
                  blocks={pageBlocks}
                  busy={editBusy}
                  canAsk={Boolean(aiUsage?.enabled)}
                  onEdit={applyEdit}
                  onAsk={() => prepare(t('studio.askPrefix', { block: pickedBlock.label }))}
                />
              ) : (
                <div className="inspector-empty">
                  <Icon icon={MousePointerClick} />
                  <p>{t('studio.none')}</p>
                  <p className="small">{t('studio.textHint')}</p>
                </div>
              )}
            </div>
          )}
          {shown === 'look' && (
            <div className="inspector-body" role="tabpanel" id="insp-look" aria-labelledby="insp-tab-look">
              <p className="muted small">{t('look.title')}</p>
              <LookPicker look={dash.doc.look ?? {}} onChange={(look) => applyEdit({ op: 'look', look })} theme={theme} preview={false} disabled={editBusy} />
            </div>
          )}
          {shown === 'assumptions' && (
            <div className="inspector-body" role="tabpanel" id="insp-assumptions" aria-labelledby="insp-tab-assumptions">
              <p className="muted small">{t('assume.intro')}</p>
              <ul className="assume-list">
                {assumptions.map((a, i) => (
                  <li key={i}>
                    <span>{a}</span>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={editBusy}
                      onClick={() => applyEdit({ op: 'assumptions', keep: assumptions.filter((x) => x !== a) })}
                    >
                      <Icon icon={Check} />
                      {t('assume.checked')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

/** The picked block in the studio: its width, its place, a copy, removing it, or asking for more. */
function BlockProperties(props: {
  block: OutlineBlock;
  index: number;
  blocks: OutlineBlock[];
  busy: boolean;
  canAsk: boolean;
  onEdit: (edit: TouchEdit) => void;
  onAsk: () => void;
}) {
  const { block, index, blocks, busy } = props;
  const before = blocks[index - 1];
  const after = blocks[index + 1];
  return (
    <div className="block-props stack">
      <div className="stack-tight">
        <span className="muted small">{block.kind}</span>
        <strong className="block-props-title">{block.label}</strong>
        <code className="muted small">{block.name}</code>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.width')}</span>
        <div className="seg prop-widths" role="radiogroup" aria-label={t('studio.width')}>
          {WIDTHS.map((w) => (
            <button
              key={w}
              type="button"
              role="radio"
              aria-checked={block.width === w}
              disabled={busy}
              onClick={() => block.width !== w && props.onEdit({ op: 'width', block: block.name, width: w })}
            >
              {t(`studio.width.${w}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.position')}</span>
        <div className="row">
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || !before}
            onClick={() => before && props.onEdit({ op: 'move', block: block.name, target: before.name, place: 'before' })}
          >
            <Icon icon={ArrowUp} />
            {t('studio.up')}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || !after}
            onClick={() => after && props.onEdit({ op: 'move', block: block.name, target: after.name, place: 'after' })}
          >
            <Icon icon={ArrowDown} />
            {t('studio.down')}
          </button>
        </div>
      </div>
      <div className="prop">
        <span className="prop-label">{t('studio.block')}</span>
        <div className="row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => props.onEdit({ op: 'duplicate', block: block.name })}>
            <Icon icon={Copy} />
            {t('studio.duplicate')}
          </button>
          <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => props.onEdit({ op: 'remove', block: block.name })}>
            <Icon icon={Trash2} />
            {t('studio.remove')}
          </button>
        </div>
      </div>
      {props.canAsk && (
        <button type="button" className="btn btn-ai" onClick={props.onAsk}>
          <Icon icon={Sparkles} />
          {t('studio.ask')}
        </button>
      )}
      <p className="muted small">{t('studio.textHint')}</p>
    </div>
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
  const box = useRef<HTMLDivElement>(null);
  const active = useTabActive();
  const params = new URLSearchParams(props.params);
  for (const [k, v] of Object.entries(request.inputs)) params.set(`in.${k}`, v);
  const qs = params.toString();

  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setError('');
    getJson<DrillRows>(`${base}/drill/${encodeURIComponent(request.name)}?${qs}`, shareKey, controller.signal).then(
      (r) => !controller.signal.aborted && setRows(r),
      (err: unknown) => !controller.signal.aborted && setError(errorText(err, t('app.error'))),
    );
    return () => controller.abort();
  }, [base, request.name, qs, shareKey]);

  useDialogFocus(box, active);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, active]);

  const number = new Intl.NumberFormat(props.locale, { maximumFractionDigits: 2 });
  const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'number' ? number.format(v) : String(v));
  // Columns empty in every row (e.g. order fields in a list of leads) are left out.
  const shown = rows ? rows.columns.map((_c, j) => j).filter((j) => rows.rows.some((r) => cell(r[j]) !== '')) : [];
  // The key of a shared page with a password goes in a header, never in the file's address.
  const csv = `${base}/drill/${encodeURIComponent(request.name)}/csv?${qs}`;

  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="drill-title" ref={box}>
        <div className="modal-head">
          <div className="stack-tight">
            <h2 id="drill-title">{request.title || props.label}</h2>
            <span className="muted small">
              {request.title ? `${props.label} · ` : ''}
              {rows
                ? rows.truncated
                  ? t('drill.truncated', { n: new Intl.NumberFormat(props.locale).format(rows.rows.length) })
                  : plural(rows.rows.length, 'drill.rows.one', 'drill.rows.other', { n: new Intl.NumberFormat(props.locale).format(rows.rows.length) })
                : t('app.loading')}
            </span>
          </div>
          <div className="row">
            {rows && rows.rows.length > 0 && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => void downloadFile(csv, exportName(request.name, 'csv'), shareKey).catch((err: unknown) => setError(errorText(err, t('app.error'))))}
              >
                {t('drill.csv')}
              </button>
            )}
            <button data-autofocus type="button" className="btn btn-small btn-ghost" onClick={onClose}>
              {t('drill.close')}
            </button>
          </div>
        </div>
        <ErrorText>{error}</ErrorText>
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
