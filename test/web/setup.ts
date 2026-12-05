import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

/*
 * The web app's tests run in jsdom, which lacks a few things a browser has and
 * the app or the frame use: they are filled in here with plain stand-ins.
 */

// Nothing is laid out in jsdom, so nothing ever resizes: observers are kept and never called.
class StillResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= StillResizeObserver as unknown as typeof ResizeObserver;

// No media query matches: screen, light colors, motion allowed.
window.matchMedia ??= (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

// Without layout, the text an element shows is its text content.
if (!('innerText' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent ?? '';
    },
    set(this: HTMLElement, value: string) {
      this.textContent = value;
    },
  });
}

afterEach(() => {
  // Each test draws its own page; what one remembered in this browser is not the next one's.
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});
