import { createContext, useContext, useEffect, useState, type AnchorHTMLAttributes, type MouseEvent } from 'react';

/**
 * A very small client-side router: paths and query strings, nothing else.
 *
 * Inside a tab (see tabs.tsx) a page reads and changes the address of its own
 * tab, not the browser's: a page left working in the background (a draft being
 * built) moves its own tab when it is done, and never the one on screen.
 */

export interface Location {
  path: string;
  query: URLSearchParams;
}

export interface NavigateOptions {
  replace?: boolean;
  /** Only remember the address: the page already shows it (filters it applied, a conversation it started). */
  silent?: boolean;
  /** Open it in a tab of its own, behind the current one or in front of it. */
  tab?: 'background' | 'focus';
}

export type Navigate = (to: string, options?: NavigateOptions) => void;

/** A part of an address, decoded; as it is when it is not valid encoding (/d/100%), instead of throwing. */
export function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const listeners = new Set<() => void>();

/** The tabs, while there are: they decide where a navigation from outside any tab goes. */
let host: Navigate | null = null;
export function setNavigationHost(go: Navigate | null) {
  host = go;
}

/** Writes the browser's address and tells whoever reads it. */
export function setAddress(to: string, mode: 'push' | 'replace' | 'silent') {
  if (mode === 'push') history.pushState(null, '', to);
  else history.replaceState(null, '', to);
  if (mode !== 'silent') for (const l of listeners) l();
}

/** Goes somewhere from outside any page (the sidebar, the search, signing in). */
export function navigate(to: string, options: NavigateOptions = {}) {
  if (host) {
    host(to, options);
    return;
  }
  setAddress(to, options.silent ? 'silent' : options.replace ? 'replace' : 'push');
}

const read = (): Location => ({ path: location.pathname, query: new URLSearchParams(location.search) });

/** The browser's address; with listen off (a page inside a tab), read once and not followed. */
export function useAddress(listen = true): Location {
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    if (!listen) return;
    const update = () => setLoc(read());
    listeners.add(update);
    window.addEventListener('popstate', update);
    return () => {
      listeners.delete(update);
      window.removeEventListener('popstate', update);
    };
  }, [listen]);
  return loc;
}

/** What a tab gives the page in it: its address and a way to change it. */
export interface Scope {
  loc: Location;
  go: Navigate;
}
export const ScopeContext = createContext<Scope | null>(null);

/** The address of the page: its tab's, or the browser's outside any tab. */
export function useLocation(): Location {
  const scope = useContext(ScopeContext);
  const address = useAddress(!scope);
  return scope?.loc ?? address;
}

/** Navigation for a page: inside a tab it moves that tab. */
export function useNavigate(): Navigate {
  return useContext(ScopeContext)?.go ?? navigate;
}

/** A link that stays in the app. Ctrl or Cmd click, or the middle button, opens it in a tab behind this one. */
export function Link({ href, onClick, onAuxClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const go = useNavigate();
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) go(href, { tab: 'background' });
    else go(href);
  };
  const aux = (e: MouseEvent<HTMLAnchorElement>) => {
    onAuxClick?.(e);
    if (e.defaultPrevented || e.button !== 1) return;
    e.preventDefault();
    go(href, { tab: 'background' });
  };
  return <a href={href} onClick={handle} onAuxClick={aux} {...rest} />;
}
