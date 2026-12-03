import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type Me } from './api';
import { t, type MessageKey } from './i18n';
import { Link, navigate, useLocation } from './router';
import { useTheme } from './theme';
import { Login } from './pages/Login';
import { Home } from './pages/Home';
import { Connect } from './pages/Connect';
import { DashboardView } from './pages/DashboardView';

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const theme = useTheme();
  const { path } = useLocation();

  const load = useCallback(async () => {
    try {
      setMe(await api.me());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setMe(null);
      else setMe(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (me === undefined) return <div className="center muted">{t('app.loading')}</div>;
  if (me === null) {
    if (path !== '/login') navigate('/login', { replace: true });
    return <Login onSignedIn={load} />;
  }
  if (path === '/login') navigate('/', { replace: true });

  const team = me.teams.find((x) => x.id === me.active_team) ?? null;

  const switchTeam = async (id: string) => {
    await api.switchTeam(id);
    navigate('/');
    await load();
  };

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setMe(null);
  };

  let page;
  if (!team) page = <div className="empty">{t('nav.noTeam')}</div>;
  else if (path.startsWith('/d/')) page = <DashboardView key={`${team.id}${path}`} name={decodeURIComponent(path.slice(3))} me={me} team={team} theme={theme.resolved} />;
  else if (path === '/connect') page = <Connect key={team.id} team={team} />;
  else page = <Home key={team.id} team={team} />;

  return (
    <div className="app">
      <header className="topbar">
        <Link href="/" className="brand" aria-label={t('app.name')}>
          <span className="brand-mark" aria-hidden="true" />
          <span>{t('app.name')}</span>
        </Link>
        <div className="topbar-actions">
          {me.teams.length > 0 && (
            <label className="team-select">
              <span className="sr-only">{t('nav.team')}</span>
              <select value={me.active_team ?? ''} onChange={(e) => void switchTeam(e.target.value)}>
                {me.teams.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.organization} · {x.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Link href="/connect" className="btn btn-ghost">
            {t('nav.connect')}
          </Link>
          <button type="button" className="btn btn-ghost" onClick={theme.cycle}>
            {t(`nav.theme.${theme.choice}` as MessageKey)}
          </button>
          <span className="user" title={me.user.email}>
            {me.user.name}
          </span>
          <button type="button" className="btn btn-ghost" onClick={() => void signOut()}>
            {t('nav.signOut')}
          </button>
        </div>
      </header>
      <main className="content">{page}</main>
    </div>
  );
}
