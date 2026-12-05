import {
  createContext,
  memo,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightToLine, ChevronDown, Copy, LoaderCircle, Pin, PinOff, Plus, RotateCcw, Search, TriangleAlert, X } from 'lucide-react';
import { plural, t } from './i18n';
import { safeDecode, ScopeContext, setAddress, setNavigationHost, type Location, type Navigate, type NavigateOptions } from './router';
import { hueStyle, moduleOf, recentDashboards, TopBarContext, userKey } from './shell';
import { confirmAction, Icon, PageErrorBoundary, PageLoading, Popover } from './ui';

/**
 * Tabs of the workspace, in the top bar: each part of the app (the library,
 * creating, analysis, files, settings) and each dashboard opens in a tab of
 * its own, so several dashboards, a draft being built and an analysis stay
 * open at once and a click goes back to any of them as it was left.
 *
 * Going to another part brings its tab forward, or opens it at the end; going
 * further inside a part moves its tab. A tab where the assistant is at work is
 * never moved away: what it is asked to show opens in another tab. Its page
 * stays alive while it is behind (with a few others), and the tab says when
 * the work is done.
 */

const MAX_TABS = 12;
/** Pinned tabs never close by themselves: one place always stays free for a new tab. */
const MAX_PINNED = MAX_TABS - 1;
/** Tabs kept alive behind the one in front, besides those at work. */
const KEEP_ALIVE = 4;
const CLOSED_MAX = 20;
/** Widest a tab gets (the CSS max-width of .wtab); a longer title ends in an ellipsis. */
const TAB_MAX = 220;
/** A tab's width besides its title: padding, icon, gaps, close button and border. */
const TAB_CHROME = 70;
const PINNED_WIDTH = 36;
const GAP = 2;
/** Room for the buttons after the tabs: all the tabs (or "+N") and a new tab. */
const CONTROLS = 104;

interface Tab {
  id: string;
  /** What the tab is for: a part of the app (home, new, analysis…) or one dashboard (d:name). */
  key: string;
  /** Where the tab is: the address bar shows it while the tab is in front. */
  url: string;
  /** The address its page was drawn for. A silent change (filters, a new conversation) moves only url. */
  view: string;
  /** The name its page gave it; empty until then, and the default name (in the language on screen) shows. */
  title: string;
  busy: boolean;
  /** Its work ended, or it moved, while it was behind. */
  attention: boolean;
  /** When it was last in front; 0 for a tab opened behind and not seen yet. */
  used: number;
  /** Kept first, as an icon, and out of "close the others". */
  pinned: boolean;
}

interface Closed {
  url: string;
  /** Empty: the default name of its address. */
  title: string;
  pinned: boolean;
}

interface State {
  tabs: Tab[];
  active: string;
  closed: Closed[];
}

const here = () => location.pathname + location.search;
const newId = () => Math.random().toString(36).slice(2, 10);
const pathOf = (url: string) => url.split('?')[0] ?? url;
const searchOf = (url: string) => {
  const i = url.indexOf('?');
  return i < 0 ? '' : url.slice(i + 1);
};
const scroller = () => document.getElementById('main');

/** How wide a tab is with its whole title, to show only the tabs that fit whole. */
let ruler: CanvasRenderingContext2D | null = null;
function tabWidth(title: string, on: boolean): number {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return 160;
  ruler.font = `${on ? 650 : 500} 13px ${getComputedStyle(document.body).fontFamily}`;
  return Math.min(TAB_MAX, Math.ceil(ruler.measureText(title).width) + TAB_CHROME);
}

/** The part of the app an address belongs to: one tab each, and one per dashboard. */
export function tabKey(url: string): string {
  const path = pathOf(url);
  if (path.startsWith('/d/')) return `d:${safeDecode(path.slice(3))}`;
  if (path.startsWith('/from/')) return `from:${safeDecode(path.slice(6))}`;
  if (path.startsWith('/admin')) return 'admin';
  if (path === '/new' || path === '/assistant' || path === '/analysis' || path === '/files' || path === '/connect') return path.slice(1);
  return 'home';
}

/** What a tab shows: the conversation for the assistant's pages, the page otherwise. */
function identity(url: string): string {
  const path = pathOf(url);
  if (path === '/new' || path === '/analysis' || path === '/assistant') return `${path}#${new URLSearchParams(searchOf(url)).get('chat') ?? ''}`;
  return path;
}

/** A tab's name before its page gives one: a dashboard's title if it was seen lately, else what the page is. Read when drawn, in the language on screen. */
function defaultTitle(url: string, team: string): string {
  const path = pathOf(url);
  if (path.startsWith('/d/')) {
    const name = safeDecode(path.slice(3));
    return recentDashboards(team).find((r) => r.name === name)?.title ?? name;
  }
  if (path.startsWith('/from/')) return t('teamShare.tab');
  if (path === '/new') return t('wizard.title');
  if (path === '/assistant') return t('chat.title');
  if (path === '/analysis') return t('ana.title');
  if (path === '/files') return t('nav.files');
  if (path === '/connect') return t('nav.connect');
  if (path.startsWith('/admin')) return t('nav.settings');
  return t('home.title');
}

/** Pinned tabs first, each group in its order. */
const ordered = (tabs: Tab[]) => [...tabs.filter((x) => x.pinned), ...tabs.filter((x) => !x.pinned)];

const fresh = (url: string, used: number): Tab => ({
  id: newId(),
  key: tabKey(url),
  url,
  view: url,
  title: '',
  busy: false,
  attention: false,
  used,
  pinned: false,
});

/** The tab of a part or a dashboard seen last, if one is open. */
const lastOf = (tabs: Tab[], key: string, idle = false) =>
  tabs.filter((x) => x.key === key && (!idle || !x.busy)).sort((a, b) => b.used - a.used)[0];

/** The tabs are kept per person and team: whoever signs in next on this browser has their own. */
const storeKey = (team: string) => userKey('workspace-tabs', team);

type Stored = Record<string, unknown>;
const isStored = (v: unknown): v is Stored => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The tabs saved for the team, with the address the page opened at in front. Anything odd in storage is skipped. */
function restore(team: string): State {
  const url = here();
  const now = Date.now();
  let saved: Stored = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storeKey(team)) ?? '{}');
    if (isStored(parsed)) saved = parsed;
  } catch {
    saved = {};
  }
  const list = (v: unknown): Stored[] => (Array.isArray(v) ? v.filter(isStored) : []);
  let pins = 0;
  const tabs: Tab[] = list(saved['tabs'])
    .filter((x) => typeof x['id'] === 'string' && typeof x['url'] === 'string' && x['url'].startsWith('/'))
    .slice(0, MAX_TABS)
    .map((x) => {
      // More pins than allowed (saved by an earlier version): the later ones come back unpinned.
      const pinned = x['pinned'] === true && pins++ < MAX_PINNED;
      return { ...fresh(x['url'] as string, 0), id: x['id'] as string, title: typeof x['title'] === 'string' ? x['title'] : '', pinned };
    });
  const closed: Closed[] = list(saved['closed'])
    .filter((x) => typeof x['url'] === 'string' && x['url'].startsWith('/'))
    .slice(0, CLOSED_MAX)
    .map((x) => ({ url: x['url'] as string, title: typeof x['title'] === 'string' ? x['title'] : '', pinned: x['pinned'] === true }));
  const key = tabKey(url);
  let front = tabs.find((x) => x.url === url) ?? tabs.find((x) => x.id === saved['active'] && x.key === key) ?? tabs.find((x) => x.key === key);
  if (front) {
    if (identity(front.url) !== identity(url)) front.title = '';
    front.url = url;
    front.view = url;
  } else {
    const made = fresh(url, now);
    front = made;
    tabs.push(made);
    // Room for it: never itself, and a pinned tab only if every other one is pinned.
    if (tabs.length > MAX_TABS) {
      const others = tabs.filter((x) => x !== made);
      const victim = others.find((x) => !x.pinned) ?? others.at(-1);
      if (victim) tabs.splice(tabs.indexOf(victim), 1);
    }
  }
  front.used = now;
  return { tabs: ordered(tabs), active: front.id, closed };
}

/** What a page can tell its tab, and ask of it. */
export interface TabApi {
  id: string;
  /** In front: the page on screen. */
  active: boolean;
  setTitle(title: string): void;
  setBusy(busy: boolean): void;
  open(url: string, focus: boolean): void;
  /** Brings forward the tab of that part of the app, or opens one: this tab stays as it is. */
  show(url: string): void;
  /** Closes this tab, without keeping it among the closed ones (what it showed is gone). */
  close(): void;
}
const TabContext = createContext<TabApi | null>(null);

/** The tab the page is in, if any. */
export const useTab = () => useContext(TabContext);

/** Whether the page is the one on screen (always, outside tabs). */
export const useTabActive = () => useContext(TabContext)?.active ?? true;

/**
 * A number that grows each time the page's tab comes back in front: a page that
 * stayed alive behind others reads its data again then (the library, the steps
 * to a first dashboard), instead of showing what it saw when it was left.
 */
export function useTabReturns(): number {
  const active = useTabActive();
  const [returns, setReturns] = useState(0);
  const was = useRef(active);
  useEffect(() => {
    if (active && !was.current) setReturns((n) => n + 1);
    was.current = active;
  }, [active]);
  return returns;
}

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
  open(url: string, focus: boolean, after?: string): void;
  /** Where a navigation goes, from the tab with id (null: from outside the pages). */
  go(from: string | null, url: string, options: NavigateOptions): void;
  show(url: string): void;
  /** asked: the person already said to close it although it is at work. */
  close(id: string, remember?: boolean, asked?: boolean): void;
  closeOthers(id: string): void;
  closeRight(id: string): void;
  reopen(): void;
  duplicate(id: string): void;
  pin(id: string, on: boolean): void;
  /** Moves a tab to an index of the list without it, kept among the pinned or the others. */
  reorder(id: string, to: number): void;
  setTitle(id: string, title: string): void;
  setBusy(id: string, busy: boolean): void;
  host: Navigate;
}

export function TabHost({ team, render }: { team: string; render: (loc: Location) => ReactNode }) {
  const [state, setState] = useState<State>(() => restore(team));
  const ref = useRef(state);
  ref.current = state;
  const scrolls = useRef(new Map<string, number>());
  const bar = useContext(TopBarContext);
  /** Why a tab could not open or be pinned, said for a moment. */
  const [refused, setRefused] = useState<'full' | 'pins' | null>(null);

  const actions = useMemo<Actions>(() => {
    const commit = (next: State, address?: { url: string; mode: 'push' | 'replace' | 'silent' }) => {
      ref.current = next;
      setState(next);
      if (address) setAddress(address.url, address.mode);
    };
    const leave = () => {
      const box = scroller();
      if (box) scrolls.current.set(ref.current.active, box.scrollTop);
    };
    const seen = (tabs: Tab[], id: string) => tabs.map((x) => (x.id === id ? { ...x, used: Date.now(), attention: false } : x));
    const remembered = (gone: Tab[], closed: Closed[]) => [...gone.map((x) => ({ url: x.url, title: x.title, pinned: x.pinned })), ...closed].slice(0, CLOSED_MAX);

    /** A new tab in the list: at the end, or after another. Makes room by closing the one seen longest ago. */
    const insert = (s: State, url: string, used: number, after?: string, title?: string): { tabs: Tab[]; closed: Closed[]; tab: Tab } | null => {
      let tabs = s.tabs;
      let closed = s.closed;
      if (tabs.length >= MAX_TABS) {
        const victim = tabs.filter((x) => x.id !== s.active && !x.busy && !x.pinned).sort((x, y) => x.used - y.used)[0];
        if (!victim) {
          // Every other tab is pinned or at work: nothing may close by itself, so the person is told.
          setRefused('full');
          return null;
        }
        tabs = tabs.filter((x) => x.id !== victim.id);
        closed = remembered([victim], closed);
      }
      const tab = { ...fresh(url, used), ...(title ? { title } : {}) };
      const at = after ? tabs.findIndex((x) => x.id === after) + 1 || tabs.length : tabs.length;
      return { tabs: ordered([...tabs.slice(0, at), tab, ...tabs.slice(at)]), closed, tab };
    };

    /** Closes several tabs at once, leaving the pinned ones and those at work; focus comes forward if the one in front went. */
    const closeWhere = (keep: (x: Tab, i: number) => boolean, focus: string) => {
      const s = ref.current;
      const gone = s.tabs.filter((x, i) => !keep(x, i) && !x.busy && !x.pinned);
      if (!gone.length) return;
      const tabs = s.tabs.filter((x) => !gone.includes(x));
      const closed = remembered(gone, s.closed);
      for (const x of gone) scrolls.current.delete(x.id);
      if (!gone.some((x) => x.id === s.active)) {
        commit({ ...s, tabs, closed });
        return;
      }
      const next = tabs.find((x) => x.id === focus) ?? (tabs[0] as Tab);
      commit({ tabs: seen(tabs, next.id), active: next.id, closed }, { url: next.url, mode: 'push' });
    };

    const a: Actions = {
      activate(id) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab || s.active === id) return;
        leave();
        commit({ ...s, tabs: seen(s.tabs, id), active: id }, { url: tab.url, mode: 'push' });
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
          key: tabKey(url),
          url,
          view: silent ? tab.view : url,
          title: silent || samePage ? tab.title : '',
          attention: !isFront && !silent ? true : tab.attention,
        };
        commit({ ...s, tabs: s.tabs.map((x) => (x.id === id ? next : x)) }, isFront ? { url, mode: silent ? 'silent' : options.replace ? 'replace' : 'push' } : undefined);
      },
      open(url, focus, after) {
        const s = ref.current;
        const made = insert(s, url, focus ? Date.now() : 0, after);
        if (!made) return;
        if (focus) {
          leave();
          commit({ tabs: made.tabs, active: made.tab.id, closed: made.closed }, { url, mode: 'push' });
        } else commit({ ...s, tabs: made.tabs, closed: made.closed });
      },
      go(fromId, url, options) {
        const s = ref.current;
        const from = s.tabs.find((x) => x.id === (fromId ?? s.active));
        if (options.tab || !from) {
          a.open(url, !from || options.tab !== 'background');
          return;
        }
        if (options.silent || options.replace) {
          a.move(from.id, url, options);
          return;
        }
        const key = tabKey(url);
        // A page left behind that goes somewhere (a draft finished) does not take the screen: its tab says so.
        const focus = from.id === s.active;
        if (from.key === key) {
          if (from.busy && identity(url) !== identity(from.url)) a.open(url, focus);
          else a.move(from.id, url, options);
          return;
        }
        const same = lastOf(s.tabs, key);
        if (!same) {
          a.open(url, focus);
          return;
        }
        const otherPage = identity(url) !== identity(same.url);
        if (same.busy && otherPage) {
          a.open(url, focus);
          return;
        }
        if (focus) a.activate(same.id);
        // A link with its own filters (an area of the library, a draft) moves the tab there; a plain one finds it as it was left.
        if (otherPage || (searchOf(url) && url !== same.url)) a.move(same.id, url, { replace: true });
      },
      show(url) {
        const same = lastOf(ref.current.tabs, tabKey(url));
        if (same) a.activate(same.id);
        else a.open(url, true);
      },
      close(id, remember = true, asked = false) {
        const s = ref.current;
        const i = s.tabs.findIndex((x) => x.id === id);
        const tab = s.tabs[i];
        if (!tab) return;
        if (remember && tab.busy && !asked) {
          void confirmAction(t('tabs.closeBusy', { title: tab.title || defaultTitle(tab.url, team) }), { danger: true, confirm: t('tabs.closeTab') }).then(
            (yes) => yes && a.close(id, true, true),
          );
          return;
        }
        const closed = remember ? remembered([tab], s.closed) : s.closed;
        const tabs = s.tabs.filter((x) => x.id !== id);
        scrolls.current.delete(id);
        if (!tabs.length) {
          const home = fresh('/', Date.now());
          commit({ tabs: [home], active: home.id, closed }, { url: '/', mode: 'push' });
          return;
        }
        if (s.active !== id) {
          commit({ ...s, tabs, closed });
          return;
        }
        // The one to its right comes forward, or the one to its left at the end of the row.
        const next = (tabs[i] ?? tabs[i - 1]) as Tab;
        commit({ tabs: seen(tabs, next.id), active: next.id, closed }, { url: next.url, mode: 'push' });
      },
      closeOthers(id) {
        closeWhere((x) => x.id === id, id);
      },
      closeRight(id) {
        const at = ref.current.tabs.findIndex((x) => x.id === id);
        if (at >= 0) closeWhere((_x, i) => i <= at, id);
      },
      reopen() {
        const s = ref.current;
        const [item, ...rest] = s.closed;
        if (!item) return;
        const made = insert({ ...s, closed: rest }, item.url, Date.now(), undefined, item.title);
        if (!made) return;
        const tab = { ...made.tab, pinned: item.pinned };
        leave();
        commit({ tabs: ordered(made.tabs.map((x) => (x.id === tab.id ? tab : x))), active: tab.id, closed: made.closed }, { url: tab.url, mode: 'push' });
      },
      duplicate(id) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab) return;
        const made = insert(s, tab.url, Date.now(), id, tab.title);
        if (!made) return;
        leave();
        commit({ tabs: made.tabs, active: made.tab.id, closed: made.closed }, { url: tab.url, mode: 'push' });
      },
      pin(id, on) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab || tab.pinned === on) return;
        if (on && s.tabs.filter((x) => x.pinned).length >= MAX_PINNED) {
          setRefused('pins');
          return;
        }
        const rest = s.tabs.filter((x) => x.id !== id);
        // Pinned, it goes last among the pinned; unpinned, first among the others: next to where it was.
        commit({ ...s, tabs: [...rest.filter((x) => x.pinned), { ...tab, pinned: on }, ...rest.filter((x) => !x.pinned)] });
      },
      reorder(id, to) {
        const s = ref.current;
        const tab = s.tabs.find((x) => x.id === id);
        if (!tab) return;
        const rest = s.tabs.filter((x) => x.id !== id);
        const pinned = rest.filter((x) => x.pinned).length;
        let at = Math.max(0, Math.min(to, rest.length));
        at = tab.pinned ? Math.min(at, pinned) : Math.max(at, pinned);
        const tabs = [...rest.slice(0, at), tab, ...rest.slice(at)];
        if (tabs.every((x, i) => x === s.tabs[i])) return;
        commit({ ...s, tabs });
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
      // Going somewhere from outside the pages: the sidebar, the search.
      host(url, options = {}) {
        a.go(null, url, options);
      },
    };
    return a;
  }, [team]);

  useEffect(() => {
    setNavigationHost(actions.host);
    return () => setNavigationHost(null);
  }, [actions]);

  // The browser's back and forward buttons: the tab that was at that address comes forward, or the tab of
  // that part of the app goes there, or a new one opens for it.
  useEffect(() => {
    const onPop = () => {
      const url = here();
      const s = ref.current;
      const box = scroller();
      if (box) scrolls.current.set(s.active, box.scrollTop);
      const exact = s.tabs.find((x) => x.url === url);
      const target = exact ?? lastOf(s.tabs, tabKey(url), true);
      let tabs: Tab[];
      let id: string;
      if (target) {
        id = target.id;
        tabs = s.tabs.map((x) =>
          x.id === id
            ? { ...x, used: Date.now(), attention: false, ...(exact ? {} : { url, view: url, title: identity(url) === identity(x.view) ? x.title : '' }) }
            : x,
        );
      } else {
        const tab = fresh(url, Date.now());
        id = tab.id;
        tabs = [...s.tabs, tab];
        if (tabs.length > MAX_TABS) {
          const victim = tabs.filter((x) => x.id !== s.active && x.id !== id && !x.busy && !x.pinned).sort((x, y) => x.used - y.used)[0];
          if (victim) tabs = tabs.filter((x) => x !== victim);
        }
      }
      ref.current = { ...s, tabs, active: id };
      setState(ref.current);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [team]);

  useEffect(() => {
    try {
      localStorage.setItem(
        storeKey(team),
        JSON.stringify({ tabs: state.tabs.map((x) => ({ id: x.id, url: x.url, title: x.title, pinned: x.pinned })), active: state.active, closed: state.closed }),
      );
    } catch {
      // Storage blocked: the tabs last for this visit.
    }
  }, [team, state]);

  useEffect(() => {
    if (!refused) return;
    const timer = setTimeout(() => setRefused(null), 6000);
    return () => clearTimeout(timer);
  }, [refused]);

  // The tabs as drawn: a tab its page has not named yet bears its default name, in the language on screen.
  const named = <Item extends { url: string; title: string }>(x: Item): Item => (x.title ? x : { ...x, title: defaultTitle(x.url, team) });
  const shownState: State = { ...state, tabs: state.tabs.map(named), closed: state.closed.map(named) };

  const activeTab = shownState.tabs.find((x) => x.id === state.active);
  useEffect(() => {
    const title = activeTab?.title;
    document.title = title && pathOf(activeTab.url) !== '/' ? `${title} · ${t('app.name')}` : t('app.name');
  }, [activeTab?.title, activeTab?.url]);

  // Each tab comes back where it was scrolled to; another page in the same tab starts at the top.
  const shown = useRef({ id: '', view: '' });
  useLayoutEffect(() => {
    const box = scroller();
    const view = activeTab?.view ?? '';
    if (box && shown.current.id !== state.active) box.scrollTop = scrolls.current.get(state.active) ?? 0;
    else if (box && identity(shown.current.view) !== identity(view)) box.scrollTop = 0;
    shown.current = { id: state.active, view };
  }, [state.active, activeTab?.view]);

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

  // Alive: the one in front, those at work, and every page seen that is not a dashboard (a guide being
  // written, a message not sent yet: they hold no frame, and closing them would lose what was typed).
  // Of the dashboards seen, the last few stay alive; the others draw again when they come back.
  const alive = new Set<string>([state.active, ...state.tabs.filter((x) => x.busy || (x.used > 0 && !x.key.startsWith('d:'))).map((x) => x.id)]);
  for (const x of [...state.tabs].filter((y) => y.used > 0 && y.id !== state.active && y.key.startsWith('d:')).sort((p, q) => q.used - p.used).slice(0, KEEP_ALIVE)) alive.add(x.id);

  return (
    <div className="tab-host">
      {bar.slot && createPortal(<TabBar state={shownState} actions={actions} onNew={() => bar.search(true)} />, bar.slot)}
      {refused && (
        <div className="app-toast warn" role="alert">
          <Icon icon={TriangleAlert} />
          <span className="app-toast-text">{refused === 'full' ? t('tabs.full', { n: MAX_TABS }) : t('tabs.pinsFull', { n: MAX_PINNED })}</span>
          <button type="button" className="btn btn-icon btn-ghost btn-small" onClick={() => setRefused(null)} aria-label={t('common.dismiss')}>
            <Icon icon={X} />
          </button>
        </div>
      )}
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
  const go = useMemo<Navigate>(() => (url, options = {}) => actions.go(id, url, options), [id, actions]);
  const scope = useMemo(() => ({ loc, go }), [loc, go]);
  // Stable whether the tab is in front or behind, so a page's effects do not run again when it moves.
  const calls = useMemo(
    () => ({
      setTitle: (title: string) => actions.setTitle(id, title),
      setBusy: (busy: boolean) => actions.setBusy(id, busy),
      open: (url: string, focus: boolean) => actions.open(url, focus),
      show: actions.show,
      close: () => actions.close(id, false),
    }),
    [id, actions],
  );
  const api = useMemo<TabApi>(() => ({ id, active, ...calls }), [id, active, calls]);
  return (
    <ScopeContext.Provider value={scope}>
      <TabContext.Provider value={api}>
        <div className="tab-page" role="tabpanel" id={`tabpanel-${id}`} aria-labelledby={`tab-${id}`} hidden={!active}>
          <PageErrorBoundary resetKey={props.view}>
            {/* A page seen for the first time may still be loading its file: only its tab waits. */}
            <Suspense fallback={<PageLoading />}>{props.render(loc)}</Suspense>
          </PageErrorBoundary>
        </div>
      </TabContext.Provider>
    </ScopeContext.Provider>
  );
});

const statusOf = (tab: Tab) => (tab.busy ? t('tabs.busy') : tab.attention ? t('tabs.attention') : '');

/** A tab's icon: its part of the app in its colour, or the spinner while the assistant works in it. */
function TabIcon({ tab }: { tab: Tab }) {
  const look = moduleOf(pathOf(tab.url));
  return (
    <span className="wtab-ico" style={hueStyle(look.hue)} aria-hidden="true">
      <Icon icon={tab.busy ? LoaderCircle : look.icon} className={tab.busy ? 'spin' : undefined} />
    </span>
  );
}

function TabBar({ state, actions, onNew }: { state: State; actions: Actions; onNew: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  /** The list of all tabs opens to the left of its button when there is no room for it on the right. */
  const [openLeft, setOpenLeft] = useState(false);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Titles are measured in the app's font: once it has loaded, measure again.
  const [, refit] = useState(0);
  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => live && refit((n) => n + 1));
    return () => {
      live = false;
    };
  }, []);

  // Measured after every draw: the tabs before the button move it. It only sets what changed, so it settles.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const r = more.current?.getBoundingClientRect();
    const left = Boolean(r && r.width && r.left + 340 > window.innerWidth);
    if (left !== openLeft) setOpenLeft(left);
  });

  // The tabs that fit whole, in order; the rest wait in "+N", with the one in front always in view.
  const pinned = state.tabs.filter((x) => x.pinned);
  const loose = state.tabs.filter((x) => !x.pinned);
  const room = width - CONTROLS - pinned.length * (PINNED_WIDTH + GAP);
  let shown = loose;
  if (width) {
    const widths = new Map(loose.map((x) => [x.id, tabWidth(x.title, x.id === state.active)]));
    const sum = (list: Tab[]) => list.reduce((n, x) => n + (widths.get(x.id) ?? 0) + GAP, 0);
    shown = [];
    for (const x of loose) {
      if (sum([...shown, x]) > room) break;
      shown.push(x);
    }
    const front = loose.find((x) => x.id === state.active);
    if (front && !shown.includes(front)) {
      while (shown.length && sum([...shown, front]) > room) shown.pop();
      shown.push(front);
    }
  }
  const hidden = loose.filter((x) => !shown.includes(x));
  const visible = [...pinned, ...shown];

  const focusTab = (id: string) => requestAnimationFrame(() => document.getElementById(`tab-${id}`)?.focus());

  const onKey = (e: ReactKeyboardEvent<HTMLButtonElement>, tab: Tab) => {
    if (e.altKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const at = state.tabs.findIndex((x) => x.id === tab.id);
      actions.reorder(tab.id, at + (e.key === 'ArrowRight' ? 1 : -1));
      focusTab(tab.id);
      return;
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ id: tab.id, x: r.left, y: r.bottom + 6 });
      return;
    }
    if (e.key === 'Delete') {
      e.preventDefault();
      actions.close(tab.id);
      // The tab with the focus is gone: the one in front now takes it.
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.tabbar-list [role="tab"][aria-selected="true"]')?.focus());
      return;
    }
    const i = visible.indexOf(tab);
    const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? visible.length - 1 : null;
    if (j === null) return;
    e.preventDefault();
    const next = visible[(j + visible.length) % visible.length];
    if (!next) return;
    actions.activate(next.id);
    focusTab(next.id);
  };

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>, tab: Tab) => {
    if (!drag || drag === tab.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
    if (drop?.id !== tab.id || drop.side !== side) setDrop({ id: tab.id, side });
  };
  const onDrop = (e: ReactDragEvent<HTMLDivElement>, tab: Tab) => {
    e.preventDefault();
    if (drag && drop && drag !== tab.id) {
      const rest = state.tabs.filter((x) => x.id !== drag);
      actions.reorder(drag, rest.findIndex((x) => x.id === tab.id) + (drop.side === 'after' ? 1 : 0));
    }
    setDrag(null);
    setDrop(null);
  };

  const front = state.tabs.find((x) => x.id === state.active);

  return (
    <div className="tabbar" ref={box}>
      <div className="tabbar-list" role="tablist" aria-label={t('tabs.label')}>
        {visible.map((tab) => {
          const on = tab.id === state.active;
          const status = statusOf(tab);
          const label = status ? `${tab.title} · ${status}` : tab.title;
          return (
            <div
              key={tab.id}
              className="wtab"
              data-on={on ? '' : undefined}
              data-pinned={tab.pinned ? '' : undefined}
              data-drop={drop?.id === tab.id ? drop.side : undefined}
              data-dragging={drag === tab.id ? '' : undefined}
              draggable
              onDragStart={(e) => {
                setDrag(tab.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tab.title);
              }}
              onDragOver={(e) => onDragOver(e, tab)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null) && drop?.id === tab.id) setDrop(null);
              }}
              onDrop={(e) => onDrop(e, tab)}
              onDragEnd={() => {
                setDrag(null);
                setDrop(null);
              }}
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
                aria-label={tab.pinned ? label : undefined}
                tabIndex={on ? 0 : -1}
                className="wtab-main"
                title={label}
                onClick={() => actions.activate(tab.id)}
                onKeyDown={(e) => onKey(e, tab)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ id: tab.id, x: e.clientX, y: e.clientY });
                }}
              >
                <TabIcon tab={tab} />
                {!tab.pinned && <span className="wtab-title">{tab.title}</span>}
                {status && !tab.pinned && <span className="sr-only">{`, ${status}`}</span>}
                {tab.attention && !tab.busy && <span className="wtab-dot" aria-hidden="true" />}
              </button>
              {!tab.pinned && (
                // For the mouse only: from the keyboard, Delete on the tab closes it (and its menu has Close). Kept out of the
                // tab list a screen reader reads, which holds tabs only.
                <button type="button" className="wtab-close" tabIndex={-1} aria-hidden="true" title={t('tabs.close', { title: tab.title })} onClick={() => actions.close(tab.id)}>
                  <Icon icon={X} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div className="tabbar-more-wrap" ref={more}>
        <Popover
          className={`tabbar-btn${hidden.length ? ' tabbar-more' : ''}`}
          title={hidden.length ? plural(hidden.length, 'tabs.hidden.one', 'tabs.hidden.other') : t('tabs.more')}
          label={
            <>
              {hidden.length > 0 && <span className="tnum">+{hidden.length}</span>}
              <Icon icon={ChevronDown} />
            </>
          }
          role="dialog"
          panelClass="menu tabs-menu"
          align={openLeft ? 'end' : 'start'}
        >
          {(close) => <AllTabs state={state} actions={actions} hidden={hidden} close={close} />}
        </Popover>
      </div>
      <button type="button" className="tabbar-btn" title={t('tabs.newHint')} aria-label={t('tabs.new')} onClick={onNew}>
        <Icon icon={Plus} />
      </button>

      {front && (
        <Popover
          className="tab-switch"
          role="dialog"
          panelClass="menu tabs-menu tab-switch-panel"
          align="start"
          label={
            <>
              <TabIcon tab={front} />
              <span className="wtab-title">{front.title}</span>
              <span className="tab-switch-count tnum" aria-label={plural(state.tabs.length, 'tabs.switch.one', 'tabs.switch.other')}>
                {state.tabs.length}
              </span>
              <Icon icon={ChevronDown} />
            </>
          }
        >
          {(close) => <AllTabs state={state} actions={actions} hidden={[]} close={close} phone onNew={onNew} />}
        </Popover>
      )}

      {menu && <TabMenu state={state} actions={actions} at={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** Every open tab, to find one by its name (and those that did not fit), then the ones closed lately. */
function AllTabs(props: { state: State; actions: Actions; hidden: Tab[]; close: () => void; phone?: boolean; onNew?: () => void }) {
  const { state, actions, close } = props;
  const [q, setQ] = useState('');
  const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const needle = norm(q.trim());
  // The ones out of sight first: those are why the list was opened.
  const list = [...props.hidden, ...state.tabs.filter((x) => !props.hidden.includes(x))].filter((x) => !needle || norm(x.title).includes(needle));
  const others = state.tabs.some((x) => x.id !== state.active && !x.pinned && !x.busy);
  return (
    <>
      {state.tabs.length > 5 && (
        <div className="search-field tabs-menu-search">
          <Icon icon={Search} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('tabs.search')} aria-label={t('tabs.search')} />
        </div>
      )}
      <p className="menu-label">{t('tabs.open')}</p>
      <ul className="tabs-menu-list">
        {list.map((tab) => (
          <li key={tab.id} className="tabs-menu-row" data-on={tab.id === state.active ? '' : undefined}>
            <button
              type="button"
              className="menu-item"
              aria-current={tab.id === state.active ? 'true' : undefined}
              onClick={() => {
                close();
                actions.activate(tab.id);
              }}
            >
              <TabIcon tab={tab} />
              <span className="ellipsis">{tab.title}</span>
              {tab.pinned && <Icon icon={Pin} className="tabs-menu-pin" />}
              {tab.attention && !tab.busy && <span className="wtab-dot" aria-hidden="true" />}
            </button>
            {(props.phone || !tab.pinned) && (
              <button type="button" className="btn btn-icon btn-ghost btn-small" aria-label={t('tabs.close', { title: tab.title })} title={t('tabs.close', { title: tab.title })} onClick={() => actions.close(tab.id)}>
                <Icon icon={X} />
              </button>
            )}
          </li>
        ))}
        {list.length === 0 && <li className="menu-note">{t('tabs.none')}</li>}
      </ul>
      {!needle && state.closed.length > 0 && (
        <>
          <hr className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              close();
              actions.reopen();
            }}
          >
            <Icon icon={RotateCcw} />
            <span className="ellipsis">{t('tabs.reopenNamed', { title: state.closed[0]?.title ?? '' })}</span>
          </button>
        </>
      )}
      <hr className="menu-sep" />
      {props.onNew && (
        <button
          type="button"
          className="menu-item"
          onClick={() => {
            close();
            props.onNew?.();
          }}
        >
          <Icon icon={Plus} />
          <span>{t('tabs.new')}</span>
        </button>
      )}
      <button
        type="button"
        className="menu-item"
        disabled={!others}
        onClick={() => {
          close();
          actions.closeOthers(state.active);
        }}
      >
        <Icon icon={X} />
        <span>{t('tabs.closeOthers')}</span>
      </button>
    </>
  );
}

/** What can be done with one tab: right click, the menu key or Shift+F10 on it. */
function TabMenu({ state, actions, at, onClose }: { state: State; actions: Actions; at: { id: string; x: number; y: number }; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: at.x, top: at.y });
  const tab = state.tabs.find((x) => x.id === at.id);
  const index = state.tabs.findIndex((x) => x.id === at.id);

  // Inside the window, and the keyboard on its first item.
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPlace({ left: Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(at.y, window.innerHeight - r.height - 8)) });
    el.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [at.x, at.y]);

  useEffect(() => {
    const back = () => document.getElementById(`tab-${at.id}`)?.focus();
    const onDown = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        onClose();
        back();
      }
    };
    const away = () => onClose();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', away);
    window.addEventListener('resize', away);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', away);
      window.removeEventListener('resize', away);
    };
  }, [at.id, onClose]);

  if (!tab) return null;
  const closable = (x: Tab) => !x.pinned && !x.busy;
  const item = (label: string, icon: typeof X, run: () => void, disabled = false) => (
    <button
      type="button"
      role="menuitem"
      className="menu-item"
      disabled={disabled}
      onClick={() => {
        onClose();
        run();
        // Back to the tab the menu was for, or, if it closed, to the one in front.
        requestAnimationFrame(() =>
          (document.getElementById(`tab-${at.id}`) ?? document.querySelector<HTMLElement>('.tabbar-list [role="tab"][aria-selected="true"]'))?.focus(),
        );
      }}
    >
      <Icon icon={icon} />
      <span>{label}</span>
    </button>
  );
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return createPortal(
    <div ref={panel} className="menu tab-menu" role="menu" aria-label={t('tabs.menu', { title: tab.title })} style={place} onKeyDown={onKey}>
      {item(tab.pinned ? t('tabs.unpin') : t('tabs.pin'), tab.pinned ? PinOff : Pin, () => actions.pin(tab.id, !tab.pinned), !tab.pinned && state.tabs.filter((x) => x.pinned).length >= MAX_PINNED)}
      {item(t('tabs.duplicate'), Copy, () => actions.duplicate(tab.id), state.tabs.length >= MAX_TABS)}
      <hr className="menu-sep" />
      {item(t('tabs.closeTab'), X, () => actions.close(tab.id))}
      {item(t('tabs.closeOthers'), X, () => actions.closeOthers(tab.id), !state.tabs.some((x) => x.id !== tab.id && closable(x)))}
      {item(t('tabs.closeRight'), ArrowRightToLine, () => actions.closeRight(tab.id), !state.tabs.slice(index + 1).some(closable))}
      <hr className="menu-sep" />
      {item(t('tabs.reopen'), RotateCcw, () => actions.reopen(), state.closed.length === 0)}
    </div>,
    document.body,
  );
}
