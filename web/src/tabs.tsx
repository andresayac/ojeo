import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ChevronDown,
  FileUp,
  House,
  LayoutDashboard,
  LoaderCircle,
  Plug,
  Plus,
  RotateCcw,
  ScanSearch,
  Settings,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import { t } from './i18n';
import { ScopeContext, setAddress, setNavigationHost, type Location, type Navigate, type NavigateOptions } from './router';
import { recentDashboards } from './shell';
import { Icon, PageErrorBoundary, Popover } from './ui';

/**
 * Tabs of the workspace: several dashboards, creations and analyses open at
 * once. Each tab keeps its own address and its page stays alive while it is
 * behind (up to a few), so a draft the assistant is building goes on while
 * the person looks at something else, and the tab says when it is done.
 *
 * A tab is one document: going somewhere from the sidebar brings forward the
 * tab that already shows it; otherwise the tab in front goes there, unless
 * the assistant is working in it, and then a new tab opens.
 */

const MAX_TABS = 10;
/** Tabs kept alive behind the one in front, besides those at work. */
const KEEP_ALIVE = 4;
const CLOSED_MAX = 10;

interface Tab {
  id: string;
  /** Where the tab is: the address bar shows it while the tab is in front. */
  url: string;
  /** The address its page was drawn for. A silent change (filters, a new conversation) moves only url. */
  view: string;
  title: string;
  busy: boolean;
  /** Its work ended, or it moved, while it was behind. */
  attention: boolean;
  /** When it was last in front; 0 for a tab opened behind and not seen yet. */
  used: number;
}

interface State {
  tabs: Tab[];
  active: string;
  closed: { url: string; title: string }[];
}

const here = () => location.pathname + location.search;
const newId = () => Math.random().toString(36).slice(2, 10);
const pathOf = (url: string) => url.split('?')[0] ?? url;
const searchOf = (url: string) => {
  const i = url.indexOf('?');
  return i < 0 ? '' : url.slice(i + 1);
};

/** What a tab shows, to find it again: the conversation for the assistant's pages, the page otherwise. */
function identity(url: string): string {
  const path = pathOf(url);
  if (path === '/new' || path === '/analysis' || path === '/assistant') return `${path}#${new URLSearchParams(searchOf(url)).get('chat') ?? ''}`;
  return path;
}

/** A tab's name before its page gives one: a dashboard's title if it was seen lately, else what the page is. */
function defaultTitle(url: string, team: string): string {
  const path = pathOf(url);
  if (path.startsWith('/d/')) {
    const name = decodeURIComponent(path.slice(3));
    return recentDashboards(team).find((r) => r.name === name)?.title ?? name;
  }
  if (path === '/new') return t('wizard.title');
  if (path === '/assistant') return t('chat.title');
  if (path === '/analysis') return t('ana.title');
  if (path === '/files') return t('nav.files');
  if (path === '/connect') return t('nav.connect');
  if (path.startsWith('/admin')) return t('nav.settings');
  return t('home.title');
}

function iconOf(url: string): LucideIcon {
  const path = pathOf(url);
  if (path.startsWith('/d/')) return LayoutDashboard;
  if (path === '/new') return Plus;
  if (path === '/assistant') return Sparkles;
  if (path === '/analysis') return ScanSearch;
  if (path === '/files') return FileUp;
  if (path === '/connect') return Plug;
  if (path.startsWith('/admin')) return Settings;
  return House;
}

const fresh = (url: string, used: number, team: string): Tab => ({ id: newId(), url, view: url, title: defaultTitle(url, team), busy: false, attention: false, used });

/** The tabs saved for the team, with the address the page opened at in front. */
function restore(key: string, team: string): State {
  const url = here();
  const now = Date.now();
  let saved: { tabs?: { id?: unknown; url?: unknown; title?: unknown }[]; active?: unknown; closed?: { url?: unknown; title?: unknown }[] } = {};
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? '{}') as typeof saved;
  } catch {
    saved = {};
  }
  const tabs: Tab[] = (Array.isArray(saved.tabs) ? saved.tabs : [])
    .filter((x) => typeof x.id === 'string' && typeof x.url === 'string' && x.url.startsWith('/'))
    .slice(0, MAX_TABS)
    .map((x) => ({ ...fresh(x.url as string, 0, team), id: x.id as string, title: typeof x.title === 'string' && x.title ? x.title : defaultTitle(x.url as string, team) }));
  const closed = (Array.isArray(saved.closed) ? saved.closed : [])
    .filter((x) => typeof x.url === 'string' && typeof x.title === 'string')
    .slice(0, CLOSED_MAX) as State['closed'];
  let front = tabs.find((x) => x.url === url) ?? tabs.find((x) => x.id === saved.active && identity(x.url) === identity(url));
  if (front) {
    front.url = url;
    front.view = url;
  } else {
    front = fresh(url, now, team);
    tabs.push(front);
    if (tabs.length > MAX_TABS) tabs.shift();
  }
  front.used = now;
  return { tabs, active: front.id, closed };
}

/** What a page can tell its tab, and ask of it. */
export interface TabApi {
  id: string;
  /** In front: the page on screen. */
  active: boolean;
  setTitle(title: string): void;
  setBusy(busy: boolean): void;
  open(url: string, focus: boolean): void;
  /** Brings forward the tab that shows url, or opens one in front: this tab stays as it is. */
  show(url: string): void;
}
const TabContext = createContext<TabApi | null>(null);

/** The tab the page is in, if any. */
export const useTab = () => useContext(TabContext);

/** Whether the page is the one on screen (always, outside tabs). */
export const useTabActive = () => useContext(TabContext)?.active ?? true;

/** Names the page's tab (and the window, while it is in front). */
export function useTabTitle(title: string | null | undefined) {
  const tab = useTab();
  const setTitle = tab?.setTitle;
  useEffect(() => {
    if (title && setTitle) setTitle(title);
    else if (title && !tab) document.title = `${title} · ${t('app.name')}`;
  }, [title, setTitle, tab]);
}

/** Marks the page's tab as at work (the assistant answering or building); when it ends behind, the tab asks to be seen. */
export function useTabBusy(busy: boolean) {
  const setBusy = useTab()?.setBusy;
  useEffect(() => {
    if (!setBusy) return;
    setBusy(busy);
  }, [busy, setBusy]);
  useEffect(() => () => setBusy?.(false), [setBusy]);
}

interface Actions {
  activate(id: string): void;
  move(id: string, url: string, options: NavigateOptions): void;
  open(url: string, focus: boolean): void;
  show(url: string): void;
  close(id: string): void;
  closeOthers(): void;
  reopen(index: number): void;
  setTitle(id: string, title: string): void;
  setBusy(id: string, busy: boolean): void;
  host: Navigate;
}

export function TabHost({ team, render }: { team: string; render: (loc: Location) => ReactNode }) {
  const key = `tabs:${team}`;
  const [state, setState] = useState<State>(() => restore(key, team));
  const ref = useRef(state);
  ref.current = state;
  const scrolls = useRef(new Map<string, number>());

  const actions = useMemo<Actions>(() => {
    const commit = (next: State, address?: { url: string; mode: 'push' | 'replace' | 'silent' }) => {
      ref.current = next;
      setState(next);
      if (address) setAddress(address.url, address.mode);
    };
    const leave = () => scrolls.current.set(ref.current.active, window.scrollY);
    const front = (s: State, id: string) => s.tabs.map((x) => (x.id === id ? { ...x, used: Date.now(), attention: false } : x));

    const a: Actions = {
      activate(id) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab || s.active === id) return;
        leave();
        commit({ ...s, tabs: front(s, id), active: id }, { url: tab.url, mode: 'push' });
      },
      move(id, url, options) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab) return;
        const isFront = s.active === id;
        const silent = Boolean(options.silent);
        // Another dashboard or conversation starts from its default name, until its page gives the real one.
        const samePage = identity(url) === identity(tab.view);
        const next: Tab = {
          ...tab,
          url,
          view: silent ? tab.view : url,
          title: silent || samePage ? tab.title : defaultTitle(url, team),
          attention: !isFront && !silent ? true : tab.attention,
        };
        commit({ ...s, tabs: s.tabs.map((x) => (x.id === id ? next : x)) }, isFront ? { url, mode: silent ? 'silent' : options.replace ? 'replace' : 'push' } : undefined);
      },
      open(url, focus) {
        const s = ref.current;
        let tabs = s.tabs;
        let closed = s.closed;
        if (tabs.length >= MAX_TABS) {
          // The tab longest unseen makes room, unless it is at work.
          const victim = tabs.filter((x) => x.id !== s.active && !x.busy).sort((x, y) => x.used - y.used)[0];
          if (!victim) return;
          tabs = tabs.filter((x) => x.id !== victim.id);
          closed = [{ url: victim.url, title: victim.title }, ...closed].slice(0, CLOSED_MAX);
        }
        const tab = fresh(url, focus ? Date.now() : 0, team);
        const at = tabs.findIndex((x) => x.id === s.active) + 1;
        tabs = [...tabs.slice(0, at), tab, ...tabs.slice(at)];
        if (focus) {
          leave();
          commit({ tabs, active: tab.id, closed }, { url, mode: 'push' });
        } else commit({ ...s, tabs, closed });
      },
      show(url) {
        const same = ref.current.tabs.find((x) => identity(x.url) === identity(url));
        if (same) a.activate(same.id);
        else a.open(url, true);
      },
      close(id) {
        const s = ref.current;
        const i = s.tabs.findIndex((x) => x.id === id);
        const tab = s.tabs[i];
        if (!tab) return;
        if (tab.busy && !confirm(t('tabs.closeBusy', { title: tab.title }))) return;
        const closed = [{ url: tab.url, title: tab.title }, ...s.closed].slice(0, CLOSED_MAX);
        const tabs = s.tabs.filter((x) => x.id !== id);
        scrolls.current.delete(id);
        if (!tabs.length) {
          const home = fresh('/', Date.now(), team);
          commit({ tabs: [home], active: home.id, closed }, { url: '/', mode: 'push' });
          return;
        }
        if (s.active !== id) {
          commit({ ...s, tabs, closed });
          return;
        }
        const next = tabs[Math.min(i, tabs.length - 1)] as Tab;
        commit({ tabs: front({ ...s, tabs }, next.id), active: next.id, closed }, { url: next.url, mode: 'push' });
      },
      closeOthers() {
        const s = ref.current;
        const gone = s.tabs.filter((x) => x.id !== s.active && !x.busy);
        if (!gone.length) return;
        commit({
          ...s,
          tabs: s.tabs.filter((x) => x.id === s.active || x.busy),
          closed: [...gone.map((x) => ({ url: x.url, title: x.title })), ...s.closed].slice(0, CLOSED_MAX),
        });
      },
      reopen(index) {
        const s = ref.current;
        const item = s.closed[index];
        if (!item) return;
        commit({ ...s, closed: s.closed.filter((_x, j) => j !== index) });
        a.open(item.url, true);
      },
      setTitle(id, title) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab || tab.title === title) return;
        commit({ ...s, tabs: s.tabs.map((x) => (x.id === id ? { ...x, title } : x)) });
      },
      setBusy(id, busy) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab || tab.busy === busy) return;
        const attention = !busy && s.active !== id ? true : tab.attention;
        commit({ ...s, tabs: s.tabs.map((x) => (x.id === id ? { ...x, busy, attention } : x)) });
      },
      // Going somewhere from outside the pages: the sidebar, the search, the browser's back button.
      host(url, options = {}) {
        const s = ref.current;
        if (options.tab) {
          a.open(url, options.tab === 'focus');
          return;
        }
        const current = s.tabs.find((x) => x.id === s.active);
        if (!current) return;
        if (options.silent || options.replace) {
          a.move(current.id, url, options);
          return;
        }
        const same = s.tabs.find((x) => identity(x.url) === identity(url));
        if (same && same.id === current.id) a.move(current.id, url, options);
        else if (same) {
          a.activate(same.id);
          // A link with its own filters (an area of the library) moves the tab there; a plain one keeps it as it was.
          if (searchOf(url)) a.move(same.id, url, { replace: true });
        } else if (current.busy) a.open(url, true);
        else a.move(current.id, url, options);
      },
    };
    return a;
  }, [team]);

  useEffect(() => {
    setNavigationHost(actions.host);
    return () => setNavigationHost(null);
  }, [actions]);

  // The browser's back and forward buttons: the tab that was at that address comes forward, or the one in front goes there.
  useEffect(() => {
    const onPop = () => {
      const url = here();
      const s = ref.current;
      const match = s.tabs.find((x) => x.url === url);
      if (match) {
        if (match.id !== s.active) {
          scrolls.current.set(s.active, window.scrollY);
          ref.current = { ...s, active: match.id, tabs: s.tabs.map((x) => (x.id === match.id ? { ...x, used: Date.now(), attention: false } : x)) };
          setState(ref.current);
        }
        return;
      }
      ref.current = { ...s, tabs: s.tabs.map((x) => (x.id === s.active ? { ...x, url, view: url, title: identity(url) === identity(x.view) ? x.title : defaultTitle(url, team) } : x)) };
      setState(ref.current);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [team]);

  useEffect(() => {
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ tabs: state.tabs.map((x) => ({ id: x.id, url: x.url, title: x.title })), active: state.active, closed: state.closed }),
      );
    } catch {
      // Storage blocked: the tabs last for this visit.
    }
  }, [key, state]);

  const activeTab = state.tabs.find((x) => x.id === state.active);
  useEffect(() => {
    const title = activeTab?.title;
    document.title = title && pathOf(activeTab.url) !== '/' ? `${title} · ${t('app.name')}` : t('app.name');
  }, [activeTab?.title, activeTab?.url]);

  // Each tab comes back where it was scrolled to.
  useLayoutEffect(() => {
    window.scrollTo(0, scrolls.current.get(state.active) ?? 0);
  }, [state.active]);

  // A page per tab, made once per address, so a page does not draw again when another tab changes.
  const locations = useRef(new Map<string, Location>());
  const locationOf = (tab: Tab) => {
    const k = `${tab.id} ${tab.view}`;
    let loc = locations.current.get(k);
    if (!loc) {
      loc = { path: pathOf(tab.view), query: new URLSearchParams(searchOf(tab.view)) };
      for (const old of locations.current.keys()) if (old.startsWith(`${tab.id} `)) locations.current.delete(old);
      locations.current.set(k, loc);
    }
    return loc;
  };

  const alive = new Set<string>([state.active, ...state.tabs.filter((x) => x.busy).map((x) => x.id)]);
  for (const x of [...state.tabs].filter((y) => y.used > 0 && y.id !== state.active).sort((p, q) => q.used - p.used).slice(0, KEEP_ALIVE)) alive.add(x.id);

  return (
    <div className="tab-host" data-strip={state.tabs.length > 1 ? '' : undefined}>
      {state.tabs.length > 1 && <TabStrip state={state} actions={actions} />}
      {state.tabs
        .filter((x) => alive.has(x.id))
        .map((x) => (
          <TabPage key={x.id} id={x.id} active={x.id === state.active} loc={locationOf(x)} view={x.view} actions={actions} render={render} />
        ))}
    </div>
  );
}

const TabPage = memo(function TabPage(props: { id: string; active: boolean; loc: Location; view: string; actions: Actions; render: (loc: Location) => ReactNode }) {
  const { id, active, loc, actions } = props;
  const go = useMemo<Navigate>(
    () =>
      (url, options = {}) => {
        if (options.tab) actions.open(url, options.tab === 'focus');
        else actions.move(id, url, options);
      },
    [id, actions],
  );
  const scope = useMemo(() => ({ loc, go }), [loc, go]);
  // Stable whether the tab is in front or behind, so a page's effects do not run again when it moves.
  const calls = useMemo(
    () => ({
      setTitle: (title: string) => actions.setTitle(id, title),
      setBusy: (busy: boolean) => actions.setBusy(id, busy),
      open: actions.open,
      show: actions.show,
    }),
    [id, actions],
  );
  const api = useMemo<TabApi>(() => ({ id, active, ...calls }), [id, active, calls]);
  return (
    <ScopeContext.Provider value={scope}>
      <TabContext.Provider value={api}>
        <div className="tab-page" role="tabpanel" id={`tabpanel-${id}`} aria-labelledby={`tab-${id}`} hidden={!active}>
          <PageErrorBoundary resetKey={props.view}>{props.render(loc)}</PageErrorBoundary>
        </div>
      </TabContext.Provider>
    </ScopeContext.Provider>
  );
});

function TabStrip({ state, actions }: { state: State; actions: Actions }) {
  const list = useRef<HTMLDivElement>(null);

  // The tab in front stays in view when the strip scrolls.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.active]);

  const onKey = (e: ReactKeyboardEvent, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (e.key === 'Delete') {
      e.preventDefault();
      actions.close(state.tabs[i]?.id ?? '');
      return;
    }
    if (!step) return;
    e.preventDefault();
    const next = state.tabs[(i + step + state.tabs.length) % state.tabs.length];
    if (!next) return;
    actions.activate(next.id);
    requestAnimationFrame(() => document.getElementById(`tab-${next.id}`)?.focus());
  };

  return (
    <div className="tabstrip">
      <div className="tabstrip-list" role="tablist" aria-label={t('tabs.label')} ref={list}>
        {state.tabs.map((tab, i) => {
          const on = tab.id === state.active;
          const status = tab.busy ? t('tabs.busy') : tab.attention ? t('tabs.attention') : '';
          return (
            <div
              key={tab.id}
              className={`tabstrip-tab${on ? ' on' : ''}`}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                actions.close(tab.id);
              }}
            >
              <button
                type="button"
                role="tab"
                id={`tab-${tab.id}`}
                aria-selected={on}
                aria-controls={`tabpanel-${tab.id}`}
                tabIndex={on ? 0 : -1}
                className="tabstrip-main"
                title={status ? `${tab.title} · ${status}` : tab.title}
                onClick={() => actions.activate(tab.id)}
                onKeyDown={(e) => onKey(e, i)}
              >
                <Icon icon={tab.busy ? LoaderCircle : iconOf(tab.url)} className={tab.busy ? 'spin' : undefined} />
                <span className="tabstrip-title">{tab.title}</span>
                {status && <span className="sr-only">{`, ${status}`}</span>}
                {tab.attention && !tab.busy && <span className="tabstrip-dot" aria-hidden="true" />}
              </button>
              <button type="button" className="tabstrip-close" tabIndex={-1} aria-label={t('tabs.close', { title: tab.title })} title={t('tabs.close', { title: tab.title })} onClick={() => actions.close(tab.id)}>
                <Icon icon={X} />
              </button>
            </div>
          );
        })}
      </div>
      <button type="button" className="btn btn-icon btn-ghost tabstrip-new" title={t('tabs.new')} aria-label={t('tabs.new')} onClick={() => actions.open('/', true)}>
        <Icon icon={Plus} />
      </button>
      <Popover className="btn btn-icon btn-ghost" title={t('tabs.more')} label={<Icon icon={ChevronDown} />} role="menu" panelClass="menu tabs-menu" align="end">
        {(close) => (
          <>
            <p className="menu-label">{t('tabs.open')}</p>
            {state.tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="menuitemradio"
                aria-checked={tab.id === state.active}
                className="menu-item"
                onClick={() => {
                  close();
                  actions.activate(tab.id);
                }}
              >
                <Icon icon={tab.busy ? LoaderCircle : iconOf(tab.url)} className={tab.busy ? 'spin' : undefined} />
                <span className="ellipsis">{tab.title}</span>
                {tab.attention && !tab.busy && <span className="tabstrip-dot" aria-hidden="true" />}
              </button>
            ))}
            {state.closed.length > 0 && (
              <>
                <hr className="menu-sep" />
                <p className="menu-label">{t('tabs.closed')}</p>
                {state.closed.slice(0, 5).map((c, i) => (
                  <button
                    key={`${c.url}-${i}`}
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      actions.reopen(i);
                    }}
                  >
                    <Icon icon={RotateCcw} />
                    <span className="ellipsis">{c.title}</span>
                  </button>
                ))}
              </>
            )}
            <hr className="menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              disabled={state.tabs.length < 2}
              onClick={() => {
                close();
                actions.closeOthers();
              }}
            >
              <Icon icon={X} />
              <span>{t('tabs.closeOthers')}</span>
            </button>
          </>
        )}
      </Popover>
    </div>
  );
}
