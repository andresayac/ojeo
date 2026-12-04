import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, type Me } from './api';
import { onLanguageChange, t } from './i18n';
import { PageErrorBoundary } from './ui';
import { Shell } from './shell';
import { Link, setAddress, useAddress, type Location } from './router';
import { TabHost } from './tabs';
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
  const { path, query } = useAddress();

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
  // Without tabs (no team yet), the window bears the product's name; the tabs name it after the page in front.
  useEffect(() => {
    if (!me?.active_team) document.title = t('app.name');
  });

  /** The page for an address: each tab draws its own. */
  const renderPage = useCallback(
    (loc: Location): ReactNode => {
      if (!me) return null;
      const team = me.teams.find((x) => x.id === me.active_team) ?? null;
      const canAdmin = me.admin.installation || me.admin.organizations.length > 0 || me.admin.teams.length > 0;
      const { path, query } = loc;
      const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] === 'admin' && canAdmin) {
        if (parts[1] === 'o' && parts[2]) return <AdminOrganization key={parts[2]} org={parts[2]} onChanged={load} />;
        if (parts[1] === 't' && parts[2] && parts[3]) {
          const ref = `${parts[2]}/${parts[3]}`;
          return <AdminTeam key={ref} team={ref} me={me} onChanged={load} />;
        }
        return <AdminHome me={me} />;
      }
      if (!team && me.admin.installation && me.teams.length === 0 && me.admin.organizations.length === 0) {
        // First run: the installation admin sets up the organization and its first team.
        return <Setup onDone={load} />;
      }
      if (!team) {
        return (
          <div className="empty">
            <p>{t('nav.noTeam')}</p>
            {canAdmin && (
              <Link href="/admin" className="btn btn-primary">
                {t('nav.admin')}
              </Link>
            )}
          </div>
        );
      }
      if (path.startsWith('/d/')) return <DashboardView key={`${team.id}${path}`} name={decodeURIComponent(path.slice(3))} me={me} team={team} theme={theme.resolved} />;
      if (path === '/connect') return <Connect key={team.id} team={team} />;
      if (path === '/files') return <FilesPage key={team.id} />;
      if (path === '/new') {
        return <CreateWizard key={`${team.id}:${query.get('chat') ?? ''}:${query.get('q') ?? ''}`} conversation={query.get('chat')} initial={query.get('q')} theme={theme.resolved} />;
      }
      if (path === '/assistant') return <AssistantPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} />;
      if (path === '/analysis') {
        return <AnalysisPage key={`${team.id}:${query.get('chat') ?? ''}:${query.get('q') ?? ''}`} conversation={query.get('chat')} initial={query.get('q')} locale={me.locale} />;
      }
      return <Home key={team.id} team={team} />;
    },
    [me, theme.resolved, load],
  );

  // Pages opened from links work signed in or out.
  // A shared dashboard opens for anyone with the link, signed in or not.
  if (path.startsWith('/s/')) return <SharedView token={decodeURIComponent(path.slice(3))} theme={theme.resolved} />;
  if (path.startsWith('/invite/')) return <AcceptInvitation token={decodeURIComponent(path.slice(8))} onJoined={load} />;
  if (path === '/forgot') return <ForgotPassword />;
  if (path.startsWith('/reset/')) return <ResetPassword token={decodeURIComponent(path.slice(7))} onDone={load} />;

  if (me === undefined) return <div className="center muted">{t('app.loading')}</div>;
  if (me === null) {
    if (path !== '/login') setAddress('/login', 'replace');
    return <Login onSignedIn={load} />;
  }
  if (path === '/login') setAddress('/', 'replace');

  const team = me.teams.find((x) => x.id === me.active_team) ?? null;
  const canAdmin = me.admin.installation || me.admin.organizations.length > 0 || me.admin.teams.length > 0;

  const switchTeam = async (id: string) => {
    await api.switchTeam(id);
    // Past the tabs: the new team opens its own, at the home page.
    setAddress('/', 'push');
    await load();
  };

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setMe(null);
  };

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
      {team ? (
        <TabHost key={team.id} team={team.id} render={renderPage} />
      ) : (
        <PageErrorBoundary resetKey={path}>{renderPage({ path, query })}</PageErrorBoundary>
      )}
    </Shell>
  );
}
