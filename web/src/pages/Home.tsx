import { useEffect, useMemo, useState } from 'react';
import { api, chat, type DashboardSummary, type Me } from '../api';
import { relativeTime, t, type MessageKey } from '../i18n';
import { Link, navigate, useLocation } from '../router';
import { GettingStarted } from './GettingStarted';

type Scope = 'mine' | 'team' | 'shared' | 'archived';
const SCOPES: Scope[] = ['mine', 'team', 'shared', 'archived'];

export function Home({ team }: { team: Me['teams'][number] }) {
  const { query } = useLocation();
  const scope: Scope = (SCOPES as string[]).includes(query.get('scope') ?? '') ? (query.get('scope') as Scope) : 'mine';
  const [search, setSearch] = useState(query.get('q') ?? '');
  const [area, setArea] = useState('');
  const [items, setItems] = useState<DashboardSummary[] | null>(null);
  const [error, setError] = useState('');
  const [assistant, setAssistant] = useState(false);

  useEffect(() => {
    chat.status().then(
      (u) => setAssistant(u.enabled),
      () => setAssistant(false),
    );
  }, []);

  useEffect(() => {
    let live = true;
    setItems(null);
    const handle = setTimeout(() => {
      api
        .dashboards(scope, search)
        .then((r) => live && setItems(r.dashboards))
        .catch((e: Error) => live && setError(e.message));
    }, search ? 200 : 0);
    return () => {
      live = false;
      clearTimeout(handle);
    };
  }, [scope, search]);

  const areas = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of items ?? []) if (d.area) map.set(d.area.id, d.area.name);
    return [...map.entries()];
  }, [items]);
  const shown = (items ?? []).filter((d) => !area || d.area?.id === area);

  const setScope = (s: Scope) => navigate(`/?scope=${s}`, { replace: true });

  return (
    <section className="page">
      <div className="page-head">
        <div>
          <h1>{t('home.title')}</h1>
          <p className="muted">{t('home.subtitle', { team: team.name, role: t(`role.${team.role}` as MessageKey) })}</p>
        </div>
        <div className="head-actions">
          <input
            className="search"
            type="search"
            placeholder={t('home.search')}
            aria-label={t('home.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {assistant && (
            <Link href="/new" className="btn btn-primary">
              {t('chat.newDashboard')}
            </Link>
          )}
        </div>
      </div>

      {scope === 'mine' && !search && <GettingStarted />}

      <div className="toolbar">
        <div className="seg" role="tablist">
          {SCOPES.map((s) => (
            <button key={s} type="button" role="tab" aria-selected={scope === s} onClick={() => setScope(s)}>
              {t(`home.tab.${s}` as MessageKey)}
            </button>
          ))}
        </div>
        {areas.length > 0 && (
          <div className="chips">
            <button type="button" className={`chip-btn${area === '' ? ' on' : ''}`} onClick={() => setArea('')}>
              {t('home.area.all')}
            </button>
            {areas.map(([id, name]) => (
              <button key={id} type="button" className={`chip-btn${area === id ? ' on' : ''}`} onClick={() => setArea(id)}>
                {name}
              </button>
            ))}
          </div>
        )}
      </div>

      {error && <p className="form-error">{error}</p>}
      {items === null && !error && <p className="muted">{t('app.loading')}</p>}
      {items !== null && shown.length === 0 && <Empty scope={scope} team={team.name} search={search} assistant={assistant} />}
      {shown.length > 0 && (
        <ul className="card-grid">
          {shown.map((d) => (
            <li key={d.name}>
              <Link className="dash-card" href={`/d/${d.name}${d.published && !d.archived ? '' : '?version=draft'}`}>
                <span className="dash-card-title">{d.title}</span>
                <span className="dash-card-chips">
                  {d.archived && <span className="tag">{t('home.card.archived')}</span>}
                  {!d.published && !d.archived && <span className="tag warn">{t('home.card.draft')}</span>}
                  {d.published && d.unpublished_changes && d.can_edit && <span className="tag accent">{t('home.card.changes')}</span>}
                  <span className="tag">{t(d.visibility === 'team' ? 'home.card.team' : 'home.card.private')}</span>
                  {d.area && <span className="tag">{d.area.name}</span>}
                </span>
                <span className="muted small">{t('home.card.meta', { owner: d.owner, when: relativeTime(d.updated_at) })}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Empty({ scope, team, search, assistant }: { scope: Scope; team: string; search: string; assistant: boolean }) {
  if (search) return <div className="empty">{t('home.empty.search', { query: search })}</div>;
  return (
    <div className="empty">
      <h2>{t(`home.empty.${scope}.title` as MessageKey)}</h2>
      <p className="muted">{t(`home.empty.${scope}.body` as MessageKey, { team })}</p>
      {scope === 'mine' && (
        <div className="row">
          {assistant && (
            <Link href="/new" className="btn btn-primary">
              {t('start.dashboard.go')}
            </Link>
          )}
          <Link href="/connect" className={`btn${assistant ? ' btn-ghost' : ' btn-primary'}`}>
            {t('nav.connect')}
          </Link>
        </div>
      )}
    </div>
  );
}
