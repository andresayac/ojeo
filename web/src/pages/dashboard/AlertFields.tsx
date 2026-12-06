import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { api, errorText, type Aggregate, type AlertCheck, type AlertCondition, type AlertOperator, type DashboardSchedules, type FigureRef, type FigureValue } from '../../api';
import { currentLanguage, t, type MessageKey } from '../../i18n';
import { ErrorText, Icon } from '../../ui';

/**
 * What makes a delivery an alert: a figure of the dashboard against a
 * threshold, or two figures that should match (a reconciliation check). A
 * figure is one of the page's key figures, or another worked out from one of
 * its data sources. While it is set, the condition is checked against the
 * data as it is now, so the person sees whether it would hold.
 */

const AGGREGATES: Aggregate[] = ['sum', 'avg', 'min', 'max', 'count', 'first', 'last'];
const OPERATORS: AlertOperator[] = ['above', 'at_least', 'below', 'at_most', 'equals', 'not_equals'];

export type AlertKind = AlertCondition['kind'];
type Sources = DashboardSchedules['sources'];

/** A figure's name: its label on the page, or what it works out and from where. */
export function figureText(ref: FigureRef, sources: Sources): string {
  if (ref.label) return ref.label;
  const source = sources.find((s) => s.name === ref.source)?.label ?? ref.source;
  return ref.column ? t('alert.describe', { agg: t(`alert.agg.${ref.aggregate}` as MessageKey), column: ref.column, source }) : t('alert.rows', { source });
}

/** "Sales is below 100": the threshold as the last check showed it, when there is one. */
export function conditionText(c: AlertCondition, sources: Sources, limit?: string | null): string {
  if (c.kind === 'match') return t('alert.sentence.match', { a: figureText(c.figure, sources), b: figureText(c.other, sources) });
  const value = limit ?? new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 6 }).format(c.value);
  return t('alert.sentence.threshold', { figure: figureText(c.figure, sources), op: t(`alert.op.${c.op}` as MessageKey), value });
}

function valueText(v: FigureValue, ref: FigureRef, sources: Sources): string {
  const figure = figureText(ref, sources);
  if (v.problem === 'no_column') return t('alert.problem.no_column', { figure, column: v.missing ?? '' });
  if (v.problem) return t(`alert.problem.${v.problem}` as MessageKey, { figure });
  return `${figure}: ${v.text}`;
}

/** The figures a check read, and for a match how far apart they are. */
export function checkText(c: AlertCondition, check: AlertCheck, sources: Sources): string {
  const refs = c.kind === 'match' ? [c.figure, c.other] : [c.figure];
  const parts = check.values.map((v, i) => valueText(v, refs[i] ?? c.figure, sources));
  const d = check.difference;
  if (d) parts.push(t('alert.difference', { text: d.percent ? `${d.text} (${d.percent})` : d.text }));
  return parts.join(' · ');
}

/** A figure being chosen: one of the page's (by its place in the list), or another. */
interface Pick {
  choice: number | 'other';
  source: string;
  aggregate: Aggregate;
  column: string;
}

/** The fields of an alert as the person fills them in. */
export interface AlertDraft {
  figure: Pick;
  other: Pick;
  op: AlertOperator;
  value: string;
  tolerance: string;
  unit: 'percent' | 'absolute';
  repeat: boolean;
  recovery: boolean;
}

const sameRef = (a: FigureRef, b: FigureRef) =>
  a.source === b.source &&
  a.column === b.column &&
  a.aggregate === b.aggregate &&
  a.order === b.order &&
  a.format === b.format &&
  a.label === b.label &&
  (a.where ?? null) === (b.where ?? null);

function pickOf(ref: FigureRef, page: DashboardSchedules): Pick {
  const i = page.figures.findIndex((f) => sameRef(f, ref));
  return { choice: i >= 0 ? i : 'other', source: ref.source, aggregate: ref.aggregate, column: ref.column ?? '' };
}

/** A figure's threshold as typed: a share shown as % is typed as %. */
const scaleOf = (ref: FigureRef | null) => (ref?.format?.startsWith('ratio') ? 100 : 1);
const typed = (n: number) => String(Number(n.toPrecision(12)));

export function draftOf(initial: AlertCondition | null, page: DashboardSchedules): AlertDraft {
  const first = page.figures[0];
  const figure: Pick = initial
    ? pickOf(initial.figure, page)
    : first
      ? pickOf(first, page)
      : { choice: 'other', source: page.sources[0]?.name ?? '', aggregate: 'sum', column: '' };
  // To match the first, the same column of another source: what a reconciliation usually compares. A total
  // read from one row (first, last) is usually checked against the sum of the rows of the other.
  const other: Pick =
    initial?.kind === 'match'
      ? pickOf(initial.other, page)
      : {
          choice: 'other',
          source: (page.sources.find((s) => s.name !== figure.source) ?? page.sources[0])?.name ?? '',
          aggregate: figure.aggregate === 'first' || figure.aggregate === 'last' ? 'sum' : figure.aggregate,
          column: figure.column,
        };
  return {
    figure,
    other,
    op: initial?.kind === 'threshold' ? initial.op : 'below',
    value: initial?.kind === 'threshold' ? typed(initial.value * scaleOf(initial.figure)) : '',
    tolerance: initial?.kind === 'match' ? typed(initial.tolerance) : '0',
    unit: initial?.kind === 'match' ? initial.unit : 'absolute',
    repeat: initial?.repeat ?? false,
    recovery: initial?.recovery ?? true,
  };
}

function refOf(p: Pick, page: DashboardSchedules): FigureRef | null {
  if (p.choice !== 'other') return page.figures[p.choice] ?? null;
  if (!p.source || (!p.column && p.aggregate !== 'count')) return null;
  return { source: p.source, column: p.column || null, aggregate: p.aggregate, label: null, format: null, order: null };
}

const numberOf = (s: string) => (s.trim() === '' ? null : Number(s));

/** The condition the fields make; null while it is not complete. */
export function conditionOf(kind: AlertKind, d: AlertDraft, page: DashboardSchedules): AlertCondition | null {
  const figure = refOf(d.figure, page);
  if (!figure) return null;
  const notify = { repeat: d.repeat, recovery: d.recovery };
  if (kind === 'threshold') {
    const value = numberOf(d.value);
    return value === null || !Number.isFinite(value) ? null : { kind, figure, op: d.op, value: value / scaleOf(figure), ...notify };
  }
  const other = refOf(d.other, page);
  const tolerance = numberOf(d.tolerance) ?? 0;
  return other && Number.isFinite(tolerance) && tolerance >= 0 ? { kind, figure, other, tolerance, unit: d.unit, ...notify } : null;
}

function FigurePicker(props: { label: string; page: DashboardSchedules; pick: Pick; columns: Record<string, string[] | null>; onChange: (p: Pick) => void }) {
  const { page, pick, onChange } = props;
  const columns = props.columns[pick.source];
  // While its columns load, the one chosen stays shown.
  const choices = columns ?? (pick.column ? [pick.column] : []);
  return (
    <div className="stack-tight">
      <label className="field">
        <span>{props.label}</span>
        <select
          value={String(pick.choice)}
          onChange={(e) => {
            const v = e.target.value;
            const f = page.figures[Number(v)];
            onChange(v === 'other' || !f ? { ...pick, choice: 'other' } : { choice: Number(v), source: f.source, aggregate: f.aggregate, column: f.column ?? '' });
          }}
        >
          {page.figures.map((f, i) => (
            <option key={i} value={i}>
              {figureText(f, page.sources)}
            </option>
          ))}
          <option value="other">{t('alert.anotherFigure')}</option>
        </select>
      </label>
      {pick.choice === 'other' && (
        <div className="row alert-other">
          <label className="field grow">
            <span>{t('alert.source')}</span>
            <select value={pick.source} onChange={(e) => onChange({ ...pick, source: e.target.value, column: '' })}>
              {page.sources.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field grow">
            <span>{t('alert.aggregate')}</span>
            <select value={pick.aggregate} onChange={(e) => onChange({ ...pick, aggregate: e.target.value as Aggregate })}>
              {AGGREGATES.map((a) => (
                <option key={a} value={a}>
                  {t(`alert.agg.${a}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
          <label className="field grow">
            <span>{t('alert.column')}</span>
            {columns === null ? (
              // Its data cannot be read now: the column is typed.
              <input value={pick.column} maxLength={128} onChange={(e) => onChange({ ...pick, column: e.target.value })} />
            ) : (
              <select value={pick.column} onChange={(e) => onChange({ ...pick, column: e.target.value })}>
                <option value="">{pick.aggregate === 'count' ? t('alert.rowsColumn') : columns === undefined ? t('app.loading') : t('alert.chooseColumn')}</option>
                {choices.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}
          </label>
        </div>
      )}
    </div>
  );
}

/**
 * The fields of an alert's condition, and how it stands now. The columns of
 * another figure's source, and the check, come from the server as the fields
 * change; a change made meanwhile cancels the request before it.
 */
export function AlertFields(props: {
  name: string;
  page: DashboardSchedules;
  kind: AlertKind;
  draft: AlertDraft;
  filters: Record<string, string | string[]>;
  onChange: (draft: AlertDraft) => void;
}) {
  const { page, kind, draft, onChange } = props;
  const [columns, setColumns] = useState<Record<string, string[] | null>>({});
  const [live, setLive] = useState<{ check: AlertCheck | null; error: string } | null>(null);
  const condition = conditionOf(kind, draft, page);
  const figure = refOf(draft.figure, page);
  const set = (over: Partial<AlertDraft>) => onChange({ ...draft, ...over });

  const others = [draft.figure, ...(kind === 'match' ? [draft.other] : [])].filter((p) => p.choice === 'other' && p.source).map((p) => p.source);
  const ask = JSON.stringify({ filters: props.filters, sources: [...new Set(others)], condition });
  useEffect(() => {
    const body = JSON.parse(ask) as Parameters<typeof api.checkAlert>[1];
    const ctrl = new AbortController();
    // A moment after the last change, not at every key.
    const timer = setTimeout(() => {
      if (!body.condition && !body.sources.length) {
        setLive(null);
        return;
      }
      api
        .checkAlert(props.name, body, ctrl.signal)
        .then((r) => {
          setColumns((c) => ({ ...c, ...r.columns }));
          setLive({ check: r.check, error: '' });
        })
        .catch((err: unknown) => {
          if (!ctrl.signal.aborted) setLive({ check: null, error: errorText(err, t('app.error')) });
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [ask, props.name]);

  const check = condition ? live?.check : null;
  return (
    <div className="stack alert-fields">
      <FigurePicker label={t(kind === 'match' ? 'alert.firstFigure' : 'alert.figure')} page={page} pick={draft.figure} columns={columns} onChange={(p) => set({ figure: p })} />
      {kind === 'threshold' ? (
        <div className="row">
          <label className="field grow">
            <span>{t('alert.op')}</span>
            <select value={draft.op} onChange={(e) => set({ op: e.target.value as AlertOperator })}>
              {OPERATORS.map((o) => (
                <option key={o} value={o}>
                  {t(`alert.op.${o}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
          <label className="field grow">
            <span>{scaleOf(figure) === 100 ? t('alert.valuePercent') : t('alert.value')}</span>
            <input type="number" step="any" inputMode="decimal" value={draft.value} onChange={(e) => set({ value: e.target.value })} />
          </label>
        </div>
      ) : (
        <>
          <FigurePicker label={t('alert.otherFigure')} page={page} pick={draft.other} columns={columns} onChange={(p) => set({ other: p })} />
          <div className="row">
            <label className="field grow">
              <span>{t('alert.tolerance')}</span>
              <input type="number" min="0" step="any" inputMode="decimal" value={draft.tolerance} onChange={(e) => set({ tolerance: e.target.value })} />
            </label>
            <label className="field grow">
              <span>{t('alert.unit')}</span>
              <select value={draft.unit} onChange={(e) => set({ unit: e.target.value as 'percent' | 'absolute' })}>
                <option value="absolute">{t('alert.unit.absolute')}</option>
                <option value="percent">{t('alert.unit.percent')}</option>
              </select>
            </label>
          </div>
        </>
      )}
      {condition && check && (
        <p className={`alert-live small${check.holds === false ? ' muted' : ' warn'}`} aria-live="polite">
          {check.holds !== false && <Icon icon={TriangleAlert} />}
          <span>
            {check.holds === null
              ? t('alert.cannotTell', { why: checkText(condition, check, page.sources) })
              : `${t('alert.now', { values: checkText(condition, check, page.sources) })} — ${t(check.holds ? 'alert.holdsNow' : 'alert.notNow')}`}
          </span>
        </p>
      )}
      <ErrorText small>{live?.error ?? ''}</ErrorText>
      <div className="stack-tight">
        <label className="check">
          <input type="checkbox" checked={draft.repeat} onChange={(e) => set({ repeat: e.target.checked })} />
          {t('alert.repeat')}
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.recovery} onChange={(e) => set({ recovery: e.target.checked })} />
          {t('alert.recovery')}
        </label>
      </div>
    </div>
  );
}
