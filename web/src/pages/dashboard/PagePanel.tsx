import { useState } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import { api, type Dashboard, type PageSaved } from '../../api';
import { relativeTime, t, type MessageKey } from '../../i18n';
import { confirmAction, ErrorText, Icon, useAction } from '../../ui';
import { PageUploadMenu } from '../PageUpload';

const kb = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * A page made outside the platform, for its editors: whether it runs closed
 * or a team lead allowed it (and the sites it may reach), its files, and
 * uploading them again as a new draft.
 */
export function PagePanel({ dash, onUploaded, onAllowed }: { dash: Dashboard; onUploaded: (saved: PageSaved) => void; onAllowed: () => void }) {
  const page = dash.page;
  const allow = useAction();
  const [skipped, setSkipped] = useState<PageSaved['skipped']>([]);
  if (!page) return null;
  const sites = page.sites ?? [];
  const files = page.files ?? [];
  const editable = dash.can_edit && !dash.archived;

  const allowIt = async () => {
    const message = sites.length ? t('page.allow.confirmSites', { sites: sites.join(', ') }) : t('page.allow.confirm');
    if (!(await confirmAction(message, { confirm: t('page.allow') }))) return;
    void allow.run(async () => {
      await api.allowPage(dash.name, page.bundle!);
      onAllowed();
    });
  };

  return (
    <div className="page-panel">
      <section className={`page-state${page.allowed ? ' is-allowed' : ''}`} aria-labelledby="page-state-title">
        <h3 id="page-state-title">
          <Icon icon={page.allowed ? ShieldCheck : LockKeyhole} />
          {page.allowed ? t('page.state.allowed') : t('page.state.closed')}
        </h3>
        <p className="small">
          {page.allowed
            ? t('page.state.allowedBy', { name: page.allowed_by ?? '–', when: page.allowed_at ? relativeTime(page.allowed_at) : '' })
            : t('page.state.closedHint')}
        </p>
        {sites.length > 0 && (
          <>
            <p className="small muted">{page.allowed ? t('page.sites.allowed') : t('page.sites.asks')}</p>
            <ul className="page-sites">
              {sites.map((s) => (
                <li key={s}>
                  <code>{s}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        {page.can_allow && (
          <button type="button" className="btn" onClick={() => void allowIt()} disabled={allow.busy}>
            <Icon icon={ShieldCheck} />
            {t('page.allow')}
          </button>
        )}
        <ErrorText small>{allow.error}</ErrorText>
      </section>

      <section aria-labelledby="page-files-title">
        <h3 id="page-files-title">{t('page.files')}</h3>
        <p className="small muted">
          {files.length === 1
            ? t('page.files.summary.one', { size: kb(page.size ?? 0), entry: page.entry ?? '' })
            : t('page.files.summary', { n: files.length, size: kb(page.size ?? 0), entry: page.entry ?? '' })}
        </p>
        <details className="page-files">
          <summary>{t('page.files.show')}</summary>
          <ul>
            {files.map((f) => (
              <li key={f.path}>
                <code>{f.path}</code>
                <span className="muted small">{kb(f.size)}</span>
              </li>
            ))}
          </ul>
        </details>
        {editable && (
          <PageUploadMenu
            name={dash.name}
            baseVersion={dash.draft_version}
            label={t('page.replace')}
            onUploaded={(saved) => {
              setSkipped(saved.skipped);
              onUploaded(saved);
            }}
          />
        )}
        {skipped.length > 0 && (
          <div className="page-skipped" role="status">
            <p className="small">{t('page.skipped', { n: skipped.length })}</p>
            <ul className="small">
              {skipped.map((s) => (
                <li key={s.path}>
                  <code>{s.path}</code> — {t(`page.skip.${s.reason}` as MessageKey)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section aria-labelledby="page-data-title">
        <h3 id="page-data-title">{t('page.data')}</h3>
        <p className="small">{t('page.data.hint')}</p>
        <pre className="page-snippet">{'platform.onData(function (s) {\n  // s.data.<source>.rows, s.filters\n});'}</pre>
      </section>
    </div>
  );
}
