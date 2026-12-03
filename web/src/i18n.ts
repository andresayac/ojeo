/**
 * User interface text. English is the default catalog; other languages will
 * be added as catalogs with the same keys.
 */
const en = {
  'app.name': 'Dashboards',
  'app.loading': 'Loading…',
  'app.error': 'Something went wrong. Try again.',

  'login.title': 'Sign in',
  'login.subtitle': 'Use the email and password your administrator gave you.',
  'login.email': 'Email',
  'login.password': 'Password',
  'login.submit': 'Sign in',
  'login.submitting': 'Signing in…',
  'login.failed': 'Wrong email or password.',
  'login.forgot': 'Forgot your password? Ask your administrator to set a new one.',

  'nav.team': 'Team',
  'nav.connect': 'Connect Claude',
  'nav.signOut': 'Sign out',
  'nav.theme.system': 'Theme: system',
  'nav.theme.light': 'Theme: light',
  'nav.theme.dark': 'Theme: dark',
  'nav.noTeam': 'You are not in any team yet. Ask your administrator to add you.',

  'role.lead': 'Lead',
  'role.editor': 'Editor',
  'role.viewer': 'Viewer',

  'home.title': 'Dashboards',
  'home.subtitle': '{team} · your role: {role}',
  'home.search': 'Search dashboards',
  'home.tab.mine': 'Mine',
  'home.tab.team': 'Team',
  'home.tab.shared': 'Shared with me',
  'home.area.all': 'All areas',
  'home.empty.mine.title': 'You have no dashboards yet',
  'home.empty.mine.body': 'Ask Claude to build one. Connect Claude to this platform, then describe the dashboard you need.',
  'home.empty.team.title': 'Nothing published for the team yet',
  'home.empty.team.body': 'Dashboards appear here when someone publishes them for {team}.',
  'home.empty.shared.title': 'Nothing shared with you yet',
  'home.empty.shared.body': 'Dashboards that other teams share with you will appear here.',
  'home.empty.search': 'No dashboards match “{query}”.',
  'home.card.draft': 'Draft',
  'home.card.changes': 'Unpublished changes',
  'home.card.private': 'Only me',
  'home.card.team': 'Team',
  'home.card.meta': '{owner} · updated {when}',

  'connect.title': 'Connect Claude',
  'connect.intro':
    'Claude builds dashboards through this platform. It works inside your active team, with your permissions: it can read the team’s data and save drafts, but only a person can publish.',
  'connect.step1': 'Create a personal token for {team}',
  'connect.tokenName': 'Token name',
  'connect.create': 'Create token',
  'connect.creating': 'Creating…',
  'connect.copyNow': 'Copy it now: it is not shown again.',
  'connect.step2': 'Add the platform to Claude Code',
  'connect.step3': 'Ask Claude for a dashboard',
  'connect.example': '“Build a dashboard of sales by campaign for the last 30 days, with a daily trend and a table.”',
  'connect.copy': 'Copy',
  'connect.copied': 'Copied',
  'connect.tokens': 'Your tokens for {team}',
  'connect.noTokens': 'No tokens yet.',
  'connect.lastUsed': 'last used {when}',
  'connect.neverUsed': 'never used',
  'connect.revoke': 'Revoke',
  'connect.revoked': 'Token revoked.',

  'dash.back': 'Dashboards',
  'dash.version.published': 'Published',
  'dash.version.draft': 'Draft',
  'dash.visibility.private': 'Only me',
  'dash.visibility.team': 'Team',
  'dash.publish': 'Publish',
  'dash.publish.title': 'Publish this draft',
  'dash.publish.private': 'Only me',
  'dash.publish.team': 'Everyone in {team}',
  'dash.publish.confirm': 'Publish',
  'dash.publish.done': 'Published.',
  'dash.publish.cancel': 'Cancel',
  'dash.draftNotice': 'You are looking at a draft. Only people who can edit this dashboard see it until it is published.',
  'dash.refresh': 'Refresh',
  'dash.loading': 'Loading data…',
  'dash.updated': 'Data as of {time}',
  'dash.notFound': 'This dashboard does not exist or you cannot see it in this team.',
  'dash.savedBy': 'Version {number} · {author} · {when}',

  'filter.today': 'Today',
  'filter.yesterday': 'Yesterday',
  'filter.last_7_days': 'Last 7 days',
  'filter.last_30_days': 'Last 30 days',
  'filter.this_month': 'This month',
  'filter.last_month': 'Last month',
  'filter.this_year': 'This year',
  'filter.custom': 'Custom range',
  'filter.from': 'From',
  'filter.to': 'To',
  'filter.range': '{from} – {to}',
  'filter.all': 'All',
  'filter.clear': 'Clear filters',

  'time.justNow': 'just now',
  'time.minutes': '{n} min ago',
  'time.hours': '{n} h ago',
  'time.days': '{n} d ago',
} as const;

export type MessageKey = keyof typeof en;

const catalogs: Record<string, Record<MessageKey, string>> = { en };
let active: Record<MessageKey, string> = en;

export function setLanguage(language: string) {
  active = catalogs[language.split('-')[0] ?? 'en'] ?? en;
}

export function t(key: MessageKey, vars: Record<string, string | number> = {}): string {
  return active[key].replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name] ?? `{${name}}`));
}

export function relativeTime(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return t('time.justNow');
  if (minutes < 60) return t('time.minutes', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  return t('time.days', { n: Math.round(hours / 24) });
}
