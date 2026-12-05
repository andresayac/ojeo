import { useEffect, useMemo, useState } from 'react';
import { FORMATS } from '../../../../src/shared/template';
import { api, type ComponentAttribute, type ComponentSpec, type DashboardData, type TouchEdit } from '../../api';
import { plural, t } from '../../i18n';
import { kindOf } from '../SelectionCard';
import { attributeLabel, formatLabel, valueLabel } from './attributeLabels';

/**
 * Controls to set a component by hand, made from its manifest: each attribute
 * gets the control its type asks for (a list of the page's data sources, of
 * a source's columns, of formats…). Applying sends only what changed, as one
 * edit of the draft; the server checks it against the manifest like any
 * other change, and a mistake shows in the status strip.
 */

/** A component of the drawn page: its number there, its tag and the attributes it has. */
export interface PageComponent {
  node: number;
  tag: string;
  attributes: Record<string, string>;
}

/** The components inside a block of the drawn page (frame_html), in page order, with their numbers. */
export function componentsIn(frameHtml: string, block: string): PageComponent[] {
  // An inert document: nothing in it runs or loads.
  const doc = new DOMParser().parseFromString(`<body>${frameHtml}</body>`, 'text/html');
  const section = Array.from(doc.body.children).find((el) => el.tagName.toLowerCase() === 'section' && el.getAttribute('data-block') === block);
  if (!section) return [];
  const out: PageComponent[] = [];
  for (const el of Array.from(section.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    const node = Number(el.getAttribute('data-pt-node') ?? '');
    if (!tag.startsWith('pt-') || !Number.isInteger(node) || el.getAttribute('data-pt-node') === '') continue;
    const attributes: Record<string, string> = {};
    for (const a of Array.from(el.attributes)) if (a.name !== 'data-pt-node') attributes[a.name] = a.value;
    out.push({ node, tag, attributes });
  }
  return out;
}

/** What the controls send: only the attributes whose value changed, null for one taken out. */
export function changedAttributes(before: Record<string, string>, values: Record<string, string | null>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(values)) {
    const was = Object.hasOwn(before, name) ? before[name]! : null;
    if (value !== was) out[name] = value;
  }
  return out;
}

/** The components the team's dashboards can use, loaded once while the studio is open. */
export function useComponentSpecs(active: boolean): { specs: ComponentSpec[] | null; failed: boolean } {
  const [specs, setSpecs] = useState<ComponentSpec[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!active || specs) return;
    let live = true;
    api.components().then(
      (r) => live && setSpecs(r.components),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [active, specs]);
  return { specs, failed };
}

/** Where the controls find their choices: the page's sources and detail lists, and the columns loaded. */
export interface ControlContext {
  sources: string[];
  drills: string[];
  columnsOf: (source: string) => string[] | null;
}

export function contextOf(doc: { data?: Record<string, unknown>; drill?: Record<string, unknown> }, data: DashboardData | null): ControlContext {
  return {
    sources: Object.keys(doc.data ?? {}),
    drills: Object.keys(doc.drill ?? {}),
    columnsOf: (source) => {
      const got = data && Object.hasOwn(data.data, source) ? data.data[source] : undefined;
      return got && 'columns' in got ? got.columns.map((c) => c.name) : null;
    },
  };
}

/** The settings of every component in the picked block. */
export function ComponentControls(props: {
  block: string;
  frameHtml: string;
  specs: ComponentSpec[] | null;
  failed: boolean;
  context: ControlContext;
  busy: boolean;
  onEdit: (edit: TouchEdit) => void;
}) {
  const components = useMemo(() => componentsIn(props.frameHtml, props.block), [props.frameHtml, props.block]);
  if (!components.length) return null;
  if (!props.specs) return <p className="muted small">{props.failed ? t('ctrl.failed') : t('ctrl.loading')}</p>;
  return (
    <>
      {components.map((c) => {
        const spec = props.specs!.find((s) => s.tag === c.tag);
        // A new draft draws the page again: the form starts over from what the component has now.
        return (
          <ComponentForm
            key={`${c.node}:${JSON.stringify(c.attributes)}`}
            component={c}
            spec={spec ?? null}
            context={props.context}
            busy={props.busy}
            onEdit={props.onEdit}
          />
        );
      })}
    </>
  );
}

function componentName(tag: string, spec: ComponentSpec | null): string {
  const kind = kindOf(tag);
  return kind === t('sel.kind.component') && spec ? spec.title : kind;
}

function ComponentForm(props: { component: PageComponent; spec: ComponentSpec | null; context: ControlContext; busy: boolean; onEdit: (edit: TouchEdit) => void }) {
  const { component, spec } = props;
  const name = componentName(component.tag, spec);
  const initial = useMemo(() => {
    const out: Record<string, string | null> = {};
    for (const attr of Object.keys(spec?.attributes ?? {})) out[attr] = Object.hasOwn(component.attributes, attr) ? component.attributes[attr]! : null;
    return out;
  }, [component, spec]);
  const [values, setValues] = useState(initial);
  if (!spec) {
    return (
      <div className="ctrl">
        <fieldset>
          <legend>{t('ctrl.title', { component: name })}</legend>
          <p className="muted small">{t('ctrl.unknown')}</p>
        </fieldset>
      </div>
    );
  }
  const changes = changedAttributes(component.attributes, values);
  const count = Object.keys(changes).length;
  const set = (attr: string, value: string | null) => setValues((v) => ({ ...v, [attr]: value }));
  const entries = Object.entries(spec.attributes);
  // In view: what it needs and what it uses now; the rest waits under "More settings".
  const main = entries.filter(([attr, a]) => a.required || initial[attr] !== null);
  const more = entries.filter(([attr, a]) => !a.required && initial[attr] === null);
  const field = ([attr, a]: [string, ComponentAttribute]) => (
    <Field key={attr} id={`ctrl-${component.node}-${attr}`} name={attr} spec={a} value={values[attr] ?? null} values={values} context={props.context} busy={props.busy} onChange={(v) => set(attr, v)} />
  );
  return (
    <form
      className="ctrl"
      onSubmit={(e) => {
        e.preventDefault();
        if (count) props.onEdit({ op: 'attrs', node: component.node, attrs: changes });
      }}
    >
      <fieldset>
        <legend>{t('ctrl.title', { component: name })}</legend>
        {main.map(field)}
        {more.length > 0 && (
          <details className="ctrl-more">
            <summary>{t('ctrl.more')}</summary>
            <div className="ctrl-more-body">{more.map(field)}</div>
          </details>
        )}
      </fieldset>
      <div className="row ctrl-actions">
        <button type="submit" className="btn btn-small btn-primary" disabled={props.busy || !count}>
          {t('ctrl.apply')}
        </button>
        <button type="button" className="btn btn-small btn-ghost" disabled={!count} onClick={() => setValues(initial)}>
          {t('ctrl.discard')}
        </button>
        {count > 0 && <span className="muted small">{plural(count, 'ctrl.change', 'ctrl.changes')}</span>}
      </div>
    </form>
  );
}

/** The default an attribute takes when it is left out, as the manifest says. */
function defaultText(name: string, spec: ComponentAttribute): string {
  if (spec.default === undefined || spec.default === '') return t('ctrl.default');
  const value = String(spec.default);
  return t('ctrl.defaultIs', { value: spec.type === 'enum' ? valueLabel(value, name) : spec.type === 'format' ? formatLabel(value) : value });
}

/** Choices for a select: a value no longer among them stays, as written, so nothing changes by itself. */
function withCurrent(choices: { value: string; label: string }[], current: string | null) {
  if (current === null || choices.some((c) => c.value === current)) return choices;
  return [...choices, { value: current, label: t('ctrl.custom', { value: current }) }];
}

function Field(props: {
  id: string;
  name: string;
  spec: ComponentAttribute;
  value: string | null;
  values: Record<string, string | null>;
  context: ControlContext;
  busy: boolean;
  onChange: (value: string | null) => void;
}) {
  const { name, spec, value, context } = props;
  const label = attributeLabel(name);
  const optional = !spec.required;
  // The manifest's own words: the description written for whoever writes the page.
  const hint = spec.description;
  const source = spec.of ? (props.values[spec.of] ?? null) : null;
  const columns = source ? context.columnsOf(source) : null;

  const select = (choices: { value: string; label: string }[], empty: string) => (
    <label className="field" title={hint}>
      {label}
      <select id={props.id} value={value ?? ''} disabled={props.busy} onChange={(e) => props.onChange(e.target.value === '' ? null : e.target.value)}>
        {(optional || value === null) && <option value="">{empty}</option>}
        {withCurrent(choices, value).map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    </label>
  );
  const text = (placeholder = optional ? defaultText(name, spec) : '') => (
    <label className="field" title={hint}>
      {label}
      <input id={props.id} type="text" value={value ?? ''} placeholder={placeholder} disabled={props.busy} onChange={(e) => props.onChange(e.target.value === '' ? null : e.target.value)} />
    </label>
  );

  switch (spec.type) {
    case 'data':
      return select(
        context.sources.map((s) => ({ value: s, label: s })),
        t('ctrl.none'),
      );
    case 'drill':
      return select(
        context.drills.map((s) => ({ value: s, label: s })),
        t('ctrl.none'),
      );
    case 'enum':
      return select(
        (spec.values ?? []).map((v) => ({ value: v, label: valueLabel(v, name) })),
        defaultText(name, spec),
      );
    case 'format':
      return select(
        FORMATS.map((f) => ({ value: f, label: formatLabel(f) })),
        defaultText(name, spec),
      );
    case 'column':
      return columns ? select(columns.map((c) => ({ value: c, label: c })), optional ? t('ctrl.none') : '') : text();
    case 'columns':
      return columns ? <ColumnsField {...props} label={label} hint={hint} columns={columns} /> : text(t('ctrl.columnsHint'));
    case 'boolean': {
      const on = value === null ? spec.default === true : value !== 'false';
      return (
        <label className="check" title={hint}>
          <input
            id={props.id}
            type="checkbox"
            checked={on}
            disabled={props.busy}
            onChange={(e) => {
              const want = e.target.checked;
              const byDefault = spec.default === true;
              // Left out when it says what the default says already.
              props.onChange(want === byDefault ? null : want ? 'true' : 'false');
            }}
          />
          {label}
        </label>
      );
    }
    case 'number':
      return (
        <label className="field" title={hint}>
          {label}
          <input
            id={props.id}
            type="number"
            inputMode="decimal"
            min={spec.min}
            max={spec.max}
            value={value ?? ''}
            placeholder={optional ? defaultText(name, spec) : ''}
            disabled={props.busy}
            onChange={(e) => props.onChange(e.target.value === '' ? null : e.target.value)}
          />
        </label>
      );
    default:
      return text();
  }
}

/** Several columns of a source, ticked in the order they were written; a new one goes last. */
function ColumnsField(props: { id: string; label: string; hint: string; value: string | null; columns: string[]; busy: boolean; onChange: (value: string | null) => void }) {
  const chosen = (props.value ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const all = [...chosen.filter((c) => !props.columns.includes(c)), ...props.columns];
  const toggle = (column: string, on: boolean) => {
    const next = on ? [...chosen, column] : chosen.filter((c) => c !== column);
    props.onChange(next.length ? next.join(',') : null);
  };
  return (
    <fieldset className="check-grid ctrl-columns" title={props.hint} id={props.id}>
      <legend>{props.label}</legend>
      {all.map((c) => (
        <label key={c} className="check">
          <input type="checkbox" checked={chosen.includes(c)} disabled={props.busy} onChange={(e) => toggle(c, e.target.checked)} />
          {c}
        </label>
      ))}
    </fieldset>
  );
}
