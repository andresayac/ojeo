import { parseDocument } from 'htmlparser2';
import { isComment, isTag, isText, type ChildNode, type Element } from 'domhandler';
import { z } from 'zod';
import { ParamValue, coerceValue, type ParamDef } from '../params.js';
import { GENERIC_COMPONENT_ATTRIBUTES, type ComponentSpec } from '../plugins.js';
import {
  BINDING,
  DATE_PRESETS,
  EACH,
  FORMATS,
  IDENT,
  WIDTHS,
  checkStyle,
  isFormat,
  parseBinding,
  parseCondition,
} from '../shared/template.js';

/** A dashboard is a live page: a few declarations plus HTML organised in blocks. */
export const DashboardDocSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  filters: z
    .array(
      z.discriminatedUnion('type', [
        z.object({
          name: z.string(),
          type: z.literal('date_range'),
          label: z.string().max(60).optional(),
          default: z.enum(DATE_PRESETS).optional(),
        }),
        z.object({
          name: z.string(),
          type: z.literal('list'),
          label: z.string().max(60).optional(),
          options: z.object({
            data: z.string().describe('Data source whose rows are the choices.'),
            column: z.string().describe('Column with the value of each choice.'),
            count: z.string().optional().describe('Column with a number shown next to each choice.'),
          }),
        }),
      ]),
    )
    .max(10)
    .optional(),
  data: z
    .record(
      z.string(),
      z.object({
        dataset: z.string(),
        params: z.record(z.string(), ParamValue).optional(),
      }),
    )
    .optional(),
  html: z.string().max(200_000),
});
export type DashboardDoc = z.infer<typeof DashboardDocSchema>;

export interface DatasetInfo {
  columns: { name: string; type: string }[];
  parameters: ParamDef[];
}

export interface ValidationContext {
  datasets: Map<string, DatasetInfo>;
  components: Map<string, ComponentSpec>;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  blocks: string[];
  doc?: DashboardDoc;
}

const ALLOWED_TAGS = new Set([
  'section', 'div', 'span', 'p', 'h2', 'h3', 'h4', 'strong', 'em', 'b', 'i', 'small', 'br', 'hr', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'figure', 'figcaption', 'blockquote', 'code',
  'header', 'footer', 'article', 'details', 'summary', 'sup', 'sub', 'mark',
]);
export const ALLOWED_TAG_LIST = [...ALLOWED_TAGS];
const NOT_YET: Record<string, string> = {
  a: 'Links are not supported yet.',
  img: 'Images are not supported yet.',
  svg: 'Draw charts with components (list_components), not inline SVG.',
  script: 'Pages cannot contain code. Use components for interactive parts.',
  style: 'Use the style attribute and the theme classes; <style> elements are not allowed.',
};
const TEMPLATE_ATTRIBUTES = new Set(['data-each', 'data-if', 'data-when', 'data-when-style']);
const FILTER_FIELDS = new Set(['from', 'to', 'preset']);
const PARAM_FILTER_REF = /^\{\{\s*filters\.([A-Za-z_]\w*)(?:\.(from|to))?\s*\}\}$/;
const CLASS_VALUE = /^[A-Za-z0-9_\- ]{0,200}$/;
const MAX_ERRORS = 40;

interface Scope {
  /** loop variable -> data source */
  vars: Map<string, string>;
}

class Checker {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];
  readonly blocks: string[] = [];
  readonly sources = new Map<string, string[]>();
  readonly filters = new Map<string, 'date_range' | 'list'>();

  constructor(readonly ctx: ValidationContext) {}

  error(where: string, message: string) {
    if (this.errors.length < MAX_ERRORS) this.errors.push(where ? `${where}: ${message}` : message);
  }

  /** A reference such as sales.total, r.campaign or filters.period.from. */
  checkPath(path: string[], scope: Scope, where: string, opts: { aggregate?: boolean } = {}) {
    const [head, ...rest] = path;
    if (!head) return;
    if (head === 'filters') {
      const [filter, field] = rest;
      if (!filter || !this.filters.has(filter)) {
        this.error(where, `"filters.${filter ?? ''}" is not a declared filter. Declared: ${[...this.filters.keys()].join(', ') || 'none'}.`);
      } else if (this.filters.get(filter) === 'list') {
        this.error(where, `"filters.${filter}" is a list filter: its selection feeds dataset parameters and cannot be shown with a binding.`);
      } else if (!field || !FILTER_FIELDS.has(field) || rest.length !== 2) {
        this.error(where, `Use filters.${filter}.from, filters.${filter}.to or filters.${filter}.preset.`);
      }
      if (opts.aggregate) this.error(where, 'Aggregates apply to data sources, not to filters.');
      return;
    }
    const loopSource = scope.vars.get(head);
    const source = loopSource ?? (this.sources.has(head) ? head : undefined);
    if (!source) {
      const names = [...this.sources.keys(), ...scope.vars.keys()];
      this.error(where, `"${head}" is not a data source or loop variable here. Available: ${names.join(', ') || 'none (declare data sources in "data")'}.`);
      return;
    }
    if (rest.length !== 1) {
      this.error(where, `Write ${head}.column (one column name), not ${path.join('.')}.`);
      return;
    }
    const columns = this.sources.get(source) ?? [];
    if (!columns.includes(rest[0]!)) {
      this.error(where, `Column "${rest[0]}" is not in data source "${source}". Columns: ${columns.join(', ')}.`);
    }
    if (opts.aggregate && loopSource) {
      this.error(where, `Aggregates work on a whole data source ({{${source}.${rest[0]}|sum}}), not on a loop variable.`);
    }
  }

  checkText(text: string, scope: Scope, where: string) {
    BINDING.lastIndex = 0;
    for (const m of text.matchAll(BINDING)) {
      const parsed = parseBinding(m[1] ?? '', m[2] ?? '');
      if (typeof parsed === 'string') {
        this.error(where, parsed);
        continue;
      }
      this.checkPath(parsed.path, scope, where, { aggregate: Boolean(parsed.aggregate) });
    }
    const leftover = text.replace(BINDING, '');
    if (leftover.includes('{{') || leftover.includes('}}')) {
      this.error(where, 'Unbalanced "{{" or "}}". Bindings look like {{source.column|format}}.');
    }
  }

  checkCondition(value: string, scope: Scope, where: string) {
    const cond = parseCondition(value);
    if (!cond) {
      this.error(where, `"${value}" is not a valid condition. Write reference operator value, e.g. r.sales > 200 or r.status == 'won'.`);
      return;
    }
    this.checkPath(cond.left, scope, where);
    if (cond.right.kind === 'path') this.checkPath(cond.right.value, scope, where);
  }

  checkStyleAttr(value: string, scope: Scope, where: string) {
    for (const problem of checkStyle(value)) this.error(where, problem);
    this.checkText(value, scope, where);
  }

  checkGenericAttribute(name: string, value: string, el: Element, scope: Scope, where: string, isComponent: boolean): Scope {
    if (name.startsWith('on')) {
      this.error(where, `Event handlers such as ${name} are not allowed.`);
      return scope;
    }
    switch (name) {
      case 'class':
        if (!CLASS_VALUE.test(value)) this.error(where, 'Class names may only use letters, digits, hyphens and underscores.');
        return scope;
      case 'style':
        this.checkStyleAttr(value, scope, where);
        return scope;
      case 'title':
        if (isComponent) break;
        if (value.length > 300) this.error(where, 'The title attribute is too long.');
        this.checkText(value, scope, where);
        return scope;
      case 'open':
        if (isComponent || el.name !== 'details') break;
        if (value !== '' && value !== 'open') this.error(where, 'open takes no value: write <details open>.');
        return scope;
      case 'colspan':
      case 'rowspan':
        if (isComponent || (el.name !== 'td' && el.name !== 'th')) break;
        if (!/^\d{1,2}$/.test(value)) this.error(where, `${name} must be a number from 1 to 99.`);
        return scope;
      case 'data-if':
        this.checkCondition(value, scope, where);
        return scope;
      case 'data-when':
        if (isComponent) break;
        this.checkCondition(value, scope, where);
        if (el.attribs['data-when-style'] === undefined) this.error(where, 'data-when needs data-when-style with the style to apply.');
        return scope;
      case 'data-when-style':
        if (isComponent) break;
        this.checkStyleAttr(value, scope, where);
        if (el.attribs['data-when'] === undefined) this.error(where, 'data-when-style needs a data-when condition.');
        return scope;
      case 'data-each': {
        if (isComponent) break;
        const m = EACH.exec(value);
        if (!m) {
          this.error(where, `data-each must look like "r in source", got "${value}".`);
          return scope;
        }
        const [, variable, source] = m as unknown as [string, string, string];
        if (!this.sources.has(source)) {
          this.error(where, `data-each loops over "${source}", which is not a declared data source.`);
          return scope;
        }
        if (variable === 'filters' || this.sources.has(variable)) {
          this.error(where, `Name the loop variable differently from data sources and "filters" (e.g. r).`);
          return scope;
        }
        const vars = new Map(scope.vars);
        vars.set(variable, source);
        return { vars };
      }
    }
    const allowed = isComponent
      ? [...GENERIC_COMPONENT_ATTRIBUTES]
      : ['class', 'style', 'title', ...TEMPLATE_ATTRIBUTES, ...(el.name === 'td' || el.name === 'th' ? ['colspan', 'rowspan'] : []), ...(el.name === 'details' ? ['open'] : [])];
    this.error(where, `The attribute "${name}" is not allowed on <${el.name}>. Allowed: ${allowed.join(', ')}.`);
    return scope;
  }

  checkComponent(el: Element, spec: ComponentSpec, scope: Scope, where: string) {
    const attrs = el.attribs;
    for (const [name, attr] of Object.entries(spec.attributes)) {
      if (attr.required && (attrs[name] === undefined || attrs[name] === '')) {
        this.error(where, `<${spec.tag}> needs the attribute ${name} (${attr.description})`);
      }
    }
    for (const [name, value] of Object.entries(attrs)) {
      const attr = spec.attributes[name];
      if (!attr) {
        if (GENERIC_COMPONENT_ATTRIBUTES.has(name)) this.checkGenericAttribute(name, value, el, scope, where, true);
        else {
          this.error(
            where,
            `<${spec.tag}> has no attribute "${name}". Its attributes: ${Object.keys(spec.attributes).join(', ')} (plus ${[...GENERIC_COMPONENT_ATTRIBUTES].join(', ')}).`,
          );
        }
        continue;
      }
      const label = `${spec.tag} ${name}="${value}"`;
      switch (attr.type) {
        case 'string':
          if (value.length > 500) this.error(where, `${label} is too long.`);
          this.checkText(value, scope, where);
          break;
        case 'number': {
          const n = Number(value);
          if (value.trim() === '' || !Number.isFinite(n)) this.error(where, `${label} must be a number.`);
          else if ((attr.min !== undefined && n < attr.min) || (attr.max !== undefined && n > attr.max)) {
            this.error(where, `${label} must be between ${attr.min ?? '-∞'} and ${attr.max ?? '∞'}.`);
          }
          break;
        }
        case 'boolean':
          if (!['', 'true', 'false'].includes(value)) this.error(where, `${label} must be true or false.`);
          break;
        case 'enum':
          if (!attr.values?.includes(value)) this.error(where, `${label} must be one of: ${attr.values?.join(', ')}.`);
          break;
        case 'format':
          if (!isFormat(value)) this.error(where, `${label} is not a format. Formats: ${FORMATS.join(', ')}.`);
          break;
        case 'data':
          if (!this.sources.has(value)) {
            this.error(where, `${label}: "${value}" is not a declared data source. Declared: ${[...this.sources.keys()].join(', ') || 'none'}.`);
          }
          break;
        case 'condition': {
          const cond = parseCondition(value);
          const source = attr.of ? attrs[attr.of] : undefined;
          const columns = source ? this.sources.get(source) : undefined;
          if (!cond) {
            this.error(where, `${label} is not a valid condition. Write column operator value, e.g. leads == 0 or status != 'won'.`);
            break;
          }
          if (!columns) break;
          const refs = [cond.left, ...(cond.right.kind === 'path' ? [cond.right.value] : [])];
          for (const ref of refs) {
            if (ref.length !== 1 || !columns.includes(ref[0]!)) {
              this.error(where, `${label}: "${ref.join('.')}" is not a column of data source "${source}". Columns: ${columns.join(', ')}.`);
            }
          }
          break;
        }
        case 'column':
        case 'columns': {
          const source = attr.of ? attrs[attr.of] : undefined;
          const columns = source ? this.sources.get(source) : undefined;
          if (!columns) break;
          const names = attr.type === 'column' ? [value.trim()] : value.split(',').map((c) => c.trim()).filter(Boolean);
          if (!names.length) this.error(where, `${label} is empty.`);
          for (const c of names) {
            if (!columns.includes(c)) this.error(where, `${label}: column "${c}" is not in data source "${source}". Columns: ${columns.join(', ')}.`);
          }
          break;
        }
      }
    }
  }

  walk(nodes: ChildNode[], scope: Scope, block: string) {
    for (const node of nodes) {
      if (isText(node)) {
        this.checkText(node.data, scope, `Block "${block}"`);
        continue;
      }
      if (isComment(node) || !isTag(node)) continue;
      const el = node;
      const where = `Block "${block}" <${el.name}>`;
      const component = this.ctx.components.get(el.name);
      if (component) {
        let inner = scope;
        for (const [name, value] of Object.entries(el.attribs)) {
          if (name === 'data-each') this.error(where, 'Components cannot repeat with data-each; put them inside a repeated element.');
          if (name === 'data-if') inner = this.checkGenericAttribute(name, value, el, inner, where, true);
        }
        this.checkComponent(el, component, scope, where);
        if (el.children.some((c) => !(isText(c) && !c.data.trim()) && !isComment(c))) {
          this.error(where, `<${el.name}> draws itself; leave it empty.`);
        }
        continue;
      }
      if (el.name.startsWith('pt-')) {
        const available = [...this.ctx.components.keys()];
        this.error(where, `The component <${el.name}> is not available to this team. Available: ${available.join(', ')}. Call list_components.`);
        continue;
      }
      if (!ALLOWED_TAGS.has(el.name)) {
        this.error(where, `<${el.name}> is not allowed. ${NOT_YET[el.name] ?? `Allowed tags: ${ALLOWED_TAG_LIST.join(', ')}.`}`);
        continue;
      }
      let inner = scope;
      // data-each first so the loop variable is visible to the element's own attributes.
      if (el.attribs['data-each'] !== undefined) inner = this.checkGenericAttribute('data-each', el.attribs['data-each'], el, inner, where, false);
      for (const [name, value] of Object.entries(el.attribs)) {
        if (name === 'data-each') continue;
        if (name === 'data-block' || name === 'data-width') {
          this.error(where, `${name} only goes on the top-level <section> of a block.`);
          continue;
        }
        this.checkGenericAttribute(name, value, el, inner, where, false);
      }
      this.walk(el.children, inner, block);
    }
  }
}

/** Checks a dashboard document. A document with errors must not be saved. */
export function validateDashboard(input: unknown, ctx: ValidationContext): ValidationResult {
  const shape = DashboardDocSchema.safeParse(input);
  if (!shape.success) {
    return {
      ok: false,
      errors: shape.error.issues.map((i) => `${i.path.join('.') || 'document'}: ${i.message}`),
      warnings: [],
      blocks: [],
    };
  }
  const doc = shape.data;
  const c = new Checker(ctx);

  for (const f of doc.filters ?? []) {
    if (!IDENT.test(f.name)) c.error('filters', `"${f.name}" is not a valid filter name (letters, digits, underscore).`);
    else if (c.filters.has(f.name)) c.error('filters', `Filter "${f.name}" is declared twice.`);
    else c.filters.set(f.name, f.type);
  }

  for (const [name, entry] of Object.entries(doc.data ?? {})) {
    const where = `data.${name}`;
    if (!IDENT.test(name) || name === 'filters') {
      c.error(where, 'Data source names use letters, digits and underscores, and cannot be "filters".');
      continue;
    }
    const ds = ctx.datasets.get(entry.dataset);
    if (!ds) {
      c.error(where, `Dataset "${entry.dataset}" does not exist in this team. Datasets: ${[...ctx.datasets.keys()].join(', ') || 'none (create one with save_dataset)'}.`);
      continue;
    }
    c.sources.set(name, ds.columns.map((col) => col.name));
    for (const [param, value] of Object.entries(entry.params ?? {})) {
      const def = ds.parameters.find((p) => p.name === param);
      if (!def) {
        c.error(where, `Dataset "${entry.dataset}" has no parameter "${param}". Parameters: ${ds.parameters.map((p) => p.name).join(', ') || 'none'}.`);
        continue;
      }
      if (typeof value === 'string' && value.includes('{{')) {
        const m = PARAM_FILTER_REF.exec(value);
        const kind = m ? c.filters.get(m[1]!) : undefined;
        if (!m) c.error(where, `Parameter "${param}": bind a date range as "{{filters.NAME.from}}" / "{{filters.NAME.to}}" and a list filter as "{{filters.NAME}}".`);
        else if (!kind) c.error(where, `Parameter "${param}" uses filter "${m[1]}", which is not declared in "filters".`);
        else if (kind === 'date_range' && !m[2]) c.error(where, `Parameter "${param}": "${m[1]}" is a date range; use {{filters.${m[1]}.from}} or {{filters.${m[1]}.to}}.`);
        else if (kind === 'date_range' && def.type !== 'date' && def.type !== 'datetime') c.error(where, `Parameter "${param}" is ${def.type}; a date range filter can only feed date parameters.`);
        else if (kind === 'list' && m[2]) c.error(where, `Parameter "${param}": "${m[1]}" is a list filter; bind it as {{filters.${m[1]}}}.`);
        else if (kind === 'list' && def.type !== 'string[]') c.error(where, `Parameter "${param}" is ${def.type}; a list filter feeds string[] parameters (Array(String) in the SQL).`);
        continue;
      }
      try {
        coerceValue(def, value);
      } catch (err) {
        c.error(where, err instanceof Error ? err.message : String(err));
      }
    }
  }

  for (const f of doc.filters ?? []) {
    if (f.type !== 'list') continue;
    const columns = c.sources.get(f.options.data);
    if (!columns) {
      c.error(`filters.${f.name}`, `options.data "${f.options.data}" is not a declared data source.`);
      continue;
    }
    for (const col of [f.options.column, ...(f.options.count ? [f.options.count] : [])]) {
      if (!columns.includes(col)) c.error(`filters.${f.name}`, `Column "${col}" is not in data source "${f.options.data}". Columns: ${columns.join(', ')}.`);
    }
  }

  const dom = parseDocument(doc.html, { lowerCaseTags: true, lowerCaseAttributeNames: true });
  const seen = new Set<string>();
  for (const node of dom.children) {
    if (isText(node)) {
      if (node.data.trim()) c.error('html', `Text outside a block: "${node.data.trim().slice(0, 40)}". Put everything inside <section data-block="Name">.`);
      continue;
    }
    if (isComment(node) || !isTag(node)) continue;
    if (node.name !== 'section' || node.attribs['data-block'] === undefined) {
      c.error('html', `Top-level <${node.name}> found. The page is a list of blocks: <section data-block="Name" data-width="full|half|third|two-thirds|quarter">.`);
      continue;
    }
    const name = node.attribs['data-block'].trim();
    if (!name || name.length > 60) c.error('html', 'Every block needs a name of 1 to 60 characters in data-block.');
    else if (seen.has(name)) c.error('html', `Two blocks are named "${name}". Block names must be unique.`);
    seen.add(name);
    c.blocks.push(name);
    const width = node.attribs['data-width'];
    if (width !== undefined && !(width in WIDTHS)) c.error(`Block "${name}"`, `data-width must be one of: ${Object.keys(WIDTHS).join(', ')}.`);
    let scope: Scope = { vars: new Map() };
    if (node.attribs['data-each'] !== undefined) {
      c.error(`Block "${name}"`, 'A block cannot repeat; put data-each on an element inside it.');
    }
    for (const [attr, value] of Object.entries(node.attribs)) {
      if (attr === 'data-block' || attr === 'data-width' || attr === 'data-each') continue;
      scope = c.checkGenericAttribute(attr, value, node, scope, `Block "${name}"`, false);
    }
    c.walk(node.children, scope, name);
  }
  if (!c.blocks.length && !c.errors.length) c.error('html', 'Add at least one block: <section data-block="Name">…</section>.');

  for (const [name] of c.sources) {
    if (!doc.html.includes(name)) c.warnings.push(`Data source "${name}" is declared but not used.`);
  }

  return { ok: c.errors.length === 0, errors: c.errors, warnings: c.warnings, blocks: c.blocks, doc };
}

/** Splits a page into its top-level blocks, keeping the exact source of each. */
export function splitBlocks(html: string): { name: string; start: number; end: number }[] {
  const dom = parseDocument(html, { withStartIndices: true, withEndIndices: true, lowerCaseTags: true });
  const out: { name: string; start: number; end: number }[] = [];
  for (const node of dom.children) {
    if (isTag(node) && node.name === 'section' && node.attribs['data-block'] !== undefined && node.startIndex !== null && node.endIndex !== null) {
      out.push({ name: node.attribs['data-block'].trim(), start: node.startIndex, end: node.endIndex + 1 });
    }
  }
  return out;
}
