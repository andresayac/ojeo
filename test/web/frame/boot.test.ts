import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import staticSource from '../../../src/http/static.ts?raw';
import { listen, posted, send } from './harness';

/*
 * The frame's first script (BOOT in src/http/static.ts), which the server
 * inlines in the frame page and allows by its hash. It asks the parent for the
 * frame's files, runs what comes back, and falls back to loading the files by
 * address when nothing answers. It is taken from the server's source as the
 * server builds it, and run here in a document, with this test as the parent.
 */

const literal = /const BOOT = `([\s\S]*?)`;\n/.exec(staticSource)?.[1];
if (literal === undefined) throw new Error('BOOT not found in src/http/static.ts');
// The text as the server's template literal makes it (its escapes resolved).
const BOOT = new Function(`return \`${literal}\`;`)() as string;

const LIST = {
  scripts: [
    { src: '/static/frame/frame.js', v: 'f1' },
    { src: '/plugins/core/index.js', v: 'c1' },
  ],
  style: { src: '/static/frame/frame.css', v: 's1' },
  fonts: [
    { src: '/assets/geist-latin.woff2', family: 'Geist', style: 'normal', weight: '100 900', display: 'swap', unicodeRange: 'U+0000-00FF', eager: true },
    { src: '/assets/geist-cyrillic.woff2', family: 'Geist', style: 'normal', weight: '100 900', display: 'swap', unicodeRange: 'U+0400-045F', eager: false },
  ],
};

/** Starts the frame page: its list of files, then its bootstrap. */
function boot(list: object = LIST) {
  const data = document.createElement('script');
  data.type = 'application/json';
  data.id = 'pt-boot';
  data.textContent = JSON.stringify(list);
  document.head.appendChild(data);
  new Function(BOOT)();
}

/** Scripts the bootstrap added, by text or by address. */
const added = () => Array.from(document.head.querySelectorAll<HTMLScriptElement>('script:not([id])'));
/**
 * A script that notes it ran. Scripts the bootstrap adds run in the document's own window, which is not
 * this test's global: they leave their mark on the document, which both share.
 */
const mark = (name: string) => `document.documentElement.dataset.ran = (document.documentElement.dataset.ran || '') + '${name};'`;
const ran = () => document.documentElement.dataset['ran'];

beforeEach(() => {
  vi.useFakeTimers();
  listen();
  document.head.replaceChildren();
  delete document.documentElement.dataset['ran'];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the frame bootstrap', () => {
  it('asks the parent for the scripts, the stylesheet and the fonts most pages use', () => {
    boot();
    expect(posted).toEqual([{ type: 'scripts-needed', scripts: LIST.scripts, style: LIST.style, fonts: ['/assets/geist-latin.woff2'] }]);
    expect((window as unknown as { __ptBoot?: boolean }).__ptBoot).toBe(true);
    // Ends started, so the next test starts clean.
    vi.advanceTimersByTime(3000);
  });

  it('runs the scripts its parent posts, in order, adds the stylesheet, and says when it is ready', async () => {
    boot();
    // Not from the parent, or with another number of scripts: not the answer.
    send({ type: 'scripts', texts: [mark('x'), mark('y')] }, null);
    send({ type: 'scripts', texts: [mark('x')] });
    send({ type: 'other', texts: [mark('x'), mark('y')] });
    expect(added()).toHaveLength(0);

    send({
      type: 'scripts',
      texts: [mark('frame'), mark('core')],
      css: '@font-face { font-family: Geist; src: url(./geist.woff2) } .pt-page { color: red }',
      fonts: [new ArrayBuffer(8)],
    });
    // A second answer runs nothing again.
    send({ type: 'scripts', texts: [mark('again'), mark('again')] });
    expect(ran()).toBe('frame;core;');
    // The stylesheet comes as text, without the font declarations: the frame adds the fonts itself.
    expect(document.head.querySelector('style')!.textContent!.trim()).toBe('.pt-page { color: red }');
    expect(document.head.querySelector('link')).toBeNull();
    await vi.waitFor(() => expect(posted.at(-1)).toEqual({ type: 'ready' }));

    // Nothing comes by address afterwards, and ready is said once.
    vi.advanceTimersByTime(5000);
    expect(added().every((s) => !s.src)).toBe(true);
    expect(posted.filter((m) => m['type'] === 'ready')).toHaveLength(1);
  });

  it('links the stylesheet when the parent posts scripts only (an app of an older version)', () => {
    boot();
    send({ type: 'scripts', texts: [mark('frame'), mark('core')] });
    expect(document.head.querySelector('link')!.getAttribute('href')).toBe('/static/frame/frame.css');
    expect(ran()).toBe('frame;core;');
    vi.advanceTimersByTime(1000);
  });

  it('loads its files by address, one after another, when the parent does not answer', () => {
    boot();
    vi.advanceTimersByTime(2999);
    expect(added()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(document.head.querySelector('link')!.getAttribute('href')).toBe('/static/frame/frame.css');
    expect(added().map((s) => s.getAttribute('src'))).toEqual(['/static/frame/frame.js']);
    // Each script waits for the one before it to load, or to fail.
    added()[0]!.dispatchEvent(new Event('error'));
    expect(added().map((s) => s.getAttribute('src'))).toEqual(['/static/frame/frame.js', '/plugins/core/index.js']);
    expect(posted.some((m) => m['type'] === 'ready')).toBe(false);
    added()[1]!.dispatchEvent(new Event('load'));
    expect(posted.at(-1)).toEqual({ type: 'ready' });
    // An answer that comes too late runs nothing.
    send({ type: 'scripts', texts: [mark('late'), mark('late')] });
    expect(ran()).toBeUndefined();
  });
});
