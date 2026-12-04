import { useEffect, useState } from 'react';
import { api, errorText, type DashboardVersions } from '../api';
import { relativeTime, t, type MessageKey } from '../i18n';
import { ErrorText } from '../ui';

/**
 * A dashboard's versions, newest first: who saved each, how (by hand, with
 * the assistant, with Claude over MCP), what it changed, and buttons to view
 * one or bring it back as the new draft.
 */

const SOURCES: Record<string, MessageKey> = { web: 'hist.source.web', ai: 'hist.source.ai', mcp: 'hist.source.mcp' };

export function HistoryPanel(props: {
  name: string;
  /** The version on screen. */
  shown: number;
  /** Changes when the dashboard is saved, so the list is read again. */
  reloadKey: number;
  busy: boolean;
  onView: (version: number, latest: boolean) => void;
  onRestore: (version: number) => void;
  /** Absent inside a panel that already names it and closes it. */
  onClose?: () => void;
}) {
  const [data, setData] = useState<DashboardVersions | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    api.versions(props.name).then(
      (d) => live && setData(d),
      (err: unknown) => live && setError(errorText(err, t('app.error'))),
    );
    return () => {
      live = false;
    };
  }, [props.name, props.reloadKey]);

  return (
    <section className="hist" aria-label={t('hist.title')}>
      {props.onClose && (
        <header className="sel-head">
          <strong>{t('hist.title')}</strong>
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onClose} aria-label={t('hist.close')}>
            ✕
          </button>
        </header>
      )}
      <ErrorText small>{error}</ErrorText>
      {!data && !error && <p className="muted small">{t('app.loading')}</p>}
      {data && (
        <ol className="hist-list">
          {data.versions.map((v) => {
            const latest = v.number === data.draft;
            const c = v.changes;
            const parts = [
              ...c.added.map((b) => `+ ${b}`),
              ...c.changed.map((b) => `~ ${b}`),
              ...c.removed.map((b) => `− ${b}`),
              ...(c.settings ? [t('hist.settings')] : []),
            ];
            return (
              <li key={v.number} className={v.number === props.shown ? 'current' : undefined} aria-current={v.number === props.shown ? 'true' : undefined}>
                <div className="hist-row">
                  <strong>{t('hist.version', { n: v.number })}</strong>
                  {latest && <span className="tag">{t('dash.version.draft')}</span>}
                  {v.number === data.published && <span className="tag good">{t('dash.version.published')}</span>}
                  {v.number === props.shown && <span className="muted small">{t('hist.onScreen')}</span>}
                </div>
                <p className="muted small">
                  {v.author ?? '–'} · {t(SOURCES[v.source] ?? 'hist.source.web')} · {relativeTime(v.saved_at)}
                </p>
                <p className="hist-changes small">{v.number === 1 ? t('hist.created') : parts.length ? parts.slice(0, 6).join(' · ') + (parts.length > 6 ? ' …' : '') : t('hist.same')}</p>
                <div className="row">
                  {v.number !== props.shown && (
                    <button type="button" className="btn btn-small" onClick={() => props.onView(v.number, latest)}>
                      {t('hist.view')}
                    </button>
                  )}
                  {!latest && (
                    <button type="button" className="btn btn-small btn-ghost" disabled={props.busy} onClick={() => props.onRestore(v.number)}>
                      {t('hist.restore')}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
