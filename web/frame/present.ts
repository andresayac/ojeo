/**
 * The formats that move.
 *
 * A scrolling story: each block is a chapter that comes in as it is scrolled
 * to, its charts drawn and its figures counted up as it arrives. A chapter seen
 * once stays: drawn again (other filters, new data) it is simply there.
 *
 * A short animated summary: each block is a scene of one stage, and the scenes
 * play one after another by themselves, each for as long as it takes to read.
 * People pause it, go to the scene before or after (buttons, arrow keys, a
 * swipe), and play it again at the end. It only plays while it is in view.
 *
 * Both are still (everything at once, nothing moving) while the page is edited
 * or selected, on paper and in pictures. For whoever asked the system for less
 * motion the story is simply there, and the summary changes scene without
 * animating.
 */

export type MovingFormat = 'story' | 'short';

export interface PresentHooks {
  /**
   * Plays a block's entrance: its charts drawn again (they animate as they draw), its figures counted up.
   * Fresh: its charts were drawn a moment ago and are animating already.
   */
  enter(block: HTMLElement, fresh?: boolean): void;
  t(key: string, vars?: Record<string, string | number>): string;
}

export interface PresentOptions {
  /** Everything at once, nothing moving. */
  still: boolean;
  /** The data is on its way: the page shows placeholders and nothing plays yet. */
  waiting: boolean;
  /** Blocks the assistant just changed: the summary opens on the first of them, paused. */
  highlight: readonly string[];
  /** The tab on screen: chapters seen are remembered per tab. */
  tab: string;
}

export interface Presenter {
  setStill(still: boolean): void;
  stop(): void;
}

const lessMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function present(format: MovingFormat, page: HTMLElement, blocks: HTMLElement[], hooks: PresentHooks, options: PresentOptions): Presenter | null {
  if (!blocks.length) return null;
  const key = (b: HTMLElement) => `${options.tab}\n${b.getAttribute('data-block') ?? ''}`;
  return format === 'story' ? story(blocks, hooks, options, key) : short(page, blocks, hooks, options, key);
}

// ---- scrolling story -------------------------------------------------------------

/** Chapters already seen, by tab and name. */
const seen = new Set<string>();

function story(blocks: HTMLElement[], hooks: PresentHooks, options: PresentOptions, key: (b: HTMLElement) => string): Presenter {
  const root = document.documentElement;
  let still = options.still;
  // Placeholders, or no way to know what is in view: every chapter is there.
  const observer =
    !options.waiting && typeof IntersectionObserver === 'function' && !lessMotion()
      ? new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              // A chapter taller than the window never shows much of itself: a good part of the window is enough.
              if (e.isIntersecting && (e.intersectionRatio >= 0.15 || e.intersectionRect.height >= 160)) reveal(e.target as HTMLElement);
            }
          },
          { threshold: [0, 0.02, 0.05, 0.1, 0.15] },
        )
      : null;

  function reveal(block: HTMLElement) {
    observer?.unobserve(block);
    if (block.classList.contains('pt-in')) return;
    block.classList.add('pt-in');
    seen.add(key(block));
    if (!still) hooks.enter(block);
  }

  for (const block of blocks) {
    if (!observer || seen.has(key(block))) block.classList.add('pt-in');
    else observer.observe(block);
  }
  // Chapters wait out of sight only while something will bring them in.
  root.classList.toggle('pt-motion', observer !== null);
  return {
    setStill(on) {
      still = on;
    },
    stop() {
      observer?.disconnect();
      root.classList.remove('pt-motion');
    },
  };
}

// ---- short animated summary ------------------------------------------------------

/** Where the summary was, so drawing it again (other filters, new data) does not start it over. */
let lastShort: { names: string; index: number; paused: boolean } | null = null;

/** How long a scene shows: enough to read its words and look at its figures and charts. */
export function sceneDuration(block: HTMLElement): number {
  let words = 0;
  let parts = 0;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      words += (node.nodeValue ?? '').split(/\s+/).filter(Boolean).length;
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.classList.contains('pt-sr-only') || node.classList.contains('pt-note')) return;
    if (node.classList.contains('pt-component')) {
      // A figure is read at a glance; a chart or a table takes a moment. Their own texts (axis labels) are not read through.
      parts += /^pt-(?:kpi|sparkline)$/.test(node.tagName.toLowerCase()) ? 700 : 1500;
      return;
    }
    for (const child of Array.from(node.childNodes)) walk(child);
  };
  walk(block);
  return Math.round(Math.min(11_000, Math.max(4_000, 2_000 + words * 250 + parts)));
}

const SVG = 'http://www.w3.org/2000/svg';
const ICONS: Record<'previous' | 'next' | 'play' | 'pause' | 'replay', { d: string; fill?: boolean }> = {
  previous: { d: 'M15 18l-6-6 6-6' },
  next: { d: 'M9 18l6-6-6-6' },
  play: { d: 'M8 5.5v13l10.5-6.5z', fill: true },
  pause: { d: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z', fill: true },
  replay: { d: 'M3 12a9 9 0 1 0 2.64-6.36L3 8.3M3 3.5v4.8h4.8' },
};

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name].d);
  if (ICONS[name].fill) svg.classList.add('pt-icon-fill');
  svg.appendChild(path);
  return svg;
}

function short(page: HTMLElement, scenes: HTMLElement[], hooks: PresentHooks, options: PresentOptions, key: (b: HTMLElement) => string): Presenter {
  const total = scenes.length;
  const names = scenes.map(key).join('\n');
  const animate = !lessMotion();
  const again = lastShort?.names === names ? lastShort : null;
  let index = again ? Math.min(again.index, total - 1) : 0;
  let paused = again ? again.paused : false;
  // What the assistant just changed is shown at once, and stays until the person plays on.
  const changed = scenes.findIndex((s) => options.highlight.includes(s.getAttribute('data-block') ?? ''));
  if (changed >= 0) {
    index = changed;
    paused = true;
  }
  let ended = false;
  let still = options.still;
  let inView = typeof IntersectionObserver !== 'function';
  let elapsed = 0;
  let last = 0;
  let frame = 0;
  const durations = scenes.map(sceneDuration);

  const player = document.createElement('div');
  player.className = 'pt-player';
  const steps = document.createElement('div');
  steps.className = 'pt-player-steps';
  steps.setAttribute('aria-hidden', 'true');
  const fills = scenes.map(() => {
    const step = document.createElement('span');
    const fill = document.createElement('i');
    step.appendChild(fill);
    steps.appendChild(step);
    return fill;
  });
  const button = (cls: string, name: keyof typeof ICONS, label: string, onClick: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.appendChild(icon(name));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  };
  const previous = button('pt-player-previous', 'previous', hooks.t('short.previous'), () => go(index - 1));
  const play = button('pt-player-play', 'pause', hooks.t('short.pause'), toggle);
  const next = button('pt-player-next', 'next', hooks.t('short.next'), () => go(index + 1));
  const count = document.createElement('span');
  count.className = 'pt-player-count';
  const bar = document.createElement('div');
  bar.className = 'pt-player-bar';
  bar.append(previous, play, next, count);
  player.append(steps, bar);
  player.setAttribute('role', 'group');
  player.setAttribute('aria-label', hooks.t('short.label'));
  page.appendChild(player);

  const remember = () => {
    lastShort = { names, index, paused };
  };
  const running = () => !paused && !ended && !still && !options.waiting && inView && document.visibilityState !== 'hidden';

  function update() {
    const state = ended ? 'replay' : paused ? 'play' : 'pause';
    const label = hooks.t(`short.${state}`);
    if (play.dataset['state'] !== state) {
      play.dataset['state'] = state;
      play.replaceChildren(icon(state));
      play.setAttribute('aria-label', label);
      play.title = label;
    }
    if (running()) {
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    } else if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  function tick(now: number) {
    frame = 0;
    elapsed += Math.max(0, now - last);
    last = now;
    const duration = durations[index]!;
    fills[index]!.style.transform = `scaleX(${Math.min(1, elapsed / duration)})`;
    if (elapsed >= duration) {
      if (index < total - 1) show(index + 1, false);
      else {
        ended = true;
        update();
      }
      return;
    }
    frame = requestAnimationFrame(tick);
  }

  function show(i: number, byPerson: boolean, fresh = false) {
    index = Math.max(0, Math.min(total - 1, i));
    elapsed = 0;
    scenes.forEach((s, j) => s.classList.toggle('pt-scene-on', j === index));
    fills.forEach((f, j) => (f.style.transform = `scaleX(${j < index || (ended && j === index) ? 1 : 0})`));
    count.textContent = hooks.t('short.scene', { n: index + 1, total });
    // A scene the person moved to is read out; scenes that change by themselves are not, every few seconds.
    count.setAttribute('aria-live', byPerson ? 'polite' : 'off');
    previous.disabled = index === 0;
    next.disabled = index === total - 1;
    remember();
    if (!still && !options.waiting && animate) hooks.enter(scenes[index]!, fresh);
    update();
  }

  function go(i: number) {
    if (i < 0 || i >= total) return;
    ended = false;
    show(i, true);
  }

  function toggle() {
    if (ended) {
      ended = false;
      paused = false;
      show(0, true);
      return;
    }
    paused = !paused;
    remember();
    update();
  }

  const onKey = (e: KeyboardEvent) => {
    if (still || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('input, select, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]')) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(index + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(index - 1);
    } else if (e.key === 'k' || (e.key === ' ' && !target?.closest('button, a, summary, [role="button"]'))) {
      // Space on a button presses the button; k always plays or pauses, as in video players.
      e.preventDefault();
      toggle();
    }
  };

  // On a touch screen a swipe across goes to the next or previous scene.
  let swipe: { x: number; y: number } | null = null;
  const onDown = (e: PointerEvent) => {
    swipe = !still && e.pointerType === 'touch' && !(e.target instanceof Element && e.target.closest('.pt-player')) ? { x: e.clientX, y: e.clientY } : null;
  };
  const onUp = (e: PointerEvent) => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) > 50 && Math.abs(dy) < 40) go(dx < 0 ? index + 1 : index - 1);
  };
  const onCancel = () => (swipe = null);
  const onVisibility = () => update();

  document.addEventListener('keydown', onKey);
  page.addEventListener('pointerdown', onDown);
  page.addEventListener('pointerup', onUp);
  page.addEventListener('pointercancel', onCancel);
  document.addEventListener('visibilitychange', onVisibility);
  // It plays only while most of it is in view: out of view it waits where it was.
  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          (entries) => {
            const e = entries[entries.length - 1];
            if (!e) return;
            inView = e.isIntersecting && e.intersectionRatio >= 0.3;
            update();
          },
          { threshold: [0, 0.3, 0.6] },
        )
      : null;
  observer?.observe(page);

  show(index, false, true);

  return {
    setStill(on) {
      if (still === on) return;
      still = on;
      // Back from editing or paper, the scene starts again with its entrance.
      if (!on) show(index, false);
      else update();
    },
    stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      observer?.disconnect();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVisibility);
      player.remove();
    },
  };
}

// ---- figures that count up -------------------------------------------------------

/** Figures counting up: each one finishes at once when the page stops moving or is drawn again. */
const counting = new Set<() => void>();

export function finishCounting() {
  for (const finish of Array.from(counting)) finish();
}

/** The separators of a locale's numbers. */
function separators(locale: string): { group: string; decimal: string } {
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
    return { group: parts.find((p) => p.type === 'group')?.value ?? ',', decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.' };
  } catch {
    return { group: ',', decimal: '.' };
  }
}

/**
 * A figure counts up from zero to its value, written as the page writes it
 * (its separators, decimals, currency or unit around it). Only a figure that
 * is plain text with one number in it, and that this locale writes exactly so,
 * counts: anything else (a date, two numbers, a year) is left as it is.
 */
export function countUp(el: HTMLElement, locale: string, ms = 900) {
  const node = el.firstChild;
  if (el.childNodes.length !== 1 || !node || node.nodeType !== Node.TEXT_NODE) return;
  const original = node.nodeValue ?? '';
  const m = /^(\D*?)(\d[\d.,   ' ]*\d|\d)(\D*)$/.exec(original);
  if (!m) return;
  const [, before = '', digits = '', after = ''] = m;
  // Below zero it would count through "-0"; that is not worth it.
  if (/[-−]\s*$/.test(before)) return;
  const { group, decimal } = separators(locale);
  const cut = digits.lastIndexOf(decimal);
  const whole = (cut >= 0 ? digits.slice(0, cut) : digits).split(group).join('');
  const fraction = cut >= 0 ? digits.slice(cut + 1) : '';
  if (!/^\d+$/.test(whole) || (fraction && !/^\d+$/.test(fraction))) return;
  const target = Number(`${whole}.${fraction || '0'}`);
  // A year on its own is not a quantity.
  if (!fraction && !before.trim() && !after.trim() && /^(?:19|20)\d\d$/.test(digits)) return;
  let format: Intl.NumberFormat;
  try {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: fraction.length,
      maximumFractionDigits: fraction.length,
      ...(digits.includes(group) ? {} : { useGrouping: false }),
    });
  } catch {
    return;
  }
  if (!Number.isFinite(target) || target <= 0 || format.format(target) !== digits) return;
  const text = node as Text;
  const start = performance.now();
  let frame = 0;
  const finish = () => {
    cancelAnimationFrame(frame);
    text.nodeValue = original;
    counting.delete(finish);
  };
  const step = (now: number) => {
    const p = Math.min(1, (now - start) / ms);
    if (p >= 1) return finish();
    text.nodeValue = before + format.format(target * (1 - Math.pow(1 - p, 3))) + after;
    frame = requestAnimationFrame(step);
  };
  text.nodeValue = before + format.format(0) + after;
  counting.add(finish);
  frame = requestAnimationFrame(step);
}
