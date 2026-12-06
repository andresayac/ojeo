import { useState } from 'react';
import { KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import { admin, type ScimStatus } from '../api';
import { plural, t } from '../i18n';
import { confirmAction, CopyButton, ErrorText, formatDate, Icon, Notice, useAction } from '../ui';

/** How many people and groups the directory keeps here: "12 active people · 2 deactivated · 3 groups". */
export function keptText(scim: Pick<ScimStatus, 'people' | 'groups'>): string {
  return [
    plural(scim.people.active, 'scim.people.one', 'scim.people.other'),
    plural(scim.people.inactive, 'scim.inactive.one', 'scim.inactive.other'),
    plural(scim.groups, 'scim.groups.one', 'scim.groups.other'),
  ].join(' · ');
}

/**
 * The organization's directory sync (SCIM 2.0): the address and token its
 * directory (Microsoft Entra ID, Okta, Google, JumpCloud…) uses to create
 * people here, give them teams with its groups and the single sign-on's rules,
 * and deactivate them when they leave. The token is shown once.
 */
export function ScimSetting(props: { org: string; scim: ScimStatus; reload: () => Promise<void> | void }) {
  const { scim } = props;
  const action = useAction();
  const [created, setCreated] = useState<string | null>(null);

  const create = async () => {
    if (scim.token && !(await confirmAction(t('scim.confirmRotate'), { confirm: t('scim.rotate') }))) return;
    void action.run(async () => {
      const { token } = await admin.createScimToken(props.org);
      setCreated(token);
      await props.reload();
    });
  };
  const remove = async () => {
    if (!(await confirmAction(t('scim.confirmRemove'), { danger: true, confirm: t('scim.remove') }))) return;
    void action.run(async () => {
      await admin.removeScimToken(props.org);
      setCreated(null);
      await props.reload();
    });
  };

  return (
    <div className="panel stack">
      <h2>{t('scim.title')}</h2>
      <p className="muted">{t('scim.intro')}</p>
      {!scim.ready && (
        <Notice tone="warn" live={false}>
          <p>{t('scim.needsSso')}</p>
        </Notice>
      )}
      <dl className="sso-facts">
        <dt>{t('scim.url')}</dt>
        <dd className="row">
          <code>{scim.url}</code>
          <CopyButton text={scim.url} />
        </dd>
        <dt>{t('scim.token')}</dt>
        <dd>
          {scim.token
            ? t('scim.tokenFacts', {
                prefix: `${scim.token.prefix}…`,
                created: formatDate(scim.token.created_at),
                used: scim.token.last_used_at ? formatDate(scim.token.last_used_at) : t('scim.neverUsed'),
              })
            : t('scim.noToken')}
        </dd>
        <dt>{t('scim.kept')}</dt>
        <dd>{keptText(scim)}</dd>
      </dl>
      {created && (
        <div className="stack-tight">
          <label className="field">
            <span>{t('scim.created')}</span>
            <input readOnly value={created} onFocus={(e) => e.target.select()} aria-describedby="scim-once" />
          </label>
          <div className="row">
            <CopyButton text={created} />
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setCreated(null)}>
              {t('share.createdDone')}
            </button>
          </div>
          <span className="muted small" id="scim-once">
            {t('share.once')}
          </span>
        </div>
      )}
      <div className="row">
        <button type="button" className={`btn btn-small${scim.token ? '' : ' btn-primary'}`} disabled={action.busy || !scim.ready} onClick={() => void create()}>
          <Icon icon={scim.token ? RefreshCw : KeyRound} />
          {scim.token ? t('scim.rotate') : t('scim.create')}
        </button>
        {scim.token && (
          <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => void remove()}>
            <Icon icon={Trash2} />
            {t('scim.remove')}
          </button>
        )}
      </div>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}
