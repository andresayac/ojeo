import { useState } from 'react';
import { admin, type TeamAdmin, type TeamDatasetDetail } from '../api';
import { relativeTime, t } from '../i18n';
import { Link } from '../router';
import { ErrorText, useAction } from '../ui';

/**
 * The team's datasets as its leads review them: where each one is used, who
 * changed it last, and its query. A lead certifies the ones whose rules they
 * checked; the assistant and Claude prefer those over writing new SQL.
 */
export function Datasets({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<TeamDatasetDetail | null>(null);
  const action = useAction();

  const toggle = (name: string) => {
    if (open === name) {
      setOpen(null);
      return;
    }
    setOpen(name);
    setDetail(null);
    void action.run(async () => setDetail(await admin.dataset(team, name)));
  };

  const certify = (name: string, on: boolean) => {
    if (on && !confirm(t('team.datasets.confirmCertify', { name }))) return;
    void action.run(async () => {
      await admin.certifyDataset(team, name, on);
      await reload();
      if (open === name) setDetail(await admin.dataset(team, name));
    });
  };

  const rename = (name: string) => {
    const next = prompt(t('team.datasets.renamePrompt', { name }), name)?.trim();
    if (!next || next === name) return;
    void action.run(async () => {
      await admin.renameDataset(team, name, next);
      if (open === name) setOpen(null);
      await reload();
    });
  };

  const remove = (name: string) => {
    if (!confirm(t('team.datasets.confirmDelete', { name }))) return;
    void action.run(async () => {
      await admin.deleteDataset(team, name);
      if (open === name) setOpen(null);
      await reload();
    });
  };

  const certified = data.datasets.filter((d) => d.certified).length;
  return (
    <div className="panel">
      <h2>{t('team.tab.datasets')}</h2>
      <p className="muted">{t('team.datasets.intro')}</p>
      {data.datasets.length > 0 && <p className="small">{t('team.datasets.count', { n: data.datasets.length, certified })}</p>}
      <ErrorText>{action.error}</ErrorText>
      {data.datasets.length === 0 && <p className="muted">{t('team.datasets.empty')}</p>}
      <ul className="link-list">
        {data.datasets.map((d) => (
          <li key={d.name} className="dataset-item">
            <div className="stack-tight grow">
              <span className="row">
                <strong>
                  <code>{d.name}</code>
                </strong>
                {d.certified && (
                  <span className="tag good" title={t('team.datasets.certifiedBy', { who: d.certified_by ?? '–', when: d.certified_at ? relativeTime(d.certified_at) : '' })}>
                    {t('team.datasets.certified')}
                  </span>
                )}
              </span>
              {d.description && <span className="small">{d.description}</span>}
              <span className="muted small">
                {t('team.datasets.meta', { connection: d.connection, params: d.parameters, columns: d.columns, who: d.updated_by ?? '–', when: relativeTime(d.updated_at) })}
              </span>
              <span className="muted small">
                {d.used_by.length === 0
                  ? t('team.datasets.unused')
                  : t('team.datasets.usedBy', { n: d.used_by.length })}{' '}
                {d.used_by.map((b, i) => (
                  <span key={b.name}>
                    {i > 0 ? ', ' : ''}
                    <Link href={`/d/${encodeURIComponent(b.name)}`}>{b.title}</Link>
                  </span>
                ))}
              </span>
            </div>
            <span className="row">
              <button type="button" className="btn btn-small btn-ghost" aria-expanded={open === d.name} onClick={() => toggle(d.name)}>
                {open === d.name ? t('team.datasets.hide') : t('team.datasets.review')}
              </button>
              <button type="button" className={`btn btn-small${d.certified ? ' btn-ghost' : ''}`} disabled={action.busy} onClick={() => certify(d.name, !d.certified)}>
                {d.certified ? t('team.datasets.uncertify') : t('team.datasets.certify')}
              </button>
              {d.used_by.length === 0 && (
                <>
                  <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => rename(d.name)}>
                    {t('team.datasets.rename')}
                  </button>
                  <button type="button" className="btn btn-small btn-ghost danger" disabled={action.busy} onClick={() => remove(d.name)}>
                    {t('team.datasets.delete')}
                  </button>
                </>
              )}
            </span>
            {open === d.name && (
              <div className="dataset-detail">
                {!detail && !action.error && <p className="muted small">{t('app.loading')}</p>}
                {detail && (
                  <>
                    {detail.parameters.length > 0 && (
                      <p className="small">
                        <strong>{t('team.datasets.parameters')}</strong>{' '}
                        {detail.parameters.map((p) => `${p.name} (${p.type})${p.description ? `: ${p.description}` : ''}`).join(' · ')}
                      </p>
                    )}
                    <p className="small">
                      <strong>{t('team.datasets.columns')}</strong> {detail.columns.map((c) => c.name).join(', ')}
                    </p>
                    <pre className="sel-sql">{detail.sql}</pre>
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
