import { useCallback, useEffect, useState } from 'react';
import type { AuditEntry, AuditPage } from '../api';
import { currentLanguage, relativeTime, t, type MessageKey } from '../i18n';
import { ErrorText } from '../ui';

/**
 * The audit log: who shared or published what, who changed people,
 * permissions, connections, guides or certifications, and what was asked of
 * the AI. Newest first, a page at a time.
 */
export function AuditLog(props: { load: (before?: number) => Promise<AuditPage>; showTeam: boolean; title: string }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const { load } = props;
  const fetchPage = useCallback(async (before?: number) => {
    setBusy(true);
    setError('');
    try {
      const page = await load(before);
      setEntries((cur) => (before && cur ? [...cur, ...page.entries] : page.entries));
      setMore(page.more);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setBusy(false);
    }
  }, [load]);

  useEffect(() => {
    void fetchPage();
  }, [fetchPage]);

  return (
    <div className="panel">
      <h2>{props.title}</h2>
      <p className="muted">{t('audit.intro')}</p>
      <ErrorText>{error}</ErrorText>
      {!entries && !error && <p className="muted">{t('app.loading')}</p>}
      {entries?.length === 0 && <p className="muted">{t('audit.empty')}</p>}
      {entries && entries.length > 0 && (
        <ol className="audit-list">
          {entries.map((e) => (
            <li key={e.id}>
              <div className="audit-head">
                <strong>{actionLabel(e.action)}</strong>
                {e.target && !e.action.startsWith('ai.') && <code>{e.target}</code>}
                {props.showTeam && e.team && <span className="tag">{e.team.name}</span>}
              </div>
              <p className="muted small">
                <span title={e.actor?.email}>{e.actor?.name ?? (e.action.startsWith('scim.') ? t('audit.directory') : t('audit.someone'))}</span> ·{' '}
                <time dateTime={e.at} title={new Date(e.at).toLocaleString(currentLanguage())}>
                  {relativeTime(e.at)}
                </time>
              </p>
              <Details entry={e} />
            </li>
          ))}
        </ol>
      )}
      {more && entries && (
        <div className="row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void fetchPage(entries.at(-1)?.id)}>
            {busy ? t('app.loading') : t('audit.more')}
          </button>
        </div>
      )}
    </div>
  );
}

const KNOWN = new Set([
  'file.import', 'file.sample', 'file.delete',
  'organization.create', 'team.create', 'team.rename', 'org_admin.add', 'org_admin.remove', 'invitation.create', 'invitation.renew',
  'invitation.revoke', 'ai.settings', 'ai.key_removed', 'ai.team_limit', 'member.role', 'member.remove', 'area.create', 'area.rename',
  'area.delete', 'area.member_add', 'area.member_remove', 'connection.create', 'connection.update', 'connection.delete', 'plugin.enable',
  'plugin.disable', 'team.region', 'guide.create', 'guide.update', 'guide.delete', 'guide.import', 'guide.file_delete', 'guide.files_allowed', 'dataset.certify', 'dataset.uncertify', 'dashboard.publish',
  'token.create', 'token.revoke', 'ai.question', 'ai.analysis', 'dashboard.archive', 'dashboard.restore', 'dashboard.delete',
  'dashboard.duplicate', 'dashboard.move', 'dashboard.access', 'dashboard.team_share', 'dashboard.team_unshare', 'schedule.create', 'schedule.update', 'schedule.delete', 'schedule.unsubscribe', 'dataset.delete', 'dataset.rename', 'share.create', 'share.revoke', 'org.share_links', 'org.delivery_domains', 'setup',
  'design.create', 'design.update', 'design.delete', 'team.design_system', 'org.sso', 'org.sso_removed', 'sso.provision',
  'org.scim_token', 'org.scim_token_removed', 'agent.create', 'agent.token', 'agent.delete', 'scim.create', 'scim.deactivate', 'scim.reactivate', 'scim.delete', 'scim.group','component.propose', 'component.review', 'component.delete',
]);

function actionLabel(action: string): string {
  return KNOWN.has(action) ? t(`audit.action.${action}` as MessageKey) : action;
}

function Details({ entry: e }: { entry: AuditEntry }) {
  const d = e.details;
  if (e.action === 'ai.question' || e.action === 'ai.analysis') {
    const tools = Object.entries((d['tools'] as Record<string, number> | undefined) ?? {});
    return (
      <div className="audit-details small">
        {typeof d['question'] === 'string' && <p className="audit-question">«{d['question']}»</p>}
        <p className="muted">
          {tools.length ? t('audit.tools', { list: tools.map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ') }) : t('audit.noTools')}
          {typeof d['usd'] === 'number' ? ` · ${new Intl.NumberFormat(currentLanguage(), { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(d['usd'])}` : ''}
        </p>
      </div>
    );
  }
  const parts = Object.entries(d)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  if (!parts.length) return null;
  return <p className="audit-details muted small">{parts.join(' · ')}</p>;
}
