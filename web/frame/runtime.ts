/**
 * Runs inside the sandboxed dashboard frame (opaque origin, no network).
 * The parent page sends {type:'render', html, data, filters, theme, locale, tab};
 * this script turns the template into DOM and asks plugin components to draw.
 * The frame can only ask the parent for two things: open a detail list
 * ({type:'drill'}) and download a data source ({type:'download'}).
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
type DateRange = { from: string; to: string; preset: string; previous_from: string; previous_to: string };

interface RenderMessage {
  type: 'render';
  html: string;
  data: Record<string, SourcePayload>;
  filters: Record<string, DateRange>;
  theme: 'light' | 'dark';
  locale: string;
  /** Active tab, when the page has tabs: only its blocks are drawn. */
  tab?: string;
  /** Blocks the assistant just changed: they are marked so people see what moved. */
  highlight?: string[];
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
  /** Opens a detail list declared in the page's "drill", with values for its inputs. */
  drill(name: string, inputs?: Record<string, unknown>, title?: string): void;
  /** Asks the platform to download a data source of the page as CSV. */
  download(source: string): void;
  /** Interface text in the page's language. Plugins pass a fallback for keys the platform does not know. */
  t(key: string, vars?: Record<string, string | number>, fallback?: string): string;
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
const TEMPLATE_ATTRS = new Set(['data-each', 'data-if', 'data-when', 'data-when-style', 'data-block', 'data-width', 'data-tab']);

/** Text of the components' own controls, by language. */
const MESSAGES: Record<string, Record<string, string>> = {
  en: {
    'data.empty': 'No data for this selection.',
    'block.changed': 'Changed by the assistant',
    'data.truncated': 'Showing the first {n} rows; the data source returned more.',
    'table.search': 'Search',
    'table.searchLabel': 'Search the table',
    'table.noMatch': 'No rows match the search.',
    'table.showAll': 'Show all {n} rows',
    'table.download': 'Download CSV',
    'table.total': 'Total ({n} rows)',
    'tree.expandAll': 'Expand all',
    'tree.collapseAll': 'Collapse all',
    'tree.expand': 'Expand {label}',
    'tree.collapse': 'Collapse {label}',
    'tree.level': 'Level',
    'tree.value': 'Value',
    'tree.pctTotal': '% of total',
    'tree.pctParent': '% of parent',
    'chart.unavailable': 'Charts are not available in this frame.',
    'chart.other': 'Other',
    'kpi.previous': 'vs previous period',
    'drill.hint': 'Show the rows behind this figure',
    'component.missing': 'The component <{tag}> is not available.',
    'component.failed': 'This component failed to draw: {message}',
  },
  es: {
    'data.empty': 'No hay datos para esta selección.',
    'block.changed': 'Cambiado por el asistente',
    'data.truncated': 'Se muestran las primeras {n} filas; hay más.',
    'table.search': 'Buscar',
    'table.searchLabel': 'Buscar en la tabla',
    'table.noMatch': 'Ninguna fila coincide con la búsqueda.',
    'table.showAll': 'Ver las {n} filas',
    'table.download': 'Descargar CSV',
    'table.total': 'Total ({n} filas)',
    'tree.expandAll': 'Desplegar todo',
    'tree.collapseAll': 'Plegar todo',
    'tree.expand': 'Desplegar {label}',
    'tree.collapse': 'Plegar {label}',
    'tree.level': 'Nivel',
    'tree.value': 'Valor',
    'tree.pctTotal': '% del total',
    'tree.pctParent': '% del nivel',
    'chart.unavailable': 'Los gráficos no están disponibles en este marco.',
    'chart.other': 'Otros',
    'kpi.previous': 'frente al periodo anterior',
    'drill.hint': 'Ver las filas que hay detrás de esta cifra',
    'component.missing': 'El componente <{tag}> no está disponible.',
    'component.failed': 'Este componente no se pudo dibujar: {message}',
  },
};

function translate(key: string, vars: Record<string, string | number> = {}, fallback?: string): string {
  const lang = locale.split('-')[0] ?? 'en';
  const text = MESSAGES[lang]?.[key] ?? MESSAGES['en']![key] ?? fallback ?? key;
  return text.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name] ?? `{${name}}`));
}

function toParent(message: Record<string, unknown>) {
  window.parent.postMessage(message, '*');
}

/** Values for a detail list's inputs: plain text, never formatted. */
function drillInputs(values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = String(v);
  return out;
}

function openDrill(name: string, inputs: Record<string, unknown> = {}, title?: string) {
  toParent({ type: 'drill', name, inputs: drillInputs(inputs), ...(title ? { title } : {}) });
}

/** Makes an element open a detail list on click or with the keyboard. */
function makeDrillable(el: HTMLElement, open: () => void) {
  el.classList.add('pt-drill');
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  if (!el.title) el.title = translate('drill.hint');
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    open();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  });
}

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

/**
 * Replaces bindings with formatted values. "style" keeps plain numbers (null
 * becomes 0); "value" keeps plain values (null becomes empty), for inputs.
 */
function fill(text: string, scope: Scope, mode: 'text' | 'style' | 'value' = 'text'): string {
  BINDING.lastIndex = 0;
  return text.replace(BINDING, (_all, expr: string, pipes: string) => {
    const b = parseBinding(expr, pipes);
    if (typeof b === 'string') return '';
    const value = lookup(b.path, scope, b.aggregate);
    if (mode !== 'text' && !b.format) return value === null || value === undefined ? (mode === 'style' ? '0' : '') : String(value);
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
  const drill: { name?: string; title?: string; inputs: Record<string, string> } = { inputs: {} };
  for (const attr of Array.from(src.attributes)) {
    const name = attr.name.toLowerCase();
    if (TEMPLATE_ATTRS.has(name) || name.startsWith('on')) continue;
    if (!isComponent && name.startsWith('data-drill')) {
      if (name === 'data-drill') drill.name = attr.value;
      else if (name === 'data-drill-title') drill.title = fill(attr.value, scope);
      else drill.inputs[name.slice('data-drill-'.length)] = fill(attr.value, scope, 'value');
      continue;
    }
    if (name === 'style') style = fill(attr.value, scope, 'style');
    else el.setAttribute(name, fill(attr.value, scope));
  }
  if (drill.name) {
    const { name: drillName, title, inputs } = drill;
    makeDrillable(el, () => openDrill(drillName, inputs, title));
  }
  const when = src.getAttribute('data-when');
  if (when !== null && test(when, scope)) {
    const extra = fill(src.getAttribute('data-when-style') ?? '', scope, 'style');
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
    errorBox(el, translate('component.missing', { tag }));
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
    drill: (name, inputs, title) => openDrill(name, inputs, title),
    download: (source) => toParent({ type: 'download', source }),
    t: translate,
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
    errorBox(el, translate('component.failed', { message: err instanceof Error ? err.message : String(err) }));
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
    if (msg.tab && node.getAttribute('data-tab') !== msg.tab) continue;
    const width = node.getAttribute('data-width');
    for (const rendered of renderElement(node, new Map())) {
      const el = rendered as HTMLElement;
      el.classList.add('pt-block');
      el.setAttribute('data-block', block);
      el.setAttribute('data-width', width && width in WIDTHS ? width : 'full');
      if (msg.highlight?.includes(block)) {
        el.classList.add('pt-changed');
        el.setAttribute('data-changed-label', translate('block.changed'));
      }
      page.appendChild(el);
    }
  }
  document.body.replaceChildren(page);
  const theme = readTheme(msg.theme === 'dark' ? 'dark' : 'light');
  for (const el of pending) drawComponent(el, theme);
  reportHeight();
  // The parent scrolls the first changed block into view.
  const changed = page.querySelector<HTMLElement>('.pt-changed');
  if (changed) toParent({ type: 'focus', top: changed.getBoundingClientRect().top + window.scrollY });
}

let lastHeight = 0;
function reportHeight() {
  const height = Math.ceil(document.documentElement.scrollHeight);
  if (height !== lastHeight) {
    lastHeight = height;
    toParent({ type: 'height', height });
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
