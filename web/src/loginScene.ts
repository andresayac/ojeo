/**
 * The sign-in pages' scene: a bar chart drawn in small squares that moves slowly
 * like a live series, an accent trend line over it, an axis under it, and a few
 * loose squares above that come and go. Decorative: its canvas is aria-hidden
 * and says nothing a person needs.
 *
 * How it works. The squares sit on a grid whose pitch follows the canvas's size
 * (its longer side / 84, from 9 to 14 CSS px), each 62% of the pitch, on device
 * pixels so their edges stay sharp. Bars are two squares wide with a gap of one;
 * their heights and the line's come from smooth noise that slides left with the
 * wall clock, so the chart flows like a series and is the same chart when one
 * sign-in page replaces another. The first time in a browser session the bars
 * rise from the axis and the line fades in.
 *
 * What it costs: at most 30 frames a second, the pixel ratio capped at 2, nothing
 * drawn while the canvas is off screen or the page hidden. With reduced motion,
 * one still frame. The colors are the canvas's CSS `color` (the squares) and its
 * `--accent` (the line), read on every frame, so a theme change shows at once.
 */

const FRAME_MS = 1000 / 30;
const MAX_RATIO = 2;
// The pitch: the canvas's longer side / ROWS, within these bounds (CSS pixels).
const ROWS = 84;
const MIN_PITCH = 9;
const MAX_PITCH = 14;
const SQUARE = 0.62;

// Bars: BAR squares wide, GAP between; heights from LOW to LOW + RANGE of the rows.
const BAR = 2;
const GAP = 1;
const LOW = 0.1;
const RANGE = 0.34;
// The line, over the bars: from LINE_LOW to LINE_LOW + LINE_RANGE of the rows.
const LINE_LOW = 0.3;
const LINE_RANGE = 0.3;
// How fast the series moves left, in bars a second.
const SPEED = 0.32;

// Alpha: the axis, a bar's body (from its foot to under its top), its top square, the loose squares.
const AXIS = 0.16;
const BODY_FROM = 0.07;
const BODY_TO = 0.17;
const TOP = 0.38;
const LOOSE = 0.13;
// Loose squares: about this share of the squares above the bars, each drawn again every 1.2 to 3.2 s.
const LOOSE_CHANCE = 0.016;
const PERIOD_MIN = 1.2;
const PERIOD_SPREAD = 2;
const CHANGE = 0.3;

// The first time: each bar rises in GROW seconds, one STAGGER after the bar before it.
const GROW = 1.1;
const STAGGER = 0.022;
const SEEN = 'login-scene-seen';
// The still frame's moment, for reduced motion.
const STILL_AT = 41;

/** A hash of three integers, in [0, 1). */
function hash(x: number, y: number, z: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x2f2c8a6b);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth noise along one axis, in [0, 1]. */
function noise(x: number, seed: number): number {
  const x0 = Math.floor(x);
  const f = x - x0;
  const s = f * f * (3 - 2 * f);
  const a = hash(x0, 0, seed);
  return a + (hash(x0 + 1, 0, seed) - a) * s;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOut = (v: number) => 1 - (1 - v) ** 3;

/** A bar's height at `t`, from 0 to 1: a wide swell and a finer ripple, stretched a little. */
function barValue(bar: number, t: number): number {
  const x = bar + t * SPEED;
  return clamp01((noise(x / 6, 11) * 0.65 + noise(x / 2.2, 23) * 0.35 - 0.5) * 1.6 + 0.5);
}

/** The line's height over a column at `t`, from 0 to 1: smoother than the bars. */
function lineValue(column: number, t: number): number {
  const x = column / (BAR + GAP) + t * SPEED;
  return noise(x / 9, 37) * 0.7 + noise(x / 4, 41) * 0.3;
}

function seenThisSession(): boolean {
  try {
    return sessionStorage.getItem(SEEN) === '1';
  } catch {
    return true;
  }
}

function markSeen() {
  try {
    sessionStorage.setItem(SEEN, '1');
  } catch {
    // The scene only rises again next time.
  }
}

/** Starts the scene on `canvas`; returns what stops it. */
export function mountLoginScene(canvas: HTMLCanvasElement): () => void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => undefined;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const started = performance.now();
  let intro = !seenThisSession() && !still.matches;
  let visible = true;
  let frame = 0;
  let last = 0;

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_RATIO);
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
  };

  const draw = (now: number) => {
    resize();
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_RATIO);
    const pitchCss = Math.min(MAX_PITCH, Math.max(MIN_PITCH, Math.max(width, height) / ratio / ROWS));
    const pitch = Math.max(2, Math.round(pitchCss * ratio));
    const size = Math.max(1, Math.round(pitch * SQUARE));
    const cols = Math.ceil(width / pitch);
    const rows = Math.ceil(height / pitch);
    const t = still.matches ? STILL_AT : (Date.now() / 1000) % 1_000_000;
    const since = (now - started) / 1000;
    const style = getComputedStyle(canvas);
    const ink = style.color;
    const accent = style.getPropertyValue('--accent').trim() || ink;
    const square = (col: number, row: number) => ctx.fillRect(col * pitch, row * pitch, size, size);

    // The axis, along the last row; the bars stand on the row above it.
    const axis = rows - 1;
    ctx.fillStyle = ink;
    ctx.globalAlpha = AXIS;
    for (let c = 0; c < cols; c++) square(c, axis);

    const tops: number[] = new Array<number>(cols).fill(axis);
    for (let c = 0; c < cols; c++) {
      const group = Math.floor(c / (BAR + GAP));
      if (c % (BAR + GAP) >= BAR) continue;
      const grow = intro ? easeOut(clamp01((since - group * STAGGER) / GROW)) : 1;
      const h = Math.round((rows - 1) * (LOW + RANGE * barValue(group, t)) * grow);
      for (let k = 0; k < h; k++) {
        const row = axis - 1 - k;
        ctx.globalAlpha = k === h - 1 ? TOP : BODY_FROM + (BODY_TO - BODY_FROM) * (k / Math.max(1, h - 1));
        square(c, row);
      }
      tops[c] = axis - h;
    }

    // Loose squares above the bars, each fading from one state to the next.
    const loose = intro ? clamp01((since - 0.8) / 0.6) : 1;
    if (loose > 0) {
      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < tops[c]! - 1; r++) {
          const period = PERIOD_MIN + PERIOD_SPREAD * hash(c, r, 5);
          const at = (t + hash(c, r, 6) * period) / period;
          const n = Math.floor(at);
          const on = hash(c, r, n) < LOOSE_CHANCE ? 1 : 0;
          const before = hash(c, r, n - 1) < LOOSE_CHANCE ? 1 : 0;
          if (!on && !before) continue;
          const mix = Math.min(1, ((at - n) * period) / CHANGE);
          const a = before + (on - before) * mix;
          if (a <= 0) continue;
          ctx.globalAlpha = LOOSE * a * loose;
          square(c, r);
        }
      }
    }

    // The trend line, in the accent, joined from one column to the next.
    const line = intro ? clamp01((since - 0.5) / 0.6) : 1;
    if (line > 0) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.9 * line;
      let previous = -1;
      for (let c = 0; c < cols; c++) {
        const row: number = axis - 1 - Math.round((rows - 1) * (LINE_LOW + LINE_RANGE * lineValue(c, t)));
        // A steep step is joined with the squares between the two rows, in this column.
        if (previous >= 0 && Math.abs(row - previous) > 1) {
          const step = row > previous ? 1 : -1;
          for (let r: number = previous + step; r !== row; r += step) square(c, r);
        }
        square(c, row);
        previous = row;
      }
    }
    ctx.globalAlpha = 1;

    if (intro && since > GROW + cols * STAGGER + 1.4) {
      intro = false;
      markSeen();
    }
  };

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    if (!visible || now - last < FRAME_MS) return;
    last = now;
    draw(now);
  };

  const io = new IntersectionObserver((entries) => {
    visible = entries.some((e) => e.isIntersecting);
  });
  io.observe(canvas);

  // With reduced motion: one frame, drawn again only when the size or the theme changes.
  const ro = new ResizeObserver(() => still.matches && draw(performance.now()));
  ro.observe(canvas);
  const themes = new MutationObserver(() => still.matches && draw(performance.now()));
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  const onMotion = () => {
    cancelAnimationFrame(frame);
    if (still.matches) draw(performance.now());
    else frame = requestAnimationFrame(tick);
  };
  still.addEventListener('change', onMotion);
  onMotion();

  return () => {
    cancelAnimationFrame(frame);
    io.disconnect();
    ro.disconnect();
    themes.disconnect();
    still.removeEventListener('change', onMotion);
  };
}
