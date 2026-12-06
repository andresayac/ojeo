import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Info, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { api, errorText, isApiError, onSessionEnded, onTeamChanged, setActiveTeam, setInstallationExtras, type Me } from './api';
import { currentLanguage, onLanguageChange, t } from './i18n';
import { Icon, PageErrorBoundary, PageLoading } from './ui';
import { forgetStoredWork, setStorageUser, Shell } from './shell';
import { Link, safeDecode, setAddress, useAddress, type Location } from './router';
import { TabHost } from './tabs';
import { useTheme } from './theme';

/**
 * Each page is a file of its own, loaded the first time it is shown: the
 * sign-in page, a shared dashboard or a page of the administration do not
 * download the rest of the app. Until it arrives, the page says it is loading.
 */
const pageFiles = {
  login: () => import('./pages/Login'),
  account: () => import('./pages/Account'),
  shared: () => import('./pages/SharedView'),
  setup: () => import('./pages/GettingStarted'),
  home: () => import('./pages/Home'),
  connect: () => import('./pages/Connect'),
  files: () => import('./pages/FilesPanel'),
  dashboard: () => import('./pages/DashboardView'),
  wizard: () => import('./pages/CreateWizard'),
  chat: () => import('./pages/ChatPanel'),
  adminHome: () => import('./pages/AdminHome'),
  adminOrganization: () => import('./pages/AdminOrganization'),
  adminTeam: () => import('./pages/AdminTeam'),
  security: () => import('./pages/TwoFactor'),
};

const Login = lazy(() => pageFiles.login().then((m) => ({ default: m.Login })));
const AcceptInvitation = lazy(() => pageFiles.account().then((m) => ({ default: m.AcceptInvitation })));
const ForgotPassword = lazy(() => pageFiles.account().then((m) => ({ default: m.ForgotPassword })));
const ResetPassword = lazy(() => pageFiles.account().then((m) => ({ default: m.ResetPassword })));
const SharedView = lazy(() => pageFiles.shared().then((m) => ({ default: m.SharedView })));
const Setup = lazy(() => pageFiles.setup().then((m) => ({ default: m.Setup })));
const Home = lazy(() => pageFiles.home().then((m) => ({ default: m.Home })));
const Connect = lazy(() => pageFiles.connect().then((m) => ({ default: m.Connect })));
const FilesPage = lazy(() => pageFiles.files().then((m) => ({ default: m.FilesPage })));
const SecurityPage = lazy(() => pageFiles.security().then((m) => ({ default: m.SecurityPage })));
const DashboardView = lazy(() => pageFiles.dashboard().then((m) => ({ default: m.DashboardView })));
const CreateWizard = lazy(() => pageFiles.wizard().then((m) => ({ default: m.CreateWizard })));
const AssistantPage = lazy(() => pageFiles.chat().then((m) => ({ default: m.AssistantPage })));
const AnalysisPage = lazy(() => pageFiles.chat().then((m) => ({ default: m.AnalysisPage })));
const AdminHome = lazy(() => pageFiles.adminHome().then((m) => ({ default: m.AdminHome })));
const AdminOrganization = lazy(() => pageFiles.adminOrganization().then((m) => ({ default: m.AdminOrganization })));
const AdminTeam = lazy(() => pageFiles.adminTeam().then((m) => ({ default: m.AdminTeam })));

/** The file of the page at an address, the first that matches; any other address is the library. */
const pageAt: [match: (path: string) => boolean, file: () => Promise<unknown>][] = [
  [(p) => p.startsWith('/s/') || p.startsWith('/embed/') || p.startsWith('/from/'), pageFiles.shared],
  [(p) => p.startsWith('/invite/') || p.startsWith('/reset/') || p === '/forgot', pageFiles.account],
  [(p) => p === '/login', pageFiles.login],
  [(p) => p.startsWith('/d/'), pageFiles.dashboard],
  [(p) => p.startsWith('/admin/o/'), pageFiles.adminOrganization],
  [(p) => p.startsWith('/admin/t/'), pageFiles.adminTeam],
  [(p) => p.startsWith('/admin'), pageFiles.adminHome],
  [(p) => p === '/new', pageFiles.wizard],
  [(p) => p === '/assistant' || p === '/analysis', pageFiles.chat],
  [(p) => p === '/files', pageFiles.files],
  [(p) => p === '/connect', pageFiles.connect],
  [(p) => p === '/security', pageFiles.security],
];

/**
 * Starts loading the page of the address the app opens at, while the app asks
 * who is signed in, instead of after. A failure is left for the page to show.
 */
export function preloadPage(path: string) {
  const file = pageAt.find(([match]) => match(path))?.[1] ?? pageFiles.home;
  file().catch(() => undefined);
}

/** A page that may still be loading its file. */
const loaded = (page: ReactNode) => <Suspense fallback={<PageLoading />}>{page}</Suspense>;

/** Who is signed in, as main.tsx asked before the first paint. */
export type FirstMe = { me: Me } | { error: unknown };

/** A short note over the app: the team changed in another window, or something failed outside any page. */
interface Toast {
  tone: 'info' | 'warn';
  text: string;
}

export function App({ first }: { first?: Promise<FirstMe> | undefined }) {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  /** Who is signed in could not be read on the first load (the server is down, offline). */
  const [failed, setFailed] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const theme = useTheme();
  const { path, query } = useAddress();
  const current = useRef(me);
  current.current = me;

  const accept = useCallback((next: Me) => {
    // Before anything is drawn for this person: what the browser keeps is theirs.
    setStorageUser(next.user.email);
    setActiveTeam(next.active_team);
    setInstallationExtras(next);
    setMe(next);
    setFailed(false);
  }, []);

  const signedOut = useCallback(() => {
    setActiveTeam(null);
    setMe(null);
  }, []);

  /** A failed read of who is signed in: a 401 signs out; anything else keeps what the window had. */
  const failedMe = useCallback(
    (err: unknown) => {
      if (isApiError(err, 401)) signedOut();
      else if (current.current === undefined) setFailed(true);
      else if (current.current === null) throw err;
    },
    [signedOut],
  );

  /** Reads who is signed in again. Signed out, a failure other than a 401 is thrown, for the sign-in form to show. */
  const load = useCallback(async () => {
    try {
      accept(await api.me());
    } catch (err) {
      failedMe(err);
    }
  }, [accept, failedMe]);

  useEffect(() => {
    let live = true;
    (first ?? api.me().then((m): FirstMe => ({ me: m }), (error: unknown): FirstMe => ({ error }))).then((r) => {
      if (!live) return;
      if ('me' in r) accept(r.me);
      else {
        try {
          failedMe(r.error);
        } catch {
          // Signed out already: the sign-in page is on screen.
        }
      }
    });
    return () => {
      live = false;
    };
  }, [first, accept, failedMe]);

  // A call that finds the session ended shows the sign-in page where the person is.
  useEffect(() => onSessionEnded(signedOut), [signedOut]);

  // Another window switched the session to another team: this one follows it, and says so.
  const following = useRef(false);
  const follow = useCallback(async () => {
    if (following.current) return;
    following.current = true;
    try {
      const before = current.current;
      const next = await api.me();
      // Nothing changed: the pages are left as they are (a new object would make them read their data again).
      if (before && JSON.stringify(before) === JSON.stringify(next)) return;
      accept(next);
      if (before && before.active_team !== next.active_team) setToast({ tone: 'info', text: t('app.teamChanged') });
    } catch (err) {
      if (isApiError(err, 401)) signedOut();
    } finally {
      following.current = false;
    }
  }, [accept, signedOut]);
  useEffect(() => onTeamChanged(() => void follow()), [follow]);
  // Coming back to the window: the session may have changed team, or person, meanwhile.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && current.current) void follow();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [follow]);

  useEffect(() => {
    if (toast?.tone !== 'info') return;
    const timer = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(timer);
  }, [toast]);

  // A new language draws everything again, the pages in the tabs too.
  const [language, setLanguage] = useState(currentLanguage);
  useEffect(() => onLanguageChange(() => setLanguage(currentLanguage())), []);
  // Without tabs (no team yet), the window bears the product's name; the tabs name it after the page in front.
  useEffect(() => {
    if (!me?.active_team) document.title = t('app.name');
  });

  // Signed in at the sign-in page's own address: on to the home page.
  useEffect(() => {
    if (me && path === '/login') setAddress('/', 'replace');
  }, [me, path]);

  /** The page for an address: each tab draws its own. */
  const renderPage = useCallback(
    (loc: Location): ReactNode => {
      if (!me) return null;
      const team = me.teams.find((x) => x.id === me.active_team) ?? null;
      const canAdmin = me.admin.installation || me.admin.organizations.length > 0 || me.admin.teams.length > 0;
      const { path, query } = loc;
      const parts = path.split('/').filter(Boolean).map(safeDecode);
      if (parts[0] === 'admin' && canAdmin) {
        if (parts[1] === 'o' && parts[2]) return <AdminOrganization key={parts[2]} org={parts[2]} onChanged={load} />;
        if (parts[1] === 't' && parts[2] && parts[3]) {
          const ref = `${parts[2]}/${parts[3]}`;
          return <AdminTeam key={ref} team={ref} me={me} onChanged={load} />;
        }
        return <AdminHome me={me} />;
      }
      // The person's own sign-in settings, with a team or without.
      if (path === '/security') return <SecurityPage />;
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
      if (path.startsWith('/d/')) return <DashboardView key={`${team.id}${path}`} name={safeDecode(path.slice(3))} me={me} team={team} theme={theme.resolved} />;
      // A dashboard another team shared with this one, with its data: read-only.
      if (path.startsWith('/from/')) return <SharedView key={path} source={{ kind: 'team', id: safeDecode(path.slice(6)) }} theme={theme.resolved} />;
      if (path === '/connect') return <Connect key={team.id} team={team} />;
      if (path === '/files') return <FilesPage key={team.id} />;
      if (path === '/new') {
        return (
          <CreateWizard
            key={`${team.id}:${query.get('chat') ?? ''}:${query.get('q') ?? ''}:${query.get('template') ?? ''}:${query.get('from') ?? ''}`}
            conversation={query.get('chat')}
            initial={query.get('q')}
            template={query.get('template')}
            from={query.get('from')}
            theme={theme.resolved}
          />
        );
      }
      if (path === '/assistant') return <AssistantPage key={`${team.id}:${query.get('chat') ?? ''}`} conversation={query.get('chat')} />;
      if (path === '/analysis') {
        return <AnalysisPage key={`${team.id}:${query.get('chat') ?? ''}:${query.get('q') ?? ''}`} conversation={query.get('chat')} initial={query.get('q')} locale={me.locale} me={me.user.email} />;
      }
      return <Home key={team.id} team={team} />;
    },
    // The language is not read here, but a new one must draw every page again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [me, theme.resolved, load, language],
  );

  const toastView = toast && (
    <div className={`app-toast ${toast.tone}`} role={toast.tone === 'warn' ? 'alert' : 'status'}>
      <Icon icon={toast.tone === 'warn' ? TriangleAlert : Info} />
      <span className="app-toast-text">{toast.text}</span>
      <button type="button" className="btn btn-icon btn-ghost btn-small" onClick={() => setToast(null)} aria-label={t('common.dismiss')}>
        <Icon icon={X} />
      </button>
    </div>
  );

  // Pages opened from links work signed in or out.
  // A shared dashboard opens for anyone with the link, signed in or not.
  if (path.startsWith('/s/')) return loaded(<SharedView source={{ kind: 'link', token: safeDecode(path.slice(3)) }} theme={theme.resolved} />);
  // The same link inside another site's page: what that site asked to show (?title=0, ?filters=0).
  if (path.startsWith('/embed/')) {
    return loaded(
      <SharedView
        source={{ kind: 'link', token: safeDecode(path.slice(7)) }}
        theme={theme.resolved}
        embed={{ title: query.get('title') !== '0', filters: query.get('filters') !== '0' }}
      />,
    );
  }
  if (path.startsWith('/invite/')) return loaded(<AcceptInvitation token={safeDecode(path.slice(8))} onJoined={load} />);
  if (path === '/forgot') return loaded(<ForgotPassword />);
  if (path.startsWith('/reset/')) return loaded(<ResetPassword token={safeDecode(path.slice(7))} onDone={load} />);

  if (me === undefined) {
    if (!failed) return <div className="center muted">{t('app.loading')}</div>;
    return (
      <div className="empty" role="alert">
        <h2>{t('app.unreachable.title')}</h2>
        <p className="muted">{t('app.unreachable.body')}</p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setFailed(false);
            void load();
          }}
        >
          <Icon icon={RefreshCw} />
          {t('common.retry')}
        </button>
      </div>
    );
  }
  // Signed out, or the session ended: the sign-in page at this same address, which opens once signed in.
  if (me === null) return loaded(<Login onSignedIn={load} />);

  const team = me.teams.find((x) => x.id === me.active_team) ?? null;
  const canAdmin = me.admin.installation || me.admin.organizations.length > 0 || me.admin.teams.length > 0;

  const switchTeam = async (id: string) => {
    try {
      await api.switchTeam(id);
    } catch (err) {
      setToast({ tone: 'warn', text: errorText(err, t('app.error')) });
      return;
    }
    // Past the tabs: the new team opens its own, at the home page.
    setAddress('/', 'push');
    await load();
  };

  const signOut = async () => {
    try {
      await api.logout();
    } catch (err) {
      // Already signed out is signed out; anything else, the session is still open and the person must know.
      if (!isApiError(err, 401)) {
        setToast({ tone: 'warn', text: t('nav.signOutFailed', { error: errorText(err, t('app.error')) }) });
        return;
      }
    }
    forgetStoredWork(true);
    // The next person to sign in here starts at the home page, not at what this one was looking at.
    setAddress('/', 'replace');
    signedOut();
  };

  return (
    <>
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
          <TabHost key={`${me.user.email} ${team.id}`} team={team.id} render={renderPage} />
        ) : (
          <PageErrorBoundary resetKey={path}>{loaded(renderPage({ path, query }))}</PageErrorBoundary>
        )}
      </Shell>
      {toastView}
    </>
  );
}
