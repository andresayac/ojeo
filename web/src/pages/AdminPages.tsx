import { useState } from 'react';
import { ExternalLink, ShieldCheck } from 'lucide-react';
import { admin, type PendingPage } from '../api';
import { relativeTime, t } from '../i18n';
import { confirmAction, ErrorText, Icon, useAction, useLoad } from '../ui';

const kb = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * Pages made outside the platform that wait for a lead: what each one is,
 * the sites it asks to reach, its files to read, and allowing it. Until then
 * it runs closed and is not published, so nobody but its editors sees it.
 */
export function AdminPages({ team, reload }: { team: string; reload: () => Promise<void> }) {
  const { data, error, reload: again } = useLoad(() => admin.pendingPages(team), [team]);
  const action = useAction();
  const [preview, setPreview] = useState<string | null>(null);

  const allow = async (p: PendingPage) => {
    const message = p.sites.length ? t('page.allow.confirmSites', { sites: p.sites.join(', ') }) : t('page.allow.confirm');
    if (!(await confirmAction(message, { confirm: t('page.allow') }))) return;
    void action.run(async () => {
      await admin.allowPendingPage(team, p.bundle);
      await again();
      await reload();
    });
  };

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <p className="muted">{t('app.loading')}</p>;
  const fileUrl = (p: PendingPage, path: string) => `${p.folder}${path.split('/').map(encodeURIComponent).join('/')}`;

  return (
    <section className="admin-pages" aria-labelledby="admin-pages-title">
      <h2 id="admin-pages-title">{t('team.tab.pages')}</h2>
      <p className="muted">{t('team.pages.lead')}</p>
      <ErrorText>{action.error}</ErrorText>
      {data.pages.length === 0 ? (
        <p className="empty small">{t('team.pages.none')}</p>
      ) : (
        <ul className="pending-pages">
          {data.pages.map((p) => (
            <li key={p.bundle} className="card pending-page">
              <div className="pending-page-head">
                <div>
                  <h3>{p.title}</h3>
                  <p className="muted small">{t('team.pages.by', { owner: p.owner ?? '–', when: relativeTime(p.uploaded_at), name: p.dashboard })}</p>
                </div>
                <button type="button" className="btn" onClick={() => void allow(p)} disabled={action.busy}>
                  <Icon icon={ShieldCheck} />
                  {t('page.allow')}
                </button>
              </div>
              {p.sites.length > 0 ? (
                <p className="small">
                  {t('page.sites.asks')} {p.sites.map((s) => <code key={s}>{s}</code>).reduce<React.ReactNode[]>((all, c, i) => (i ? [...all, ', ', c] : [c]), [])}
                </p>
              ) : (
                <p className="small muted">{t('team.pages.noSites')}</p>
              )}
              <details>
                <summary>{t('team.pages.files', { n: p.files.length, size: kb(p.size) })}</summary>
                <ul className="pending-page-files">
                  {p.files.map((f) => (
                    <li key={f.path}>
                      <a href={fileUrl(p, f.path)} target="_blank" rel="noreferrer">
                        <code>{f.path}</code>
                        <Icon icon={ExternalLink} />
                      </a>
                      <span className="muted small">{kb(f.size)}</span>
                    </li>
                  ))}
                </ul>
              </details>
              <button type="button" className="btn btn-small" onClick={() => setPreview(preview === p.bundle ? null : p.bundle)} aria-expanded={preview === p.bundle}>
                {preview === p.bundle ? t('team.pages.hide') : t('team.pages.preview')}
              </button>
              {preview === p.bundle && (
                <iframe
                  className="dash-frame page-frame pending-page-preview"
                  title={t('page.frameTitle')}
                  sandbox="allow-scripts allow-downloads"
                  src={fileUrl(p, p.entry)}
                  referrerPolicy="no-referrer"
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
