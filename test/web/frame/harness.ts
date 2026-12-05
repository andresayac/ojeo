import { vi } from 'vitest';

/*
 * Plays the parent page of the dashboard frame. In jsdom the test's window is
 * its own parent, so what the frame posts to window.parent is caught here, and
 * what the parent sends is a message event from that same window.
 */

export type Message = Record<string, unknown>;

/** What the frame posted to its parent since listen() was called. */
export const posted: Message[] = [];

export function listen() {
  posted.length = 0;
  vi.spyOn(window, 'postMessage').mockImplementation((message: unknown) => {
    posted.push(message as Message);
  });
}

/** The messages of one type the frame posted. */
export const sent = (type: string) => posted.filter((m) => m['type'] === type);

/** A message from the parent page. */
export function send(data: unknown, source: MessageEventSource | null = window) {
  window.dispatchEvent(new MessageEvent('message', { data, source }));
}

type Cell = string | number | boolean | null;

/** A data source as the server sends it: columns with their types, rows as arrays. */
export function source(columns: Record<string, string>, rows: Cell[][], truncated = false) {
  return { columns: Object.entries(columns).map(([name, type]) => ({ name, type })), rows, truncated };
}

/** Asks the frame to draw a page, with the defaults the app sends. */
export function draw(html: string, more: Record<string, unknown> = {}) {
  send({ type: 'render', html, data: {}, filters: {}, theme: 'light', locale: 'en-US', ...more });
}

/** The drawn page. */
export const page = () => document.querySelector<HTMLElement>('main.pt-page');

/** The text of an element, with its spaces made single. */
/** What a person sees in an element: its text, without what is only read out to screen readers (.pt-sr-only). */
export const text = (el: Element | null | undefined) => {
  if (!el) return '';
  const copy = el.cloneNode(true) as Element;
  for (const hidden of Array.from(copy.querySelectorAll('.pt-sr-only'))) hidden.remove();
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
};

/** Clicks an element as a person would: the event bubbles through the document. */
export function click(el: Element | null | undefined) {
  if (!el) throw new Error('Nothing to click');
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
}

export function key(el: Element | Document, init: KeyboardEventInit) {
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}
