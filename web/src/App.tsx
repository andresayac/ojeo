import { useCallback, useEffect, useState } from 'react';
import { api, type Me } from './api';
import { onLanguageChange, t } from './i18n';
import { PageErrorBoundary } from './ui';
import { Shell } from './shell';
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
  else if (path === '/new') page = <CreateWizard key={team.id} conversation={query.get('chat')} initial={query.get('q')} theme={theme.resolved} />;
  else if (path === '/assistant') page = <AssistantPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} />;
  else if (path === '/analysis') page = <AnalysisPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} initial={query.get('q')} locale={me.locale} />;
  else page = <Home key={team.id} team={team} />;

  return (
    <Shell
      me={me}
      team={team}
      canAdmin={canAdmin}
      path={path}
      area={path === '/' ? query.get('area') : null}
      theme={theme}
      onSwitchTeam={(id) => void switchTeam(id)}
      onSignOut={() => void signOut()}
    >
      <PageErrorBoundary resetKey={path}>{page}</PageErrorBoundary>
    </Shell>
  );
}
