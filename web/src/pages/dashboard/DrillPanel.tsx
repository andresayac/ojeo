import { useEffect, useRef, useState } from 'react';
import { downloadFile, errorText, getJson, type DataFormat, type DrillRows } from '../../api';
import { plural, t } from '../../i18n';
import { useTabActive } from '../../tabs';
import { ErrorText, useDialogFocus } from '../../ui';
import { exportName } from '../exportPage';
import type { FrameRequest } from './frame';

/** The rows behind a figure, in a dialog over the page, with a CSV download. */
export function DrillPanel(props: {
  /** Where the page came from: /api/dashboards/NAME or /api/shared/TOKEN. */
  base: string;
  /** Sent with every request of a shared page that has a password. */
  shareKey?: string | undefined;
  /** Formats plugins add to download in, besides CSV. */
  formats?: readonly DataFormat[] | undefined;
  request: Extract<FrameRequest, { type: 'drill' }>;
  label: string;
  params: URLSearchParams;
  locale: string;
  onClose: () => void;
}) {
  const { base, request, onClose, shareKey } = props;
  const [rows, setRows] = useState<DrillRows | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const active = useTabActive();
  const params = new URLSearchParams(props.params);
  for (const [k, v] of Object.entries(request.inputs)) params.set(`in.${k}`, v);
  const qs = params.toString();

  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setError('');
    getJson<DrillRows>(`${base}/drill/${encodeURIComponent(request.name)}?${qs}`, shareKey, controller.signal).then(
      (r) => !controller.signal.aborted && setRows(r),
      (err: unknown) => !controller.signal.aborted && setError(errorText(err, t('app.error'))),
    );
    return () => controller.abort();
  }, [base, request.name, qs, shareKey]);

  useDialogFocus(box, active);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, active]);

  const number = new Intl.NumberFormat(props.locale, { maximumFractionDigits: 2 });
  // The rows behind a figure are mostly ids (a lead, an order) and counts: whole numbers as written, never 845.992.
  const cell = (v: unknown) =>
    v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : number.format(v)) : String(v);
  // Columns empty in every row (e.g. order fields in a list of leads) are left out.
  const shown = rows ? rows.columns.map((_c, j) => j).filter((j) => rows.rows.some((r) => cell(r[j]) !== '')) : [];
  // The key of a shared page with a password goes in a header, never in the file's address.
  const csv = `${base}/drill/${encodeURIComponent(request.name)}/csv?${qs}`;

  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="drill-title" ref={box}>
        <div className="modal-head">
          <div className="stack-tight">
            <h2 id="drill-title">{request.title || props.label}</h2>
            <span className="muted small">
              {request.title ? `${props.label} · ` : ''}
              {rows
                ? rows.truncated
                  ? t('drill.truncated', { n: new Intl.NumberFormat(props.locale).format(rows.rows.length) })
                  : plural(rows.rows.length, 'drill.rows.one', 'drill.rows.other', { n: new Intl.NumberFormat(props.locale).format(rows.rows.length) })
                : t('app.loading')}
            </span>
          </div>
          <div className="row">
            {rows && rows.rows.length > 0 && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => void downloadFile(csv, exportName(request.name, 'csv'), shareKey).catch((err: unknown) => setError(errorText(err, t('app.error'))))}
              >
                {t('drill.csv')}
              </button>
            )}
            {rows &&
              rows.rows.length > 0 &&
              (props.formats ?? []).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="btn btn-small"
                  onClick={() =>
                    void downloadFile(`${csv}&format=${encodeURIComponent(f.id)}`, exportName(request.name, f.extension), shareKey).catch((err: unknown) => setError(errorText(err, t('app.error'))))
                  }
                >
                  {t('drill.download', { format: f.title })}
                </button>
              ))}
            <button data-autofocus type="button" className="btn btn-small btn-ghost" onClick={onClose}>
              {t('drill.close')}
            </button>
          </div>
        </div>
        <ErrorText>{error}</ErrorText>
        {rows && rows.rows.length === 0 && <p className="muted">{t('drill.empty')}</p>}
        {rows && rows.rows.length > 0 && (
          <div className="modal-body">
            <table className="admin-table drill-table">
              <thead>
                <tr>
                  {shown.map((j) => (
                    <th key={rows.columns[j]!.name}>{rows.columns[j]!.title}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.rows.map((r, i) => (
                  <tr key={i}>
                    {shown.map((j) => (
                      <td key={j} className={typeof r[j] === 'number' ? 'num' : undefined}>
                        {cell(r[j])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
