import { useCallback, useState, type FormEvent } from 'react';
import { admin, RETENTION_CHOICES, type Delivery, type Retention } from '../api';
import { plural, t, type MessageKey } from '../i18n';
import { Link } from '../router';
import { DeliveryNote, ErrorText, useAction, useLoad, confirmAction } from '../ui';
import { PendingInvitations } from './AdminTeam';
import { AssistantSettings } from './AdminAssistant';
import { AuditLog } from './AdminAudit';
import { DesignSystemsSetting } from './AdminDesignSystems';
import { SsoSetting } from './AdminSso';
import { ScimSetting } from './AdminScim';

/** Share links on or off for every team of the organization; while off, the links that exist stop working. */
function ShareLinksSetting({ org, enabled, active, reload }: { org: string; enabled: boolean; active: number; reload: () => Promise<void> | void }) {
  const action = useAction();
  const toggle = async () => {
    if (enabled && !(await confirmAction(t('org.share.confirmOff', { n: active }), { danger: true, confirm: t('org.share.turnOff') }))) return;
    void action.run(async () => {
      await admin.setShareLinks(org, !enabled);
      await reload();
    });
  };
  return (
    <div className="panel">
      <h2>{t('org.share.title')}</h2>
      <p className="muted">{t('org.share.intro')}</p>
      <div className="row">
        <span className={`tag${enabled ? ' good' : ''}`}>{enabled ? t('org.share.on') : t('org.share.off')}</span>
        <span className="muted small">{plural(active, 'org.share.active.one', 'org.share.active.other')}</span>
        <button type="button" className="btn btn-small" disabled={action.busy} onClick={toggle}>
          {enabled ? t('org.share.turnOff') : t('org.share.turnOn')}
        </button>
      </div>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

/** Two-step sign-in required of the organization's members who sign in with a password: they set it up at their next sign-in. */
function TwoFactorSetting({ org, required, reload }: { org: string; required: boolean; reload: () => Promise<void> | void }) {
  const action = useAction();
  const toggle = async () => {
    if (!required && !(await confirmAction(t('org.tf.confirmOn'), { confirm: t('org.tf.turnOn') }))) return;
    void action.run(async () => {
      await admin.setTwoFactorRequired(org, !required);
      await reload();
    });
  };
  return (
    <div className="panel">
      <h2>{t('org.tf.title')}</h2>
      <p className="muted">{t('org.tf.intro')}</p>
      <div className="row">
        <span className={`tag${required ? ' good' : ''}`}>{required ? t('org.tf.on') : t('org.tf.off')}</span>
        <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => void toggle()}>
          {required ? t('org.tf.turnOff') : t('org.tf.turnOn')}
        </button>
      </div>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

/**
 * How long the organization keeps what its people asked and did: the
 * assistant's conversations (with their evidence and files), the query log
 * and the activity log. Each change applies at the next hourly sweep.
 */
export function RetentionSetting({ org, retention, reload }: { org: string; retention: Retention; reload: () => Promise<void> | void }) {
  const action = useAction();
  const kinds = Object.keys(RETENTION_CHOICES) as (keyof Retention)[];
  const choose = async (kind: keyof Retention, value: number | null) => {
    // Shorter than now deletes what is older at the next sweep, for good: said before.
    const now = retention[kind];
    if (value !== null && (now === null || value < now) && !(await confirmAction(t('org.keep.confirmShorter', { what: t(`org.keep.what.${kind}` as MessageKey), time: keepFor(value) }), { confirm: t('org.keep.shorten'), danger: true }))) {
      return;
    }
    void action.run(async () => {
      await admin.setRetention(org, { [kind]: value });
      await reload();
    });
  };
  return (
    <div className="panel">
      <h2>{t('org.keep.title')}</h2>
      <p className="muted">{t('org.keep.intro')}</p>
      <div className="stack-tight keep-fields">
        {kinds.map((kind) => (
          <label key={kind} className="field inline">
            <span>{t(`org.keep.${kind}` as MessageKey)}</span>
            <select
              value={retention[kind] === null ? '' : String(retention[kind])}
              disabled={action.busy}
              onChange={(e) => void choose(kind, e.target.value === '' ? null : Number(e.target.value))}
            >
              {RETENTION_CHOICES[kind].map((v) => (
                <option key={String(v)} value={v === null ? '' : String(v)}>
                  {v === null ? t('org.keep.always') : keepFor(v)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p className="muted small">{t('org.keep.hint')}</p>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

/** A length in days as people say it: 30 days, 6 months, 1 year, 5 years. */
function keepFor(days: number): string {
  if (days % 365 === 0) return plural(days / 365, 'org.keep.years.one', 'org.keep.years.other');
  if (days % 30 === 0 && days < 365) return plural(days / 30, 'org.keep.months.one', 'org.keep.months.other');
  return plural(days, 'org.keep.days.one', 'org.keep.days.other');
}

/**
 * Email domains scheduled deliveries may go to outside the teams. None: members
 * only. Taking a domain out stops its addresses getting deliveries; they stay
 * listed, and get them again if it comes back.
 */
export function DeliveryDomainsSetting({ org, domains, outside, reload }: { org: string; domains: string[]; outside: number; reload: () => Promise<void> | void }) {
  const action = useAction();
  const [text, setText] = useState(domains.join(', '));
  const [saved, setSaved] = useState(false);
  const save = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    void action.run(async () => {
      setText((await admin.setDeliveryDomains(org, text)).domains.join(', '));
      setSaved(true);
      await reload();
    });
  };
  return (
    <div className="panel">
      <h2>{t('org.outside.title')}</h2>
      <p className="muted">{t('org.outside.intro')}</p>
      <form className="stack" onSubmit={save}>
        <label className="field">
          <span>{t('org.outside.domains')}</span>
          <input
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
            placeholder="example.com, partner.org"
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <span className="muted small">{domains.length ? plural(outside, 'org.outside.count.one', 'org.outside.count.other') : t('org.outside.none')}</span>
        <div className="row">
          <button type="submit" className="btn btn-small" disabled={action.busy}>
            {t('org.outside.save')}
          </button>
          {saved && <span className="muted small">{t('org.outside.saved')}</span>}
        </div>
      </form>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

/** An organization: its admins and its teams. */
export function AdminOrganization({ org, onChanged }: { org: string; onChanged: () => Promise<void> }) {
  const { data, error, reload } = useLoad(() => admin.organization(org), [org]);
  const orgAudit = useCallback((before?: number) => admin.organizationAudit(org, before), [org]);
  const [email, setEmail] = useState('');
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [teamName, setTeamName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string; newId: string } | null>(null);
  const action = useAction();

  if (error) return <div className="empty">{error}</div>;
  if (!data) return <div className="center muted">{t('app.loading')}</div>;

  const invite = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      setDelivery(await admin.inviteAdmin(org, email));
      setEmail('');
      await reload();
    });
  };

  const createTeam = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      await admin.createTeam(org, teamName);
      setTeamName('');
      await reload();
      await onChanged();
    });
  };

  const saveRename = (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    void action.run(async () => {
      await admin.renameTeam(org, editing.id, { name: editing.name, ...(editing.newId !== editing.id ? { id: editing.newId } : {}) });
      setEditing(null);
      await reload();
      await onChanged();
    });
  };

  return (
    <section className="page">
      <div className="crumbs">
        <Link href="/admin">{t('admin.title')}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>{data.name}</h1>
          <p className="muted">{t('org.subtitle')}</p>
        </div>
      </div>
      <ErrorText>{action.error}</ErrorText>

      <div className="panel">
        <h2>{t('org.teams')}</h2>
        {data.teams.length === 0 ? (
          <p className="muted">{t('org.noTeams')}</p>
        ) : (
          <ul className="link-list">
            {data.teams.map((team) =>
              editing?.id === team.id ? (
                <li key={team.id}>
                  <form className="row grow" onSubmit={saveRename}>
                    <label className="field grow">
                      <span>{t('org.teamName')}</span>
                      <input required value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                    </label>
                    <label className="field">
                      <span>{t('org.teamId')}</span>
                      <input
                        required
                        pattern="[a-z0-9]+(-[a-z0-9]+)*"
                        value={editing.newId}
                        onChange={(e) => setEditing({ ...editing, newId: e.target.value })}
                        aria-describedby="team-id-hint"
                      />
                    </label>
                    <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
                      {t('common.save')}
                    </button>
                    <button type="button" className="btn btn-ghost field-button" onClick={() => setEditing(null)}>
                      {t('common.cancel')}
                    </button>
                    <p id="team-id-hint" className="muted small full">
                      {t('org.teamIdHint')}
                    </p>
                  </form>
                </li>
              ) : (
                <li key={team.id}>
                  <Link href={`/admin/t/${data.id}/${team.id}`}>{team.name}</Link>
                  <span className="muted small">
                    {t('org.teamMeta', { members: team.members, leads: team.leads.join(', ') || t('org.noLeads') })}
                  </span>
                  <button type="button" className="btn btn-small btn-ghost" onClick={() => setEditing({ id: team.id, name: team.name, newId: team.id })}>
                    {t('org.rename')}
                  </button>
                </li>
              ),
            )}
          </ul>
        )}
        <form className="row" onSubmit={createTeam}>
          <label className="field grow">
            <span>{t('org.newTeam')}</span>
            <input required maxLength={120} value={teamName} onChange={(e) => setTeamName(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            {t('common.create')}
          </button>
        </form>
        <p className="muted small">{t('org.leadsHint')}</p>
      </div>

      <div className="panel">
        <h2>{t('org.admins')}</h2>
        <ul className="link-list">
          {data.admins.map((a) => (
            <li key={a.email}>
              <span>
                <strong>{a.name}</strong> <span className="muted small">{a.email}</span>
              </span>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                disabled={action.busy}
                onClick={async () => {
                  if (!(await confirmAction(t('org.confirmRemoveAdmin', { name: a.name, organization: data.name }), { danger: true, confirm: t('common.remove') }))) return;
                  void action.run(async () => {
                    await admin.removeAdmin(org, a.email);
                    await reload();
                    await onChanged();
                  });
                }}
              >
                {t('common.remove')}
              </button>
            </li>
          ))}
        </ul>
        {delivery && <DeliveryNote delivery={delivery} onClose={() => setDelivery(null)} />}
        <form className="row" onSubmit={invite}>
          <label className="field grow">
            <span>{t('org.inviteAdmin')}</span>
            <input type="email" required placeholder={t('common.emailPlaceholder')} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            {data.mail ? t('invite.send') : t('invite.createLink')}
          </button>
        </form>
        <PendingInvitations
          invitations={data.invitations}
          busy={action.busy}
          onRenew={(id) => void action.run(async () => {
            setDelivery(await admin.renewAdminInvitation(org, id));
            await reload();
          })}
          onWithdraw={(id) => void action.run(async () => {
            await admin.withdrawAdminInvitation(org, id);
            await reload();
          })}
          mail={data.mail}
        />
      </div>

      <AssistantSettings org={org} />
      <ShareLinksSetting org={org} enabled={data.share_links} active={data.active_share_links} reload={reload} />
      <TwoFactorSetting org={org} required={data.require_two_factor ?? false} reload={reload} />
      {data.retention && <RetentionSetting org={org} retention={data.retention} reload={reload} />}
      <DeliveryDomainsSetting org={org} domains={data.delivery_domains} outside={data.outside_recipients} reload={reload} />
      <SsoSetting org={org} sso={data.sso} redirectUri={data.sso_redirect_uri} teams={data.teams.map((x) => ({ id: x.id, name: x.name }))} reload={reload} />
      {data.scim && <ScimSetting org={org} scim={data.scim} reload={reload} />}
      <DesignSystemsSetting org={org} systems={data.design_systems} themes={data.plugin_themes ?? []} reload={reload} />
      <AuditLog load={orgAudit} showTeam title={t('audit.title')} />
    </section>
  );
}
