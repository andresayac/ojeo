import { useCallback, useState, type FormEvent } from 'react';
import { AppWindow, Blocks, BookOpen, Database, FileCode2, History, Plug, Puzzle, Shapes, Users, type LucideIcon } from 'lucide-react';
import { admin, installationExtras, type DatabaseAgent, type Delivery, type Invitation, type Me, type Role, type TeamAdmin } from '../api';
import { currentLanguage, plural, relativeTime, t, type MessageKey } from '../i18n';
import { Link, useLocation } from '../router';
import { confirmAction, DeliveryNote, ErrorText, formatDate, Icon, Notice, useAction, useLoad, WarnTag } from '../ui';
import { AssistantUsage } from './AdminAssistant';
import { Guides } from './AdminGuides';
import { GuideReader } from './GuideReader';
import { SHOW_PARAM, SHOW_UNMENTIONED } from '../guideReader';
import { Datasets } from './AdminDatasets';
import { CONNECTION_KIND_NAMES, connectionKind, type ConnectionKind } from '../../../src/shared/connection-kind';
import { AuditLog } from './AdminAudit';
import { AreaAccess } from './AreaAccess';
import { OwnComponents } from './AdminComponents';
import { Apps } from './AdminApps';
import { Extracts } from './AdminExtracts';
import { AdminPages } from './AdminPages';
import { AgentsPanel } from './AdminAgents';

const ROLES: Role[] = ['lead', 'editor', 'viewer'];
/** Offered while typing; any ISO 4217 code works. */
const COMMON_CURRENCIES = ['USD', 'EUR', 'GBP', 'MXN', 'COP', 'PEN', 'CLP', 'ARS', 'BRL', 'PYG', 'UYU', 'BOB', 'CAD', 'AUD', 'CHF', 'JPY', 'CNY', 'INR'];
const COMMON_LOCALES = ['es-ES', 'es-CO', 'es-MX', 'es-PE', 'es-AR', 'es-CL', 'es-PY', 'es-UY', 'es-EC', 'es-US', 'en-US', 'en-GB', 'pt-BR', 'pt-PT', 'fr-FR', 'de-DE', 'it-IT'];
const TIME_ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf('timeZone');
  } catch {
    return ['UTC', 'Europe/Madrid', 'America/Bogota', 'America/Lima', 'America/Mexico_City', 'America/Asuncion'];
  }
})();

/** How a figure, a date and "today" read with some regional settings, or null when they are not valid yet. */
function regionExample(currency: string, timeZone: string, locale: string): string | null {
  try {
    const money = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(1234567.891);
    const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(new Date());
    const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone }).format(new Date());
    return t('team.region.example', { money, date, time });
  } catch {
    return null;
  }
}

function localeName(code: string): string {
  try {
    return new Intl.DisplayNames([currentLanguage()], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** Where the team works: the currency of its money, its "today" and how its numbers and dates read. */
function TeamRegionForm({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> | void }) {
  const [currency, setCurrency] = useState(data.region.currency ?? '');
  const [timeZone, setTimeZone] = useState(data.region.time_zone ?? '');
  const [locale, setLocale] = useState(data.region.locale ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const d = data.region_defaults;
  const wanted = { currency: currency.trim().toUpperCase() || null, time_zone: timeZone.trim() || null, locale: locale.trim() || null };
  const changed = wanted.currency !== data.region.currency || wanted.time_zone !== data.region.time_zone || wanted.locale !== data.region.locale;
  const example = regionExample(wanted.currency ?? d.currency, wanted.time_zone ?? d.time_zone, wanted.locale ?? d.locale);
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setSaved(false);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      await admin.setTeamRegion(team, wanted);
      await reload();
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="team-region" onSubmit={(e) => void save(e)} aria-label={t('team.region.title')}>
      <div className="team-region-fields">
        <label className="field">
          <span>{t('team.currency.label')}</span>
          <input value={currency} onChange={edit(setCurrency)} list="team-currencies" maxLength={3} placeholder={d.currency} className="code" />
        </label>
        <label className="field">
          <span>{t('team.region.timeZone')}</span>
          <input value={timeZone} onChange={edit(setTimeZone)} list="team-time-zones" placeholder={d.time_zone} />
        </label>
        <label className="field">
          <span>{t('team.region.locale')}</span>
          <input value={locale} onChange={edit(setLocale)} list="team-locales" placeholder={d.locale} />
        </label>
        <button type="submit" className="btn btn-small" disabled={busy || !changed}>
          {t('team.currency.save')}
        </button>
      </div>
      <datalist id="team-currencies">
        {COMMON_CURRENCIES.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <datalist id="team-time-zones">
        {TIME_ZONES.map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
      <datalist id="team-locales">
        {COMMON_LOCALES.map((l) => (
          <option key={l} value={l}>
            {localeName(l)}
          </option>
        ))}
      </datalist>
      <p className="small" role="status">
        {saved ? t('team.region.saved') : example ? example : t('team.region.invalid')}
      </p>
      <p className="muted small">{t('team.region.hint')}</p>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

/** The design system the team's dashboards are drawn with, one of its organization's; saved as soon as it is picked. */
export function TeamDesignForm({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> | void }) {
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const { systems } = data.design;
  return (
    <div className="team-region" role="group" aria-label={t('team.design.title')}>
      {systems.length ? (
        <label className="field inline">
          <span>{t('team.design.title')}</span>
          <select
            value={data.design.default ?? ''}
            disabled={action.busy}
            onChange={(e) => {
              const design = e.target.value || null;
              setSaved(false);
              void action.run(async () => {
                await admin.setTeamDesignSystem(team, design);
                await reload();
                setSaved(true);
              });
            }}
          >
            <option value="">{t('team.design.platform')}</option>
            {systems.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <p className="muted small" role="status">
        {saved ? t('team.design.saved') : systems.length ? t('team.design.intro') : t('team.design.none')}
      </p>
      <ErrorText>{action.error}</ErrorText>
    </div>
  );
}

const TABS = ['members', 'areas', 'connections', 'datasets', 'apps', 'plugins', 'components', 'pages', 'guides', 'activity'] as const;
type Tab = (typeof TABS)[number];

/** The sections, grouped the way people look for them, each with its icon. */
const GROUPS: { key: string; tabs: { tab: Tab; icon: LucideIcon }[] }[] = [
  { key: 'people', tabs: [{ tab: 'members', icon: Users }, { tab: 'areas', icon: Shapes }] },
  { key: 'data', tabs: [{ tab: 'connections', icon: Plug }, { tab: 'datasets', icon: Database }, { tab: 'apps', icon: AppWindow }] },
  { key: 'assistant', tabs: [{ tab: 'plugins', icon: Puzzle }, { tab: 'components', icon: Blocks }, { tab: 'pages', icon: FileCode2 }, { tab: 'guides', icon: BookOpen }] },
  { key: 'record', tabs: [{ tab: 'activity', icon: History }] },
];

/** A team's administration: members, areas, connections, plugins and the assistant's guides. */
export function AdminTeam({ team, me, onChanged }: { team: string; me: Me; onChanged: () => Promise<void> }) {
  const { query } = useLocation();
  const tab: Tab = (TABS as readonly string[]).includes(query.get('tab') ?? '') ? (query.get('tab') as Tab) : 'members';
  const { data, error, reload } = useLoad(() => admin.team(team), [team]);
  const teamAudit = useCallback((before?: number) => admin.teamAudit(team, before), [team]);

  if (error) return <div className="empty">{error}</div>;
  if (!data) return <div className="center muted">{t('app.loading')}</div>;

  const refresh = async () => {
    await reload();
    await onChanged();
  };
  // A guide opened to read takes the page: the document gets the room the sections' index would take.
  const reading = tab === 'guides' ? query.get('guide') : null;
  if (reading) {
    return (
      <section className="page wide guide-page">
        <div className="crumbs">
          <Link href="/admin">{t('admin.title')}</Link>
          {data.can_manage_organization && (
            <>
              {' / '}
              <Link href={`/admin/o/${data.organization.id}`}>{data.organization.name}</Link>
            </>
          )}
          {' / '}
          <Link href={`/admin/t/${team}`}>{data.name}</Link>
          {' / '}
          <Link href={`/admin/t/${team}?tab=guides`}>{t('team.tab.guides')}</Link>
        </div>
        <GuideReader
          team={team}
          name={reading}
          file={query.get('file')}
          unmentioned={query.get(SHOW_PARAM) === SHOW_UNMENTIONED}
          summary={data.guides.find((g) => g.name === reading)}
          reload={reload}
        />
      </section>
    );
  }

  const counts: Partial<Record<Tab, number>> = {
    members: data.members.length,
    areas: data.areas.length,
    connections: data.connections.length,
    datasets: data.datasets.length,
    plugins: data.plugins.filter((p) => p.enabled).length,
    // Components waiting for a lead's review.
    ...(data.own_components.some((c) => c.pending) ? { components: data.own_components.filter((c) => c.pending).length } : {}),
    guides: data.guides.length,
    // Tools of the team's applications waiting for a lead.
    ...(data.apps_waiting > 0 ? { apps: data.apps_waiting } : {}),
    // Pages made outside the platform waiting for a lead.
    ...(data.pages_waiting > 0 ? { pages: data.pages_waiting } : {}),
  };

  return (
    <section className="page">
      <div className="crumbs">
        <Link href="/admin">{t('admin.title')}</Link>
        {data.can_manage_organization && (
          <>
            {' / '}
            <Link href={`/admin/o/${data.organization.id}`}>{data.organization.name}</Link>
          </>
        )}
      </div>
      <div className="page-head">
        <div>
          <h1>{data.name}</h1>
          <p className="muted">{t('team.subtitle', { organization: data.organization.name })}</p>
          <AssistantUsage usage={data.ai} />
          <TeamRegionForm team={team} data={data} reload={reload} />
          <TeamDesignForm team={team} data={data} reload={reload} />
        </div>
      </div>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t('team.sections')}>
          {GROUPS.map((g) => (
            <div key={g.key} className="nav-group">
              <p className="nav-label">{t(`team.group.${g.key}` as MessageKey)}</p>
              {g.tabs.map(({ tab: key, icon }) => {
                const n = counts[key];
                return (
                  <Link
                    key={key}
                    href={`/admin/t/${team}${key === 'members' ? '' : `?tab=${key}`}`}
                    className="nav-item"
                    aria-current={tab === key ? 'page' : undefined}
                  >
                    <Icon icon={icon} />
                    <span className="nav-text">{t(`team.tab.${key}` as MessageKey)}</span>
                    {n !== undefined && <span className="count">{n}</span>}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          {tab === 'members' && <Members team={team} data={data} me={me} reload={refresh} />}
          {tab === 'areas' && <Areas team={team} data={data} reload={reload} />}
          {tab === 'connections' && <Connections team={team} data={data} reload={reload} active={me.active_team === team} />}
          {tab === 'datasets' && (
            <>
              <Datasets team={team} data={data} reload={reload} />
              <Extracts team={team} datasets={data.datasets.map((d) => d.name)} />
            </>
          )}
          {tab === 'apps' && <Apps team={team} reload={reload} />}
          {tab === 'plugins' && <Plugins team={team} data={data} reload={reload} />}
          {tab === 'components' && <OwnComponents team={team} data={data} reload={reload} />}
          {tab === 'pages' && <AdminPages team={team} reload={reload} />}
          {tab === 'guides' && <Guides team={team} data={data} reload={reload} />}
          {tab === 'activity' && <AuditLog load={teamAudit} showTeam={false} title={t('team.tab.activity')} />}
        </div>
      </div>
    </section>
  );
}

export function PendingInvitations(props: {
  invitations: Invitation[];
  busy: boolean;
  mail: boolean;
  onRenew: (id: string) => void;
  onWithdraw: (id: string) => void;
}) {
  if (!props.invitations.length) return null;
  return (
    <div className="stack">
      <h3 className="subhead">{t('invite.pending')}</h3>
      <ul className="link-list">
        {props.invitations.map((inv) => (
          <li key={inv.id}>
            <span>
              <strong>{inv.email}</strong>
              {inv.role && <span className="muted small"> · {t(`role.${inv.role}` as MessageKey)}</span>}
            </span>
            {inv.expired ? (
              <WarnTag>{t('invite.expiredTag')}</WarnTag>
            ) : (
              <span className="muted small">{t('invite.pendingMeta', { inviter: inv.invitedBy ?? '—', date: formatDate(inv.expiresAt) })}</span>
            )}
            <span className="row">
              <button type="button" className="btn btn-small" disabled={props.busy} onClick={() => props.onRenew(inv.id)}>
                {props.mail ? t('invite.resend') : t('invite.newLink')}
              </button>
              <button type="button" className="btn btn-small btn-ghost" disabled={props.busy} onClick={() => props.onWithdraw(inv.id)}>
                {t('invite.withdraw')}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------ members

function Members({ team, data, me, reload }: { team: string; data: TeamAdmin; me: Me; reload: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const action = useAction();
  const areaName = (id: string) => data.areas.find((a) => a.id === id)?.name ?? id;

  const invite = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      setDelivery(await admin.invite(team, email, role));
      setEmail('');
      await reload();
    });
  };

  return (
    <>
      <div className="panel">
        <h2>{t('team.invite.title')}</h2>
        <form className="row" onSubmit={invite}>
          <label className="field grow">
            <span>{t('login.email')}</span>
            <input type="email" required placeholder={t('common.emailPlaceholder')} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('team.role')}</span>
            <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`role.${r}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
            {data.mail ? t('invite.send') : t('invite.createLink')}
          </button>
        </form>
        <p className="muted small">{t('team.rolesHint')}</p>
        {delivery && <DeliveryNote delivery={delivery} onClose={() => setDelivery(null)} />}
        <PendingInvitations
          invitations={data.invitations}
          busy={action.busy}
          mail={data.mail}
          onRenew={(id) => void action.run(async () => {
            setDelivery(await admin.renewInvitation(team, id));
            await reload();
          })}
          onWithdraw={(id) => void action.run(async () => {
            await admin.withdrawInvitation(team, id);
            await reload();
          })}
        />
      </div>

      <div className="panel">
        <h2>{t('team.members.title', { n: data.members.length })}</h2>
        <ErrorText>{action.error}</ErrorText>
        <div className="table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t('admin.people.person')}</th>
                <th>{t('team.role')}</th>
                <th>{t('team.tab.areas')}</th>
                <th aria-label={t('common.actions')} />
              </tr>
            </thead>
            <tbody>
              {data.members.map((m) => (
                <tr key={m.email}>
                  <td>
                    <div className="stack-tight">
                      <strong>
                        {m.name}
                        {m.email === me.user.email && <span className="muted"> ({t('team.you')})</span>}
                      </strong>
                      <span className="muted small">{m.email}</span>
                      {!m.active && <WarnTag>{t('admin.people.noPassword')}</WarnTag>}
                      {m.sso && (
                        <span className="tag" title={t('team.ssoMemberHint')}>
                          {t('team.ssoMember')}
                        </span>
                      )}
                      {m.two_factor && (
                        <span className="row nowrap">
                          <span className="tag good" title={t('team.tfHint')}>
                            {t('team.tf')}
                          </span>
                          {/* Someone who lost their phone and their recovery codes: an organization admin takes it off. */}
                          {data.can_manage_organization && m.email !== me.user.email && (
                            <button
                              type="button"
                              className="btn btn-small btn-ghost"
                              disabled={action.busy}
                              onClick={async () => {
                                if (!(await confirmAction(t('team.tfResetConfirm', { name: m.name }), { danger: true, confirm: t('team.tfReset') }))) return;
                                void action.run(async () => {
                                  await admin.resetTwoFactor(team, m.email);
                                  await reload();
                                });
                              }}
                            >
                              {t('team.tfReset')}
                            </button>
                          )}
                        </span>
                      )}
                    </div>
                  </td>
                  <td>
                    <select
                      aria-label={t('team.roleOf', { name: m.name })}
                      value={m.role}
                      disabled={action.busy}
                      onChange={async (e) => {
                        const next = e.target.value as Role;
                        const roleName = t(`role.${next}` as MessageKey).toLowerCase();
                        // Changing one's own role, or taking a lead's away, can lock people out: it is asked first.
                        // The select shows the saved role until then, so cancelling leaves it as it was.
                        if (m.email === me.user.email && !(await confirmAction(t('team.role.confirmSelf', { role: roleName }), { danger: true, confirm: t('team.role.change') }))) return;
                        if (
                          m.email !== me.user.email &&
                          m.role === 'lead' &&
                          next !== 'lead' &&
                          !(await confirmAction(t('team.role.confirmLead', { name: m.name, team: data.name, role: roleName }), { danger: true, confirm: t('team.role.change') }))
                        )
                          return;
                        void action.run(async () => {
                          await admin.setRole(team, m.email, next);
                          await reload();
                        });
                      }}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {t(`role.${r}` as MessageKey)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="muted small">{m.areas.map(areaName).join(', ') || '—'}</td>
                  <td className="actions">
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      disabled={action.busy}
                      onClick={async () => {
                        if (!(await confirmAction(t('team.confirmRemove', { name: m.name, team: data.name }), { danger: true, confirm: t('common.remove') }))) return;
                        void action.run(async () => {
                          await admin.removeMember(team, m.email);
                          await reload();
                        });
                      }}
                    >
                      {t('common.remove')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

// -------------------------------------------------------------------- areas

function Areas({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [adding, setAdding] = useState<Record<string, string>>({});
  const action = useAction();
  const personName = (email: string) => data.members.find((m) => m.email === email)?.name ?? email;

  const create = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      await admin.createArea(team, name);
      setName('');
      await reload();
    });
  };

  return (
    <div className="panel">
      <h2>{t('team.tab.areas')}</h2>
      <p className="muted">{t('team.areas.intro')}</p>
      <ErrorText>{action.error}</ErrorText>
      {data.areas.length === 0 && <p className="muted">{t('team.areas.empty')}</p>}
      <ul className="area-list">
        {data.areas.map((area) => {
          const candidates = data.members.filter((m) => !area.members.includes(m.email));
          // The person picked, while they are still someone to add; else the first who is.
          const wanted = adding[area.id];
          const pickedEmail = wanted && candidates.some((m) => m.email === wanted) ? wanted : candidates[0]?.email;
          return (
            <li key={area.id} className="stack">
              {renaming?.id === area.id ? (
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void action.run(async () => {
                      await admin.renameArea(team, area.id, renaming.name);
                      setRenaming(null);
                      await reload();
                    });
                  }}
                >
                  <label className="field grow">
                    <span>{t('team.areas.name')}</span>
                    <input required value={renaming.name} onChange={(e) => setRenaming({ ...renaming, name: e.target.value })} />
                  </label>
                  <button type="submit" className="btn btn-primary field-button">
                    {t('common.save')}
                  </button>
                  <button type="button" className="btn btn-ghost field-button" onClick={() => setRenaming(null)}>
                    {t('common.cancel')}
                  </button>
                </form>
              ) : (
                <div className="row spread">
                  <span>
                    <strong>{area.name}</strong>{' '}
                    <span className="muted small">{t('team.areas.meta', { people: area.members.length, dashboards: area.dashboards })}</span>
                  </span>
                  <span className="row">
                    <button type="button" className="btn btn-small btn-ghost" onClick={() => setRenaming({ id: area.id, name: area.name })}>
                      {t('org.rename')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      disabled={action.busy}
                      onClick={async () => {
                        if (!(await confirmAction(t('team.areas.confirmDelete', { name: area.name }), { danger: true, confirm: t('common.delete') }))) return;
                        void action.run(async () => {
                          await admin.deleteArea(team, area.id);
                          await reload();
                        });
                      }}
                    >
                      {t('common.delete')}
                    </button>
                  </span>
                </div>
              )}
              <div className="chips">
                {area.members.map((email) => (
                  <span key={email} className="person-chip">
                    {personName(email)}
                    <button
                      type="button"
                      aria-label={t('team.areas.removePerson', { name: personName(email), area: area.name })}
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await admin.removeFromArea(team, area.id, email);
                          await reload();
                        })
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
                {candidates.length > 0 && (
                  <form
                    className="row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const email = pickedEmail;
                      if (!email) return;
                      void action.run(async () => {
                        await admin.addToArea(team, area.id, email);
                        setAdding((now) => {
                          const { [area.id]: _done, ...rest } = now;
                          return rest;
                        });
                        await reload();
                      });
                    }}
                  >
                    <select
                      aria-label={t('team.areas.addTo', { area: area.name })}
                      value={pickedEmail}
                      onChange={(e) => setAdding((now) => ({ ...now, [area.id]: e.target.value }))}
                    >
                      {candidates.map((m) => (
                        <option key={m.email} value={m.email}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                    <button type="submit" className="btn btn-small" disabled={action.busy}>
                      {t('team.areas.add')}
                    </button>
                  </form>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <form className="row" onSubmit={create}>
        <label className="field grow">
          <span>{t('team.areas.new')}</span>
          <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
          {t('common.create')}
        </button>
      </form>
    </div>
  );
}

// -------------------------------------------------------------- connections

/**
 * The databases to choose from: the ones the credential reaches, and any the team uses that it no longer
 * reaches, marked so, to be unchecked (they cannot be checked again).
 */
function DatabasePicker({
  found,
  chosen,
  onChange,
  kind = 'clickhouse',
}: {
  found: string[];
  chosen: string[];
  onChange: (next: string[]) => void;
  kind?: ConnectionKind;
}) {
  const gone = chosen.filter((d) => !found.includes(d));
  return (
    <fieldset className="check-grid">
      {/* A PostgreSQL connection is to one database: the team chooses among its schemas. */}
      <legend>{t(kind === 'postgres' ? 'team.conn.chooseSchemas' : 'team.conn.choose')}</legend>
      {[...found, ...gone].map((db) => {
        const reachable = found.includes(db);
        return (
          <label key={db} className="check">
            <input
              type="checkbox"
              checked={chosen.includes(db)}
              disabled={!reachable && !chosen.includes(db)}
              onChange={(e) => onChange(e.target.checked ? [...chosen, db] : chosen.filter((d) => d !== db))}
            />
            <span>{db}</span>
            {!reachable && <WarnTag>{t('team.conn.unreachable')}</WarnTag>}
          </label>
        );
      })}
    </fieldset>
  );
}

function Connections({ team, data, reload, active }: { team: string; data: TeamAdmin; reload: () => Promise<void>; active: boolean }) {
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  return (
    <>
      <p className="muted">{t('team.conn.intro')}</p>
      {notice && (
        <Notice tone={notice.warn ? 'warn' : 'good'} onClose={() => setNotice(null)}>
          <p>{notice.text}</p>
        </Notice>
      )}
      {data.connections.length === 0 && !adding && <p className="muted">{t('team.conn.empty')}</p>}
      {data.connections.map((c) =>
        c.kind === 'files' ? (
          <FilesConnectionCard key={c.name} team={team} conn={c} areas={data.areas} reload={reload} active={active} />
        ) : (
          <ConnectionCard key={c.name} team={team} conn={c} areas={data.areas} agents={data.agents ?? []} reload={reload} setNotice={setNotice} />
        ),
      )}
      {adding ? (
        <NewConnection
          team={team}
          agents={data.agents ?? []}
          onDone={async (extra) => {
            setAdding(false);
            setNotice(extra.length ? { text: t('team.conn.extraWarn', { dbs: extra.join(', ') }), warn: true } : { text: t('team.conn.saved'), warn: false });
            await reload();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <div>
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            {t('team.conn.new')}
          </button>
        </div>
      )}
      <AgentsPanel team={team} agents={data.agents ?? []} reload={reload} />
    </>
  );
}

/** How the platform reaches a database: itself, or through one of the team's agents. */
function AgentChoice({ agents, value, onChange }: { agents: DatabaseAgent[]; value: string; onChange: (agent: string) => void }) {
  if (!agents.length && !value) return null;
  return (
    <div className="stack-tight">
      <label className="field">
        <span>{t('team.conn.reachedBy')}</span>
        <select value={value} onChange={(e) => onChange(e.target.value)} aria-describedby="conn-agent-hint">
          <option value="">{t('team.conn.direct')}</option>
          {agents.map((a) => (
            <option key={a.name} value={a.name}>
              {t(a.online ? 'team.conn.throughAgent' : 'team.conn.throughAgentOffline', { name: a.name })}
            </option>
          ))}
        </select>
      </label>
      <p id="conn-agent-hint" className="muted small">
        {t('team.conn.agentHint')}
      </p>
    </div>
  );
}

/** The connection of the team's imported files: its tables change by importing files, not by a credential. */
function FilesConnectionCard({
  team,
  conn,
  areas,
  reload,
  active,
}: {
  team: string;
  conn: TeamAdmin['connections'][number];
  areas: TeamAdmin['areas'];
  reload: () => Promise<void>;
  active: boolean;
}) {
  return (
    <div className="panel">
      <div className="row spread">
        <div className="stack-tight">
          <h2>
            {conn.name} <span className="tag">{t('team.conn.files')}</span>
          </h2>
          <span className="muted small">{t('team.conn.filesMeta')}</span>
          <Health health={conn.health} />
        </div>
        {active ? (
          <Link href="/files" className="btn btn-small">
            {t('team.conn.filesManage')}
          </Link>
        ) : (
          <span className="muted small">{t('team.conn.filesOther')}</span>
        )}
      </div>
      <AreaAccess team={team} conn={conn} areas={areas} reload={reload} />
    </div>
  );
}

/** The connection's recent queries: whether they work, how long they take, the last error. */
function Health({ health: h }: { health: TeamAdmin['connections'][number]['health'] | undefined }) {
  if (!h) return null;
  if (h.status === 'unused') return <span className="muted small">{t('team.conn.health.unused')}</span>;
  const lang = currentLanguage();
  return (
    <div className="conn-health small">
      <span className="row">
        {h.status === 'ok' ? <span className="tag good">{t('team.conn.health.ok')}</span> : <WarnTag>{t('team.conn.health.failing')}</WarnTag>}
        <span className="muted">
          {h.last_ok_at ? t('team.conn.health.lastOk', { when: relativeTime(h.last_ok_at) }) : t('team.conn.health.neverOk')}
          {' · '}
          {t('team.conn.health.day', {
            queries: plural(h.queries_24h, 'count.queries.one', 'count.queries.other', { n: h.queries_24h.toLocaleString(lang) }),
            errors: plural(h.errors_24h, 'count.failed.one', 'count.failed.other', { n: h.errors_24h.toLocaleString(lang) }),
          })}
          {h.median_ms_24h !== null ? ` · ${t('team.conn.health.median', { ms: h.median_ms_24h.toLocaleString(lang) })}` : ''}
        </span>
      </span>
      {h.last_error && h.last_error_at && (
        <details className={h.status === 'failing' ? 'conn-error open' : 'conn-error'} open={h.status === 'failing'}>
          <summary>{t('team.conn.health.lastError', { when: relativeTime(h.last_error_at) })}</summary>
          <pre>{h.last_error}</pre>
        </details>
      )}
    </div>
  );
}

function ConnectionCard({
  team,
  conn,
  areas,
  agents,
  reload,
  setNotice,
}: {
  team: string;
  conn: TeamAdmin['connections'][number];
  areas: TeamAdmin['areas'];
  agents: DatabaseAgent[];
  reload: () => Promise<void>;
  setNotice: (notice: { text: string; warn: boolean }) => void;
}) {
  const [mode, setMode] = useState<'view' | 'databases' | 'credential'>('view');
  const [found, setFound] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string[]>(conn.databases);
  const [cred, setCred] = useState({ url: conn.url, username: conn.username, password: '', agent: conn.agent ?? '' });
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const action = useAction();
  // A plugin's kind may have no user or password (a file): only its address changes.
  const added = installationExtras().kinds.find((k) => k.kind === conn.kind);
  const credentials = added?.credentials ?? true;

  const openDatabases = () =>
    void action.run(async () => {
      const r = await admin.checkConnection(team, { name: conn.name });
      setFound(r.databases);
      setChosen(conn.databases);
      setMode('databases');
    });

  const done = async (extra: string[]) => {
    setMode('view');
    setNotice(extra.length ? { text: t('team.conn.extraWarn', { dbs: extra.join(', ') }), warn: true } : { text: t('team.conn.saved'), warn: false });
    await reload();
  };

  return (
    <div className="panel">
      <div className="row spread">
        <div className="stack-tight">
          <h2>
            {conn.name} <span className="tag">{CONNECTION_KIND_NAMES[conn.kind as ConnectionKind] ?? added?.title ?? conn.kind}</span>
          </h2>
          <span className="muted small">
            {credentials ? t('team.conn.meta', { user: conn.username, url: conn.url }) : conn.url}
            {conn.agent ? ` · ${t('team.conn.viaAgent', { name: conn.agent })}` : ''}
          </span>
          <Health health={conn.health} />
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setTest(null);
                const r = await admin.testConnection(team, conn.name);
                setTest(
                  r.missing.length
                    ? { ok: false, text: t('team.conn.testMissing', { dbs: r.missing.join(', ') }) }
                    : { ok: true, text: t('team.conn.testOk') },
                );
              })
            }
          >
            {t('team.conn.test')}
          </button>
          <button type="button" className="btn btn-small" disabled={action.busy} onClick={openDatabases}>
            {t(conn.kind === 'postgres' ? 'team.conn.editSchemas' : 'team.conn.editDatabases')}
          </button>
          <button type="button" className="btn btn-small" onClick={() => setMode('credential')}>
            {t(credentials ? 'team.conn.editCredential' : 'team.conn.editAddress')}
          </button>
          <button
            type="button"
            className="btn btn-small btn-ghost"
            disabled={action.busy || conn.datasets > 0}
            title={conn.datasets > 0 ? t('team.conn.inUse', { n: conn.datasets }) : undefined}
            onClick={async () => {
              if (!(await confirmAction(t('team.conn.confirmDelete', { name: conn.name }), { danger: true, confirm: t('common.delete') }))) return;
              void action.run(async () => {
                await admin.deleteConnection(team, conn.name);
                await reload();
              });
            }}
          >
            {t('common.delete')}
          </button>
        </div>
      </div>
      <div className="chips">
        {conn.databases.map((d) => (
          <span key={d} className="tag accent">
            {d}
          </span>
        ))}
      </div>
      <p className="muted small">
        {t('team.conn.limits', { timeout: conn.timeout_s, rows: conn.max_rows.toLocaleString(currentLanguage()) })} ·{' '}
        {t('team.conn.datasets', { n: conn.datasets })}
      </p>
      {test && (
        <Notice tone={test.ok ? 'good' : 'warn'}>
          <p>{test.text}</p>
        </Notice>
      )}
      <ErrorText>{action.error}</ErrorText>
      <AreaAccess team={team} conn={conn} areas={areas} reload={reload} />

      {mode === 'databases' && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => done((await admin.updateConnection(team, conn.name, { databases: chosen })).extra));
          }}
        >
          <DatabasePicker found={found} chosen={chosen} onChange={setChosen} kind={conn.kind as ConnectionKind} />
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={action.busy || !chosen.length}>
              {t('common.save')}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMode('view')}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}

      {mode === 'credential' && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const { agent, ...rest } = cred;
              const reach = agents.length || conn.agent ? { agent } : {};
              await done((await admin.updateConnection(team, conn.name, { ...(credentials ? rest : { url: rest.url }), ...reach })).extra);
              setCred({ ...cred, password: '' });
            });
          }}
        >
          <div className="row">
            <label className="field grow">
              <span>{t('team.conn.url')}</span>
              <input required value={cred.url} onChange={(e) => setCred({ ...cred, url: e.target.value })} />
            </label>
            {credentials && (
              <>
                <label className="field">
                  <span>{t('team.conn.user')}</span>
                  <input required value={cred.username} onChange={(e) => setCred({ ...cred, username: e.target.value })} />
                </label>
                <label className="field">
                  <span>{t('team.conn.password')}</span>
                  <input type="password" required autoComplete="new-password" value={cred.password} onChange={(e) => setCred({ ...cred, password: e.target.value })} />
                </label>
              </>
            )}
          </div>
          {credentials && <p className="muted small">{t('team.conn.credentialHint')}</p>}
          <AgentChoice agents={agents} value={cred.agent} onChange={(agent) => setCred({ ...cred, agent })} />
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={action.busy}>
              {action.busy ? t('team.conn.checking') : t('common.save')}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMode('view')}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

export function NewConnection({
  team,
  agents = [],
  onDone,
  onCancel,
}: {
  team: string;
  /** The team's database agents, to reach the database through one. */
  agents?: DatabaseAgent[];
  onDone: (extra: string[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [form, setForm] = useState({ name: '', url: '', username: '', password: '', agent: '', timeout_s: '60', max_rows: '10000' });
  // Kinds of database plugins add: told by the address's scheme, some without user or password (a file).
  const { kinds } = installationExtras();
  const kind = connectionKind(form.url, kinds);
  const added = kinds.find((k) => k.kind === kind);
  const credentials = added?.credentials ?? true;
  const [found, setFound] = useState<string[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const action = useAction();
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => {
    setForm({ ...form, [key]: e.target.value });
    if (key === 'url' || key === 'username' || key === 'password' || key === 'agent') setFound(null);
  };

  const check = () =>
    void action.run(async () => {
      const r = await admin.checkConnection(team, { url: form.url, username: form.username, password: form.password, ...(form.agent ? { agent: form.agent } : {}) });
      setFound(r.databases);
      setChosen([]);
    });

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!found) return check();
    void action.run(async () => {
      const r = await admin.createConnection(team, {
        name: form.name,
        url: form.url,
        username: form.username,
        password: form.password,
        ...(form.agent ? { agent: form.agent } : {}),
        databases: chosen,
        timeout_s: Number(form.timeout_s),
        max_rows: Number(form.max_rows),
      });
      await onDone(r.extra);
    });
  };

  return (
    <form className="panel" onSubmit={save}>
      <h2>{t('team.conn.new')}</h2>
      <div className="row">
        <label className="field">
          <span>{t('team.conn.name')}</span>
          <input
            required
            pattern="[a-z0-9][a-z0-9_\-]{0,47}"
            placeholder="replica"
            value={form.name}
            onChange={set('name')}
            aria-describedby="conn-name-hint"
          />
        </label>
        <label className="field grow">
          <span>
            {t('team.conn.url')}
            {(form.url.includes('://') || added) && (
              <>
                {' '}
                <span className="tag">{added?.title ?? CONNECTION_KIND_NAMES[kind as ConnectionKind]}</span>
              </>
            )}
          </span>
          <input required placeholder="http://10.0.0.5:8123" value={form.url} onChange={set('url')} aria-describedby="conn-url-hint" />
        </label>
      </div>
      <p id="conn-name-hint" className="muted small">
        {t('team.conn.nameHint')}
      </p>
      <p id="conn-url-hint" className="muted small">
        {t('team.conn.urlHint')}
        {kinds.map((k) => (
          <span key={k.kind}>
            {' · '}
            {k.title}: {k.example}
          </span>
        ))}
      </p>
      {added && <p className="muted small">{added.description}</p>}
      {!added && <AgentChoice agents={agents} value={form.agent} onChange={(agent) => set('agent')({ target: { value: agent } })} />}
      {credentials && (
        <div className="row">
          <label className="field grow">
            <span>{t('team.conn.user')}</span>
            <input required autoComplete="off" value={form.username} onChange={set('username')} />
          </label>
          <label className="field grow">
            <span>{t('team.conn.password')}</span>
            <input type="password" required autoComplete="new-password" value={form.password} onChange={set('password')} />
          </label>
        </div>
      )}
      {found && (
        <>
          <p className="muted small">{t(kind === 'postgres' ? 'team.conn.reachesSchemas' : 'team.conn.reaches', { n: found.length })}</p>
          <DatabasePicker found={found} chosen={chosen} onChange={setChosen} kind={kind as ConnectionKind} />
          {chosen.length > 0 && found.length > chosen.length && (
            <Notice tone="warn" live={false}>
              <p>{t('team.conn.extraWarn', { dbs: found.filter((d) => !chosen.includes(d)).join(', ') })}</p>
            </Notice>
          )}
          <div className="row">
            <label className="field">
              <span>{t('team.conn.timeout')}</span>
              <input type="number" min={1} max={600} required value={form.timeout_s} onChange={set('timeout_s')} />
            </label>
            <label className="field">
              <span>{t('team.conn.rows')}</span>
              <input type="number" min={1} max={1000000} required value={form.max_rows} onChange={set('max_rows')} />
            </label>
          </div>
        </>
      )}
      <ErrorText>{action.error}</ErrorText>
      <div className="row">
        {found ? (
          <button type="submit" className="btn btn-primary" disabled={action.busy || !chosen.length}>
            {t('team.conn.save')}
          </button>
        ) : (
          <button type="submit" className="btn btn-primary" disabled={action.busy}>
            {action.busy ? t('team.conn.checking') : t(credentials ? 'team.conn.check' : 'team.conn.checkAddress')}
          </button>
        )}
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ plugins

function Plugins({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  const action = useAction();
  return (
    <div className="panel">
      <h2>{t('team.tab.plugins')}</h2>
      <p className="muted">{t('team.plugins.intro')}</p>
      <ErrorText>{action.error}</ErrorText>
      <ul className="link-list">
        {data.plugins.map((p) => (
          <li key={p.name}>
            <div className="stack-tight grow">
              <strong>
                {p.title} <span className="muted small">{p.name} {p.version}</span>
              </strong>
              <span className="muted small">{p.description}</span>
              {p.components.length > 0 && <span className="muted small">{t('team.plugins.components', { list: p.components.join(', ') })}</span>}
              {(p.themes?.length ?? 0) > 0 && <span className="muted small">{t('team.plugins.themes', { list: p.themes!.join(', ') })}</span>}
              {(p.connectors?.length ?? 0) > 0 && <span className="muted small">{t('team.plugins.connectors', { list: p.connectors!.join(', ') })}</span>}
              {(p.formats?.length ?? 0) > 0 && <span className="muted small">{t('team.plugins.formats', { list: p.formats!.join(', ') })}</span>}
              {p.server_off && (
                <span>
                  <WarnTag>{t('team.plugins.serverOff')}</WarnTag>
                </span>
              )}
            </div>
            {p.builtin ? (
              <span className="tag">{t('team.plugins.builtin')}</span>
            ) : !p.components.length ? (
              // Themes, connectors and formats are for every team: nothing to turn on here.
              <span className="tag">{t('team.plugins.everyone')}</span>
            ) : (
              <label className="switch">
                <input
                  type="checkbox"
                  aria-label={p.title}
                  checked={p.enabled}
                  disabled={action.busy}
                  onChange={(e) => {
                    const on = e.target.checked;
                    void action.run(async () => {
                      await admin.setPlugin(team, p.name, on);
                      await reload();
                    });
                  }}
                />
                <span>{p.enabled ? t('team.plugins.on') : t('team.plugins.off')}</span>
              </label>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
