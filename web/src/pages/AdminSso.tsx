import { useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { admin, type Role, type SsoInput, type SsoRule, type SsoSettings } from '../api';
import { t, type MessageKey } from '../i18n';
import { confirmAction, CopyButton, ErrorText, Icon, useAction } from '../ui';

const ROLES: Role[] = ['lead', 'editor', 'viewer'];

/**
 * The organization's single sign-on (OpenID Connect): its identity provider,
 * the email domains that sign in with it, and rules that give teams by the
 * provider's groups. Saving checks that the provider answers.
 */
export function SsoSetting(props: {
  org: string;
  sso: SsoSettings | null;
  redirectUri: string;
  teams: { id: string; name: string }[];
  reload: () => Promise<void> | void;
}) {
  const { sso } = props;
  const action = useAction();
  const [editing, setEditing] = useState(false);

  const remove = async () => {
    if (!(await confirmAction(t('sso.confirmRemove'), { danger: true, confirm: t('sso.remove') }))) return;
    void action.run(async () => {
      await admin.removeSso(props.org);
      await props.reload();
    });
  };

  return (
    <div className="panel">
      <h2>{t('sso.title')}</h2>
      <p className="muted">{t('sso.intro')}</p>
      {sso && !editing && (
        <div className="sso-summary">
          <div className="row">
            <span className={`tag${sso.enabled ? ' good' : ''}`}>{sso.enabled ? t('sso.on') : t('sso.off')}</span>
            {sso.required && <span className="tag">{t('sso.requiredTag')}</span>}
            <strong>{sso.label}</strong>
          </div>
          <dl className="sso-facts">
            <dt>{t('sso.issuer')}</dt>
            <dd>
              <code>{sso.issuer}</code>
            </dd>
            <dt>{t('sso.domains')}</dt>
            <dd>{sso.domains.join(', ')}</dd>
            <dt>{t('sso.rules')}</dt>
            <dd>
              {sso.rules.length
                ? sso.rules.map((r) => t('sso.ruleText', { group: r.group === '*' ? t('sso.everyone') : r.group, team: props.teams.find((x) => x.id === r.team)?.name ?? r.team, role: t(`role.${r.role}` as MessageKey) })).join(' · ')
                : t('sso.noRules')}
            </dd>
          </dl>
          <div className="row">
            <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => setEditing(true)}>
              <Icon icon={Pencil} />
              {t('sso.edit')}
            </button>
            <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => void remove()}>
              <Icon icon={Trash2} />
              {t('sso.remove')}
            </button>
          </div>
        </div>
      )}
      {!sso && !editing && (
        <button type="button" className="btn btn-small" onClick={() => setEditing(true)}>
          {t('sso.setUp')}
        </button>
      )}
      {editing && (
        <SsoForm
          org={props.org}
          sso={sso}
          redirectUri={props.redirectUri}
          teams={props.teams}
          onCancel={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await props.reload();
          }}
        />
      )}
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

function SsoForm(props: {
  org: string;
  sso: SsoSettings | null;
  redirectUri: string;
  teams: { id: string; name: string }[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const s = props.sso;
  const action = useAction();
  const [form, setForm] = useState<SsoInput>({
    issuer: s?.issuer ?? '',
    client_id: s?.client_id ?? '',
    client_secret: '',
    label: s?.label ?? '',
    domains: s?.domains.join(', ') ?? '',
    groups_claim: s?.groups_claim ?? 'groups',
    rules: s?.rules ?? [],
    required: s?.required ?? false,
    enabled: s?.enabled ?? true,
  });
  const set = (patch: Partial<SsoInput>) => setForm((f) => ({ ...f, ...patch }));
  const setRule = (i: number, patch: Partial<SsoRule>) => set({ rules: form.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      await admin.saveSso(props.org, form);
      await props.onSaved();
    });
  };

  return (
    <form className="sso-form stack" onSubmit={submit} aria-label={t('sso.title')}>
      <div className="field">
        <span>{t('sso.redirect')}</span>
        <div className="row">
          <code className="sso-redirect">{props.redirectUri}</code>
          <CopyButton text={props.redirectUri} />
        </div>
        <span className="muted small">{t('sso.redirectHint')}</span>
      </div>
      <label className="field">
        <span>{t('sso.label')}</span>
        <input value={form.label} maxLength={40} required onChange={(e) => set({ label: e.target.value })} placeholder={t('sso.labelPlaceholder')} />
      </label>
      <div className="field">
        <label className="field">
          <span>{t('sso.issuer')}</span>
          <input
            value={form.issuer}
            required
            spellCheck={false}
            aria-describedby="sso-issuer-hint"
            onChange={(e) => set({ issuer: e.target.value })}
            placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
          />
        </label>
        <span id="sso-issuer-hint" className="muted small">
          {t('sso.issuerHint')}
        </span>
      </div>
      <div className="sso-pair">
        <label className="field">
          <span>{t('sso.clientId')}</span>
          <input value={form.client_id} required spellCheck={false} onChange={(e) => set({ client_id: e.target.value })} />
        </label>
        <label className="field">
          <span>{t('sso.clientSecret')}</span>
          <input
            type="password"
            autoComplete="new-password"
            value={form.client_secret}
            required={!s?.has_secret}
            onChange={(e) => set({ client_secret: e.target.value })}
            placeholder={s?.has_secret ? t('sso.secretKept') : ''}
          />
        </label>
      </div>
      <div className="field">
        <label className="field">
          <span>{t('sso.domains')}</span>
          <input
            value={form.domains}
            required
            spellCheck={false}
            autoCapitalize="none"
            aria-describedby="sso-domains-hint"
            onChange={(e) => set({ domains: e.target.value })}
            placeholder="example.com, example.org"
          />
        </label>
        <span id="sso-domains-hint" className="muted small">
          {t('sso.domainsHint')}
        </span>
      </div>
      <fieldset className="sso-rules">
        <legend>{t('sso.rules')}</legend>
        <p className="muted small">{t('sso.rulesHint')}</p>
        {form.rules.map((r, i) => (
          <div key={i} className="sso-rule">
            <input aria-label={t('sso.group', { n: i + 1 })} value={r.group} spellCheck={false} onChange={(e) => setRule(i, { group: e.target.value })} placeholder={t('sso.groupPlaceholder')} />
            <select aria-label={t('sso.team', { n: i + 1 })} value={r.team} onChange={(e) => setRule(i, { team: e.target.value })}>
              {props.teams.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
            <select aria-label={t('sso.role', { n: i + 1 })} value={r.role} onChange={(e) => setRule(i, { role: e.target.value as Role })}>
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {t(`role.${role}` as MessageKey)}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-icon btn-ghost btn-small" aria-label={t('sso.removeRule', { n: i + 1 })} onClick={() => set({ rules: form.rules.filter((_, j) => j !== i) })}>
              <Icon icon={X} />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn btn-small"
          disabled={!props.teams.length}
          onClick={() => set({ rules: [...form.rules, { group: '', team: props.teams[0]?.id ?? '', role: 'viewer' }] })}
        >
          <Icon icon={Plus} />
          {t('sso.addRule')}
        </button>
        <label className="field inline">
          <span>{t('sso.groupsClaim')}</span>
          <input value={form.groups_claim} spellCheck={false} onChange={(e) => set({ groups_claim: e.target.value })} />
        </label>
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        {t('sso.enabled')}
      </label>
      <label className="check">
        <input type="checkbox" checked={form.required} onChange={(e) => set({ required: e.target.checked })} />
        {t('sso.required')}
      </label>
      <ErrorText>{action.error}</ErrorText>
      <div className="row">
        <button type="submit" className="btn btn-primary btn-small" disabled={action.busy}>
          {action.busy ? t('sso.checking') : t('sso.save')}
        </button>
        <button type="button" className="btn btn-ghost btn-small" onClick={props.onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}
