/**
 * Runs inside the sandboxed dashboard frame (opaque origin, no network).
 * The parent page sends {type:'render', html, data, filters, theme, locale};
 * this script turns the template into DOM and asks plugin components to draw.
 */
import '@fontsource-variable/inter';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import './frame.css';
import {
  BINDING,
  EACH,
  WIDTHS,
  aggregate,
  compare,
  formatValue,
  isFormat,
  parseBinding,
  parseCondition,
  type Format,
} from '../../src/shared/template.js';

type Column = { name: string; type: string };
type SourcePayload = { columns: Column[]; rows: unknown[][]; truncated: boolean } | { error: string };
type DateRange = { from: string; to: string; preset: string };

interface RenderMessage {
  type: 'render';
  html: string;
  data: Record<string, SourcePayload>;
  filters: Record<string, DateRange>;
  theme: 'light' | 'dark';
  locale: string;
}

export interface Table {
  columns: Column[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  error?: string;
}

export interface Theme {
  mode: 'light' | 'dark';
  color: Record<'ink' | 'muted' | 'line' | 'surface' | 'sunken' | 'accent' | 'accentSoft' | 'good' | 'bad' | 'warn' | 'bg', string>;
  /** Categorical palette, in order. Validated for color vision deficiency in both modes. */
  series: string[];
  font: string;
}

/** What a component receives. It may read its attributes and its data, and draw inside `el`. */
export interface ComponentContext {
  el: HTMLElement;
  attr(name: string): string | undefined;
  number(name: string, fallback: number): number;
  bool(name: string, fallback: boolean): boolean;
  list(name: string): string[];
  /** The data source named by an attribute (default "data"). */
  data(attribute?: string): Table | undefined;
  /** Evaluates a condition such as "leads == 0" against one row of data. */
  test(condition: string, row: Record<string, unknown>): boolean;
  format(value: unknown, format?: string): string;
  theme: Theme;
  locale: string;
  /** Shared libraries the frame provides. */
  libs: { echarts?: unknown };
  onResize(callback: () => void): void;
  showError(message: string): void;
}

export interface ComponentImpl {
  /** Draws the component. May return a cleanup function. */
  render(ctx: ComponentContext): void | (() => void);
}

declare global {
  interface Window {
    platform: { version: number; defineComponent(tag: string, impl: ComponentImpl): void };
    echarts?: unknown;
  }
}

const PALETTE = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};

const ALLOWED_TAGS = new Set([
  'section', 'div', 'span', 'p', 'h2', 'h3', 'h4', 'strong', 'em', 'b', 'i', 'small', 'br', 'hr', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'figure', 'figcaption', 'blockquote', 'code',
  'header', 'footer', 'article', 'details', 'summary', 'sup', 'sub', 'mark',
]);
const TEMPLATE_ATTRS = new Set(['data-each', 'data-if', 'data-when', 'data-when-style', 'data-block', 'data-width']);

const registry = new Map<string, ComponentImpl>();
window.platform = {
  version: 1,
  defineComponent(tag, impl) {
    if (/^pt-[a-z][a-z0-9-]*$/.test(tag) && impl && typeof impl.render === 'function') registry.set(tag, impl);
  },
};

let tables = new Map<string, Table>();
let filters: Record<string, DateRange> = {};
let locale = 'en-US';
let cleanups: (() => void)[] = [];

type Scope = Map<string, Record<string, unknown>>;

function lookup(path: string[], scope: Scope, agg?: string): unknown {
  const [head, ...rest] = path;
  if (!head) return undefined;
  if (head === 'filters') {
    const f = filters[rest[0] ?? ''];
    return f ? (f as unknown as Record<string, unknown>)[rest[1] ?? ''] : undefined;
  }
  const row = scope.get(head);
  if (row) return row[rest[0] ?? ''];
  const table = tables.get(head);
  if (!table || table.error) return undefined;
  const column = rest[0] ?? '';
  if (agg) return aggregate(table.rows.map((r) => r[column]), agg as Parameters<typeof aggregate>[1]);
  return table.rows[0]?.[column];
}

/** Replaces bindings with formatted values. Raw mode keeps plain values (for styles). */
function fill(text: string, scope: Scope, raw = false): string {
  BINDING.lastIndex = 0;
  return text.replace(BINDING, (_all, expr: string, pipes: string) => {
    const b = parseBinding(expr, pipes);
    if (typeof b === 'string') return '';
    const value = lookup(b.path, scope, b.aggregate);
    if (raw && !b.format) return value === null || value === undefined ? '0' : String(value);
    return formatValue(value, b.format, locale);
  });
}

function test(condition: string | null, scope: Scope): boolean {
  if (condition === null) return true;
  const c = parseCondition(condition);
  if (!c) return false;
  const right = c.right.kind === 'path' ? lookup(c.right.value, scope) : c.right.value;
  return compare(lookup(c.left, scope), c.op, right);
}

const pending: HTMLElement[] = [];

function renderNode(node: Node, scope: Scope): Node[] {
  if (node.nodeType === Node.TEXT_NODE) return [document.createTextNode(fill(node.nodeValue ?? '', scope))];
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const src = node as Element;
  const each = src.getAttribute('data-each');
  if (each) {
    const m = EACH.exec(each);
    const table = m ? tables.get(m[2]!) : undefined;
    if (!m || !table || table.error) return [];
    return table.rows.flatMap((row) => renderElement(src, new Map(scope).set(m[1]!, row)));
  }
  return renderElement(src, scope);
}

function renderElement(src: Element, scope: Scope): Node[] {
  if (!test(src.getAttribute('data-if'), scope)) return [];
  const tag = src.tagName.toLowerCase();
  const isComponent = tag.startsWith('pt-');
  if (!isComponent && !ALLOWED_TAGS.has(tag)) return [];
  const el = document.createElement(tag);
  let style = '';
  for (const attr of Array.from(src.attributes)) {
    const name = attr.name.toLowerCase();
    if (TEMPLATE_ATTRS.has(name) || name.startsWith('on')) continue;
    if (name === 'style') style = fill(attr.value, scope, true);
    else el.setAttribute(name, fill(attr.value, scope));
  }
  const when = src.getAttribute('data-when');
  if (when !== null && test(when, scope)) {
    const extra = fill(src.getAttribute('data-when-style') ?? '', scope, true);
    style = style ? `${style.replace(/;\s*$/, '')}; ${extra}` : extra;
  }
  if (style) el.setAttribute('style', style);
  if (isComponent) {
    pending.push(el);
    return [el];
  }
  for (const child of Array.from(src.childNodes)) for (const n of renderNode(child, scope)) el.appendChild(n);
  return [el];
}

function readTheme(mode: 'light' | 'dark'): Theme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    mode,
    color: {
      bg: v('--bg'),
      ink: v('--ink'),
      muted: v('--muted'),
      line: v('--line'),
      surface: v('--surface'),
      sunken: v('--sunken'),
      accent: v('--accent'),
      accentSoft: v('--accent-soft'),
      good: v('--good'),
      bad: v('--bad'),
      warn: v('--warn'),
    },
    series: PALETTE[mode],
    font: v('--font'),
  };
}

function errorBox(el: HTMLElement, message: string) {
  el.textContent = '';
  const box = document.createElement('div');
  box.className = 'pt-error';
  box.textContent = message;
  el.appendChild(box);
}

function drawComponent(el: HTMLElement, theme: Theme) {
  const tag = el.tagName.toLowerCase();
  const impl = registry.get(tag);
  if (!impl) {
    errorBox(el, `The component <${tag}> is not available.`);
    return;
  }
  const dataName = (attribute = 'data') => el.getAttribute(attribute) ?? undefined;
  const ctx: ComponentContext = {
    el,
    attr: (name) => el.getAttribute(name) ?? undefined,
    number: (name, fallback) => {
      const n = Number(el.getAttribute(name));
      return el.hasAttribute(name) && Number.isFinite(n) ? n : fallback;
    },
    bool: (name, fallback) => {
      if (!el.hasAttribute(name)) return fallback;
      const value = el.getAttribute(name);
      return value === '' || value === 'true';
    },
    list: (name) =>
      (el.getAttribute(name) ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    data: (attribute) => {
      const name = dataName(attribute);
      return name ? tables.get(name) : undefined;
    },
    format: (value, format) => formatValue(value, format && isFormat(format) ? (format as Format) : undefined, locale),
    test: (condition, row) => {
      const c = parseCondition(condition);
      if (!c) return false;
      const right = c.right.kind === 'path' ? row[c.right.value[0] ?? ''] : c.right.value;
      return compare(row[c.left[0] ?? ''], c.op, right);
    },
    theme,
    locale,
    libs: { echarts: window.echarts },
    onResize: (callback) => {
      const ro = new ResizeObserver(() => callback());
      ro.observe(el);
      cleanups.push(() => ro.disconnect());
    },
    showError: (message) => errorBox(el, message),
  };
  const source = ctx.data();
  if (source?.error) {
    errorBox(el, source.error);
    return;
  }
  try {
    const cleanup = impl.render(ctx);
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  } catch (err) {
    errorBox(el, `This component failed to draw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function toTable(payload: SourcePayload): Table {
  if ('error' in payload) return { columns: [], rows: [], truncated: false, error: payload.error };
  const names = payload.columns.map((c) => c.name);
  return {
    columns: payload.columns,
    truncated: payload.truncated,
    rows: payload.rows.map((row) => Object.fromEntries(names.map((n, i) => [n, row[i]]))),
  };
}

function render(msg: RenderMessage) {
  for (const fn of cleanups) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  cleanups = [];
  pending.length = 0;
  locale = msg.locale || 'en-US';
  filters = msg.filters ?? {};
  tables = new Map(Object.entries(msg.data ?? {}).map(([k, v]) => [k, toTable(v)]));
  document.documentElement.dataset['theme'] = msg.theme === 'dark' ? 'dark' : 'light';

  const template = new DOMParser().parseFromString(`<body>${msg.html}</body>`, 'text/html').body;
  const page = document.createElement('main');
  page.className = 'pt-page';
  for (const node of Array.from(template.children)) {
    const block = node.getAttribute('data-block');
    if (node.tagName.toLowerCase() !== 'section' || block === null) continue;
    const width = node.getAttribute('data-width');
    for (const rendered of renderElement(node, new Map())) {
      const el = rendered as HTMLElement;
      el.classList.add('pt-block');
      el.setAttribute('data-block', block);
      el.setAttribute('data-width', width && width in WIDTHS ? width : 'full');
      page.appendChild(el);
    }
  }
  document.body.replaceChildren(page);
  const theme = readTheme(msg.theme === 'dark' ? 'dark' : 'light');
  for (const el of pending) drawComponent(el, theme);
  reportHeight();
}

let lastHeight = 0;
function reportHeight() {
  const height = Math.ceil(document.documentElement.scrollHeight);
  if (height !== lastHeight) {
    lastHeight = height;
    window.parent.postMessage({ type: 'height', height }, '*');
  }
}

new ResizeObserver(() => reportHeight()).observe(document.documentElement);

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  const msg = event.data as RenderMessage | undefined;
  if (!msg || msg.type !== 'render' || typeof msg.html !== 'string') return;
  try {
    render(msg);
    window.parent.postMessage({ type: 'rendered' }, '*');
  } catch (err) {
    window.parent.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) }, '*');
  }
});

window.addEventListener('DOMContentLoaded', () => window.parent.postMessage({ type: 'ready' }, '*'));
