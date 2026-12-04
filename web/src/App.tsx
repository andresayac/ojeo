import { useCallback, useEffect, useState } from 'react';
import { api, type Me } from './api';
import { onLanguageChange, t, type MessageKey } from './i18n';
import { LanguageSelect, PageErrorBoundary } from './ui';
import { Link, navigate, useLocation } from './router';
import { FilesPage } from './pages/FilesPanel';
import { useTheme } from './theme';
import { Login } from './pages/Login';
import { Home } from './pages/Home';
import { Connect } from './pages/Connect';
import { DashboardView } from './pages/DashboardView';
import { AcceptInvitation, ForgotPassword, ResetPassword } from './pages/Account';
import { AdminHome } from './pages/AdminHome';
import { AdminOrganization } from './pages/AdminOrganization';
import { AdminTeam } from './pages/AdminTeam';
import { AnalysisPage, AssistantPage } from './pages/ChatPanel';
import { CreateWizard } from './pages/CreateWizard';
import { SharedView } from './pages/SharedView';
import { Setup } from './pages/GettingStarted';

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  const theme = useTheme();
  const { path, query } = useLocation();

  const load = useCallback(async () => {
    try {
      setMe(await api.me());
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A new language draws everything again.
  const [, redraw] = useState(0);
  useEffect(() => onLanguageChange(() => redraw((n) => n + 1)), []);
  // The dashboard view names the tab after its dashboard; every other page uses the product name.
  useEffect(() => {
    if (!path.startsWith('/d/')) document.title = t('app.name');
  });

  // Pages opened from links work signed in or out.
  // A shared dashboard opens for anyone with the link, signed in or not.
  if (path.startsWith('/s/')) return <SharedView token={decodeURIComponent(path.slice(3))} theme={theme.resolved} />;
  if (path.startsWith('/invite/')) return <AcceptInvitation token={decodeURIComponent(path.slice(8))} onJoined={load} />;
  if (path === '/forgot') return <ForgotPassword />;
  if (path.startsWith('/reset/')) return <ResetPassword token={decodeURIComponent(path.slice(7))} onDone={load} />;

  if (me === undefined) return <div className="center muted">{t('app.loading')}</div>;
  if (me === null) {
    if (path !== '/login') navigate('/login', { replace: true });
    return <Login onSignedIn={load} />;
  }
  if (path === '/login') navigate('/', { replace: true });

  const team = me.teams.find((x) => x.id === me.active_team) ?? null;
  const canAdmin = me.admin.installation || me.admin.organizations.length > 0 || me.admin.teams.length > 0;

  const switchTeam = async (id: string) => {
    await api.switchTeam(id);
    navigate('/');
    await load();
  };

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setMe(null);
  };

  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  let page;
  if (parts[0] === 'admin' && canAdmin) {
    if (parts[1] === 'o' && parts[2]) page = <AdminOrganization key={parts[2]} org={parts[2]} onChanged={load} />;
    else if (parts[1] === 't' && parts[2] && parts[3]) {
      const ref = `${parts[2]}/${parts[3]}`;
      page = <AdminTeam key={ref} team={ref} me={me} onChanged={load} />;
    } else page = <AdminHome me={me} />;
  } else if (!team && me.admin.installation && me.teams.length === 0 && me.admin.organizations.length === 0) {
    // First run: the installation admin sets up the organization and its first team.
    page = <Setup onDone={load} />;
  } else if (!team) {
    page = (
      <div className="empty">
        <p>{t('nav.noTeam')}</p>
        {canAdmin && (
          <Link href="/admin" className="btn btn-primary">
            {t('nav.admin')}
          </Link>
        )}
      </div>
    );
  } else if (path.startsWith('/d/')) page = <DashboardView key={`${team.id}${path}`} name={decodeURIComponent(path.slice(3))} me={me} team={team} theme={theme.resolved} />;
  else if (path === '/connect') page = <Connect key={team.id} team={team} />;
  else if (path === '/files') page = <FilesPage key={team.id} />;
  else if (path === '/new') page = <CreateWizard key={team.id} conversation={query.get('chat')} theme={theme.resolved} />;
  else if (path === '/assistant') page = <AssistantPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} />;
  else if (path === '/analysis') page = <AnalysisPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} locale={me.locale} />;
  else page = <Home key={team.id} team={team} />;

  return (
    <div className="app">
      <header className="topbar">
        <Link href="/" className="brand" aria-label={t('app.name')}>
          <span className="brand-mark" aria-hidden="true" />
          <span>{t('app.name')}</span>
        </Link>
        <button
          type="button"
          className="btn btn-ghost menu-button"
          aria-expanded={menuOpen}
          aria-controls="topbar-actions"
          onClick={() => setMenuOpen((v) => !v)}
        >
          {menuOpen ? t('nav.menuClose') : t('nav.menu')}
        </button>
        <div className={`topbar-actions${menuOpen ? ' open' : ''}`} id="topbar-actions" onClick={(e) => (e.target as HTMLElement).closest('a') && setMenuOpen(false)}>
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
          {team && (
            <Link href="/analysis" className="btn btn-ghost" aria-current={path === '/analysis' ? 'page' : undefined}>
              {t('nav.analysis')}
            </Link>
          )}
          {team && (
            <Link href="/files" className="btn btn-ghost" aria-current={path === '/files' ? 'page' : undefined}>
              {t('nav.files')}
            </Link>
          )}
          {team && (
            <Link href="/connect" className="btn btn-ghost">
              {t('nav.connect')}
            </Link>
          )}
          {canAdmin && (
            <Link href="/admin" className="btn btn-ghost" aria-current={parts[0] === 'admin' ? 'page' : undefined}>
              {t('nav.admin')}
            </Link>
          )}
          <button type="button" className="btn btn-ghost" onClick={theme.cycle}>
            {t(`nav.theme.${theme.choice}` as MessageKey)}
          </button>
          <LanguageSelect />
          <span className="user" title={me.user.email}>
            {me.user.name}
          </span>
          <button type="button" className="btn btn-ghost" onClick={() => void signOut()}>
            {t('nav.signOut')}
          </button>
        </div>
      </header>
      <main className="content">
        <PageErrorBoundary resetKey={path}>{page}</PageErrorBoundary>
      </main>
    </div>
  );
}
