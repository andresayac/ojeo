import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../web/frame/runtime';
import { countUp, sceneDuration } from '../../../web/frame/present';
import { click, draw, key, listen, page, send, text } from './harness';

/*
 * The formats that move: a scrolling story, whose chapters come in as they are
 * scrolled to, and a short animated summary, whose scenes play one after
 * another. Both are still while the page is edited, selected, printed or drawn
 * for paper or a picture.
 */

/** Drawings for these tests: an svg, so the frame takes them for charts. Each drawing is noted by its name. */
const drawings: string[] = [];
window.platform.defineComponent('pt-drawing', {
  render(ctx) {
    drawings.push(ctx.attr('name') ?? '');
    ctx.el.innerHTML = '<svg></svg>';
  },
});
window.platform.defineComponent('pt-figure', {
  render(ctx) {
    const value = document.createElement('div');
    value.className = 'kpi-value';
    value.textContent = ctx.attr('value') ?? '';
    ctx.el.appendChild(value);
  },
});

/** An IntersectionObserver the test drives: it says which elements came into view. */
class Sight {
  static all: Sight[] = [];
  watched = new Set<Element>();
  constructor(readonly report: IntersectionObserverCallback) {
    Sight.all.push(this);
  }
  observe(el: Element) {
    this.watched.add(el);
  }
  unobserve(el: Element) {
    this.watched.delete(el);
  }
  disconnect() {
    this.watched.clear();
  }
  takeRecords() {
    return [];
  }
  /** The element is this much in view (0 to 1). */
  see(el: Element, ratio = 1) {
    const entry = { target: el, isIntersecting: ratio > 0, intersectionRatio: ratio, intersectionRect: { height: ratio * 400 } };
    this.report([entry as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

const root = document.documentElement;
const blocksOf = () => Array.from(page()!.querySelectorAll<HTMLElement>(':scope > .pt-block'));
const block = (name: string) => page()!.querySelector<HTMLElement>(`[data-block="${name}"]`)!;
const shown = () => blocksOf().filter((b) => b.classList.contains('pt-scene-on')).map((b) => b.dataset['block']);
const player = () => page()!.querySelector<HTMLElement>('.pt-player');
const button = (name: string) => player()!.querySelector<HTMLButtonElement>(`.pt-player-${name}`)!;
const story = (names: string[], more: Record<string, unknown> = {}) =>
  draw(names.map((n) => `<section data-block="${n}"><h2>${n}</h2><pt-drawing name="${n}"></pt-drawing><pt-figure value="30,758"></pt-figure></section>`).join(''), {
    look: { format: 'story' },
    ...more,
  });
const short = (names: string[], more: Record<string, unknown> = {}) =>
  draw(names.map((n) => `<section data-block="${n}"><h2>${n}</h2></section>`).join(''), { look: { format: 'short' }, ...more });

beforeEach(() => {
  listen();
  drawings.length = 0;
  Sight.all.length = 0;
});

afterEach(() => {
  send({ type: 'edit-mode', on: false });
  send({ type: 'select-mode', on: false });
  // A page of another format: whatever moved stops.
  draw('<section data-block="end"></section>');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a scrolling story', () => {
  it('shows every chapter at once where nothing can tell what is in view', () => {
    story(['s0-a', 's0-b']);
    expect(root.dataset['format']).toBe('story');
    expect(blocksOf().every((b) => b.classList.contains('pt-in'))).toBe(true);
    expect(root.classList.contains('pt-motion')).toBe(false);
  });

  it('brings a chapter in as it is scrolled to: its charts drawn again, its figures counted up', () => {
    vi.stubGlobal('IntersectionObserver', Sight);
    story(['s1-a', 's1-b']);
    const sight = Sight.all.at(-1)!;
    expect(root.classList.contains('pt-motion')).toBe(true);
    expect(blocksOf().some((b) => b.classList.contains('pt-in'))).toBe(false);
    expect(drawings).toEqual(['s1-a', 's1-b']);

    // Barely in view is not yet; a good part of it is.
    sight.see(block('s1-a'), 0.01);
    expect(block('s1-a').classList.contains('pt-in')).toBe(false);
    sight.see(block('s1-a'), 0.3);
    expect(block('s1-a').classList.contains('pt-in')).toBe(true);
    expect(block('s1-b').classList.contains('pt-in')).toBe(false);
    expect(drawings).toEqual(['s1-a', 's1-b', 's1-a']);
    expect(text(block('s1-a').querySelector('.kpi-value'))).toBe('0');
    expect(sight.watched.has(block('s1-a'))).toBe(false);

    // Editing, the page stops moving: every chapter shows and the figure has its value.
    send({ type: 'edit-mode', on: true });
    expect(root.classList.contains('pt-still')).toBe(true);
    expect(text(block('s1-a').querySelector('.kpi-value'))).toBe('30,758');
    send({ type: 'edit-mode', on: false });
    expect(root.classList.contains('pt-still')).toBe(false);

    // Drawn again (another filter, new data), a chapter seen is simply there; the others still wait.
    story(['s1-a', 's1-b']);
    expect(block('s1-a').classList.contains('pt-in')).toBe(true);
    expect(block('s1-b').classList.contains('pt-in')).toBe(false);
    // Chapters are remembered per tab.
    draw('<section data-block="s1-a" data-tab="other"><h2>A</h2></section>', { look: { format: 'story' }, tab: 'other' });
    expect(block('s1-a').classList.contains('pt-in')).toBe(false);
  });

  it('shows everything while the data is on its way, for less motion, and drawn for paper or a picture', () => {
    vi.stubGlobal('IntersectionObserver', Sight);
    story(['s2-a'], { skeleton: true });
    expect(block('s2-a').classList.contains('pt-in')).toBe(true);
    expect(root.classList.contains('pt-motion')).toBe(false);

    story(['s2-b'], { still: true });
    expect(root.classList.contains('pt-still')).toBe(true);
    story(['s2-b']);
    expect(root.classList.contains('pt-still')).toBe(false);

    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
    story(['s2-c']);
    expect(block('s2-c').classList.contains('pt-in')).toBe(true);
    expect(root.classList.contains('pt-motion')).toBe(false);
  });
});

describe('a short animated summary', () => {
  it('plays its scenes one after another, and the person pauses it, moves through it and plays it again', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    short(['m1-a', 'm1-b', 'm1-c']);
    expect(shown()).toEqual(['m1-a']);
    expect(text(player()!.querySelector('.pt-player-count'))).toBe('Scene 1 of 3');
    expect(button('previous').disabled).toBe(true);
    expect(button('play').getAttribute('aria-label')).toBe('Pause');
    expect(player()!.getAttribute('aria-label')).toBe('Animated summary');

    // Each short scene shows for four seconds, and the first line fills meanwhile.
    vi.advanceTimersByTime(2_000);
    expect(shown()).toEqual(['m1-a']);
    const first = player()!.querySelector<HTMLElement>('.pt-player-steps i')!;
    expect(Number(/scaleX\(([\d.]+)\)/.exec(first.style.transform)![1])).toBeGreaterThan(0.4);
    vi.advanceTimersByTime(2_100);
    expect(shown()).toEqual(['m1-b']);
    // Scenes that change by themselves are not read out.
    expect(player()!.querySelector('.pt-player-count')!.getAttribute('aria-live')).toBe('off');

    // Paused, it stays; the space bar or the button plays it on.
    key(document, { key: ' ' });
    expect(button('play').getAttribute('aria-label')).toBe('Play');
    vi.advanceTimersByTime(20_000);
    expect(shown()).toEqual(['m1-b']);
    click(button('play'));
    expect(button('play').getAttribute('aria-label')).toBe('Pause');

    // The buttons and the arrow keys move between scenes; a scene the person moved to is read out.
    click(button('next'));
    expect(shown()).toEqual(['m1-c']);
    expect(button('next').disabled).toBe(true);
    expect(player()!.querySelector('.pt-player-count')!.getAttribute('aria-live')).toBe('polite');
    key(document, { key: 'ArrowLeft' });
    expect(shown()).toEqual(['m1-b']);
    key(document, { key: 'ArrowRight' });
    expect(shown()).toEqual(['m1-c']);

    // At the end it stops on the last scene and offers to play it again.
    vi.advanceTimersByTime(4_100);
    expect(shown()).toEqual(['m1-c']);
    expect(button('play').getAttribute('aria-label')).toBe('Play again');
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m1-c']);
    click(button('play'));
    expect(shown()).toEqual(['m1-a']);
    expect(button('play').getAttribute('aria-label')).toBe('Pause');
  });

  it('keeps its place when drawn again, and opens paused on the scene the assistant changed', () => {
    short(['m2-a', 'm2-b', 'm2-c']);
    click(button('next'));
    expect(shown()).toEqual(['m2-b']);
    short(['m2-a', 'm2-b', 'm2-c']);
    expect(shown()).toEqual(['m2-b']);
    expect(text(player()!.querySelector('.pt-player-count'))).toBe('Scene 2 of 3');

    short(['m2-a', 'm2-b', 'm2-c'], { highlight: ['m2-c'] });
    expect(shown()).toEqual(['m2-c']);
    expect(button('play').getAttribute('aria-label')).toBe('Play');

    // Other scenes are another summary: it starts at the first.
    short(['m2-x', 'm2-y']);
    expect(shown()).toEqual(['m2-x']);
  });

  it('plays only while in view, and stands still while edited, selected or drawn for paper', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    vi.stubGlobal('IntersectionObserver', Sight);
    short(['m3-a', 'm3-b', 'm3-c']);
    const sight = Sight.all.at(-1)!;
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m3-a']);
    sight.see(page()!, 0.8);
    vi.advanceTimersByTime(4_100);
    expect(shown()).toEqual(['m3-b']);
    sight.see(page()!, 0.1);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m3-b']);
    sight.see(page()!, 0.8);

    send({ type: 'select-mode', on: true });
    expect(root.classList.contains('pt-still')).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m3-b']);
    // Arrow keys belong to the page while it is still.
    key(document, { key: 'ArrowRight' });
    expect(shown()).toEqual(['m3-b']);
    send({ type: 'select-mode', on: false });
    vi.advanceTimersByTime(4_100);
    expect(shown()).toEqual(['m3-c']);

    short(['m3-a', 'm3-b', 'm3-c'], { still: true });
    expect(root.classList.contains('pt-still')).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m3-c']);
  });

  it('waits for its data before it plays, and goes when the page is drawn in another format', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    short(['m4-a', 'm4-b'], { skeleton: true });
    expect(shown()).toEqual(['m4-a']);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['m4-a']);
    short(['m4-a', 'm4-b']);
    vi.advanceTimersByTime(4_100);
    expect(shown()).toEqual(['m4-b']);

    draw('<section data-block="m4-a"><h2>A</h2></section>', { look: { format: 'panel' } });
    expect(player()).toBeNull();
    key(document, { key: 'ArrowLeft' });
    expect(root.dataset['format']).toBe('panel');
  });

  it('draws a scene’s charts again as it comes in, but not the first scene’s, drawn a moment ago', () => {
    draw(
      ['m5-a', 'm5-b'].map((n) => `<section data-block="${n}"><h2>${n}</h2><pt-drawing name="${n}"></pt-drawing><pt-figure value="1,234"></pt-figure></section>`).join(''),
      { look: { format: 'short' } },
    );
    expect(drawings).toEqual(['m5-a', 'm5-b']);
    // Its figure counts up all the same.
    expect(text(block('m5-a').querySelector('.kpi-value'))).toBe('0');
    click(button('next'));
    expect(drawings).toEqual(['m5-a', 'm5-b', 'm5-b']);
    expect(text(block('m5-b').querySelector('.kpi-value'))).toBe('0');
  });

  it('gives each scene time to read its words and look at its figures and charts', () => {
    const scene = (html: string) => {
      const el = document.createElement('section');
      el.innerHTML = html;
      return el;
    };
    expect(sceneDuration(scene('<h2>Sales</h2>'))).toBe(4_000);
    const words = Array.from({ length: 20 }, () => 'word').join(' ');
    expect(sceneDuration(scene(`<p>${words}</p><div class="pt-component">${words} ${words}</div>`))).toBe(2_000 + 20 * 250 + 1_500);
    expect(sceneDuration(scene(`<p>${words} ${words} ${words}</p>`))).toBe(11_000);
    // What is only read out, and the block's description, are not on screen.
    expect(sceneDuration(scene(`<span class="pt-sr-only">${words}</span><details class="pt-note">${words}</details><h2>One</h2>`))).toBe(4_000);
  });
});

describe('figures that count up', () => {
  const figure = (value: string) => {
    const el = document.createElement('div');
    el.textContent = value;
    return el;
  };

  it('count from zero to the value, written as the page writes it', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    const euros = figure('470.971,75 €');
    countUp(euros, 'es-ES');
    expect(euros.textContent).toBe('0,00 €');
    vi.advanceTimersByTime(450);
    const middle = euros.textContent!;
    expect(middle).toMatch(/^[\d.]+,\d\d €$/);
    expect(middle).not.toBe('470.971,75 €');
    vi.advanceTimersByTime(600);
    expect(euros.textContent).toBe('470.971,75 €');

    const share = figure('73.1%');
    countUp(share, 'en-US');
    expect(share.textContent).toBe('0.0%');
    vi.advanceTimersByTime(1_000);
    expect(share.textContent).toBe('73.1%');
  });

  it('leave alone what is not one figure written so: dates, years, two numbers, below zero, markup', () => {
    for (const value of ['2026', '1 Nov 2026', '3 of 5', '-5', '−12 %', 'none', '1,2,3']) {
      const el = figure(value);
      countUp(el, 'en-US');
      expect(el.textContent).toBe(value);
    }
    const marked = document.createElement('div');
    marked.innerHTML = '<b>12</b>';
    countUp(marked, 'en-US');
    expect(marked.innerHTML).toBe('<b>12</b>');
  });
});
