import { t, translateError } from './i18n';
import type { Look } from '../../src/shared/template';
import type { DesignTokens } from '../../src/shared/design';
import type { GuideFileProblem, GuideReadMode } from '../../src/shared/skill';
export type { Look, DesignTokens };

/** A design system of the organization: its id (what a dashboard's look names), its name and its tokens. */
export interface DesignSystemInfo {
  id: string;
  name: string;
  tokens: DesignTokens;
}

/** A design system as its organization's admins see it. */
export interface DesignSystem extends DesignSystemInfo {
  updated_at: string;
  updated_by: string | null;
  /** Teams that have it as their default. */
  teams: string[];
}

/** The design systems a team's dashboards can pick, and the team's default (null: the platform's look). */
export interface DesignChoices {
  default: string | null;
  systems: DesignSystemInfo[];
}

/** Calls to the platform API. Session cookies travel automatically. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's error code (dashboard.stale, team.changed…), when it gave one. */
    readonly code?: string,
    readonly params?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Whether an error is the server's answer with this status (and code, if given). */
export const isApiError = (err: unknown, status: number, code?: string): err is ApiError =>
  err instanceof ApiError && err.status === status && (code === undefined || err.code === code);

/** The message of any error, or the general one when it has none (a proxy's 502 comes without words). */
export const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message.trim() ? err.message : fallback);

/*
 * The session as the app knows it. Every call names the team the window works
 * in, so a window left behind after another one switched team is told so
 * instead of mixing the two. A call the server answers as signed out means the
 * session ended: the app shows the sign-in page where the person is.
 */

let activeTeam: string | null = null;
const sessionListeners = new Set<() => void>();
const teamListeners = new Set<() => void>();

/** The team this window works in (me.active_team), sent with every call. */
export function setActiveTeam(team: string | null) {
  activeTeam = team;
}

/** Called when a call finds the session ended (401). */
export function onSessionEnded(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

/** Called when the server says another window switched the session to another team. */
export function onTeamChanged(listener: () => void): () => void {
  teamListeners.add(listener);
  return () => teamListeners.delete(listener);
}

/** Calls that work signed out, or for someone outside the team: they say nothing about the session. */
const outsideSession = (path: string) => path.startsWith('/api/auth/') || path.startsWith('/api/shared/');
/** Reading who is signed in, and switching team, are how a window learns its team: they do not name one. */
const learnsTeam = (path: string) => path === '/api/me' || path.startsWith('/api/me/');

interface CallOptions {
  /** JSON to send, or a file sent as it is (its type in headers). */
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
  /** The key of an unlocked share link. */
  shareKey?: string | undefined;
}

/** Turns a failed response into an ApiError, in the person's language, and tells the app when the session or the team changed. */
async function failure(res: Response, path: string): Promise<ApiError> {
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; params?: Record<string, unknown> };
  if (!outsideSession(path)) {
    if (res.status === 401) for (const l of [...sessionListeners]) l();
    if (res.status === 409 && data.code === 'team.changed') for (const l of [...teamListeners]) l();
  }
  // Errors come in English with a code; people read them in their language.
  return new ApiError(res.status, translateError(data.error ?? res.statusText, data.code, data.params), data.code, data.params);
}

/** One call to the API; the response once it is known to be good. Every failure goes through failure(). */
async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined;
  if (options.body instanceof Blob) body = options.body;
  else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  if (options.shareKey) headers['x-share-key'] = options.shareKey;
  if (activeTeam && !outsideSession(path) && !learnsTeam(path)) headers['x-team'] = activeTeam;
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    ...(body === undefined ? {} : { body }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) throw await failure(res, path);
  return res;
}

async function request<T>(method: string, path: string, body?: unknown, options: Omit<CallOptions, 'body'> = {}): Promise<T> {
  const res = await call(method, path, { ...options, ...(body === undefined ? {} : { body }) });
  return (await res.json().catch(() => ({}))) as T;
}

/** A GET that may carry the key of an unlocked share link. */
export function getJson<T>(path: string, shareKey?: string, signal?: AbortSignal): Promise<T> {
  return request<T>('GET', path, undefined, { shareKey, signal });
}

/** The file name a download response suggests, else the one given. */
function fileName(res: Response, fallback: string): string {
  const header = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star);
    } catch {
      // A malformed name: the plain one below, or the fallback.
    }
  }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? fallback;
}

/**
 * Downloads a file the API makes (a CSV). With a share key it is fetched with the
 * key in a header and saved from memory, so the key never goes in an address;
 * otherwise the browser downloads it from a link, as it comes.
 */
export async function downloadFile(path: string, fallbackName: string, shareKey?: string): Promise<void> {
  if (!shareKey) {
    const a = document.createElement('a');
    a.href = path;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const res = await call('GET', path, { shareKey });
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName(res, fallbackName);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export type Role = 'lead' | 'editor' | 'viewer';

/** A link that opens a published dashboard for someone outside the team. */
export interface ShareLink {
  prefix: string;
  label: string;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  password: boolean;
  last_used_at: string | null;
  uses: number;
  status: 'active' | 'expired' | 'revoked';
  /** Sites whose pages may show it in a frame; none: it opens only on its own. */
  embed_sites: string[];
  /** Each view needs a token the site's server signs with the link's secret. */
  signed: boolean;
}

/** A link just created: its addresses and, for a signed one, its secret, shown this once. */
export interface CreatedLink {
  url: string;
  prefix: string;
  expires_at: string | null;
  embed_sites: string[];
  /** The page other sites show in a frame, when it may be embedded. */
  embed_url?: string;
  /** What a site's server signs each view's token with (signed links only). */
  secret?: string;
}

/**
 * A page made outside the platform, as the web app shows it: the address of
 * its first file (which expires), the frame's sandbox, and whether a team lead
 * allowed it to reach other sites and open links. Editors also get what it is
 * made of.
 */
export interface OutsidePage {
  src: string;
  sandbox: string;
  allowed: boolean;
  bundle?: string;
  entry?: string;
  sites?: string[];
  size?: number;
  files?: { path: string; size: number }[];
  allowed_by?: string | null;
  allowed_at?: string | null;
  can_allow?: boolean;
}

/** A page made outside the platform waiting for a lead, in the team's settings. */
export interface PendingPage {
  bundle: string;
  dashboard: string;
  title: string;
  owner: string | null;
  uploaded_at: string;
  entry: string;
  sites: string[];
  size: number;
  files: { path: string; size: number }[];
  /** Where its files are: the folder each file's path goes after. */
  folder: string;
}

/** What uploading a page made outside the platform gave. */
export interface PageSaved {
  name: string;
  title: string;
  status: 'created' | 'updated' | 'unchanged';
  version: number;
  page: { bundle: string; entry: string; files: number; sites: string[]; allowed: boolean };
  skipped: { path: string; reason: 'type' | 'too_large' | 'hidden' | 'path' }[];
}

/** A dashboard as a share link shows it: the published version, without the datasets behind it. */
export interface SharedDashboard {
  title: string;
  description: string;
  version: { number: number; saved_at: string };
  team: string;
  doc: Dashboard['doc'];
  frame_html: string;
  frame_plugins: string[];
  /** List filters whose choices follow other filters: changing those clears them. */
  filter_deps?: Record<string, string[]>;
  locale: string;
  currency: string;
  /** The design system it is drawn with, as its own team draws it; null: the platform's look. */
  design: DesignSystemInfo | null;
  /** The script of its team's own components (approved versions), by address and hash; null: none. */
  frame_components?: FrameComponents | null;
  /** Filters a signed view's token fixes: not offered to the viewer. */
  fixed?: string[];
  /** A page made outside the platform draws it. */
  page?: OutsidePage | null;
  /** Formats plugins add to download data in, besides CSV. */
  data_formats?: DataFormat[];
}

/** A file format a plugin adds to download data in (xlsx), besides CSV. */
export interface DataFormat {
  id: string;
  title: string;
  extension: string;
}

/** A team's own component in the team's settings: its approved version and any waiting for review. */
export interface OwnComponentSummary {
  tag: string;
  title: string;
  description: string;
  approved: { version: number; by: string | null; at: string | null } | null;
  pending: { version: number; by: string | null; at: string } | null;
  rejected: { version: number; note: string | null } | null;
}

export interface OwnComponentAttribute {
  type: string;
  description: string;
  required?: boolean;
  values?: string[];
  of?: string;
}

/** One version of a team's component, for its review. */
export interface OwnComponentVersion {
  version: number;
  status: 'pending' | 'approved' | 'rejected' | 'replaced';
  spec: {
    title: string;
    description: string;
    attributes: Record<string, OwnComponentAttribute>;
    example: string;
    sample: Record<string, { columns: { name: string; type: string }[]; rows: unknown[][] }>;
  };
  code: string;
  proposed_by: string | null;
  proposed_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  /** Its script alone, to draw its example: by address and hash. */
  frame: FrameComponents | null;
}

/** Where the frame gets the team's own components, and the hash its policy allows. */
export interface FrameComponents {
  src: string;
  sha256: string;
}

/** What is left before a team can make its first dashboard. */
export interface GettingStartedStatus {
  team: string;
  organization: string;
  connection: boolean;
  ai: boolean;
  dashboard: boolean;
  can_connect: boolean;
  can_set_ai: boolean;
  /** Can import files or load the sample data. */
  can_import: boolean;
}

export const gettingStarted = {
  /** First run: the organization and its first team, with the installation admin as their admin and lead. */
  setup: (organization: string, team: string) => request<{ organization: string; team: string }>('POST', '/api/setup', { organization, team }),
  status: () => request<GettingStartedStatus>('GET', '/api/getting-started'),
};

/** A file the team imported as a table. */
export interface ImportedTable {
  name: string;
  file_name: string;
  rows: number;
  columns: { name: string; type: string }[];
  imported_by: string | null;
  imported_at: string;
}

/** Values of a column the import could not read as its type, left empty. */
export interface ImportWarning {
  column: string;
  count: number;
  example: string;
  message: string;
  code: string;
  params: Record<string, string | number>;
}

export interface FilesState {
  available: boolean;
  connection: string | null;
  tables: ImportedTable[];
  can_import: boolean;
  limits: { bytes: number; rows: number; columns: number; tables: number };
}

export const files = {
  list: () => request<FilesState>('GET', '/api/files'),
  /** Imports a file as a table of the team; replace overwrites a table of that name. */
  upload(file: File, table: string, replace: boolean): Promise<ImportedTable & { connection: string; warnings?: ImportWarning[] }> {
    const q = new URLSearchParams({ name: file.name, ...(table ? { table } : {}), ...(replace ? { replace: '1' } : {}) });
    return request('POST', `/api/files?${q.toString()}`, file, { headers: { 'content-type': 'application/octet-stream' } });
  },
  remove: (table: string) => request<{ ok: true }>('DELETE', `/api/files/${enc(table)}`),
  /** Sample tables, their datasets and a dashboard on them. */
  sample: () => request<{ connection: string; tables: string[]; datasets: string[]; dashboard: string; created: boolean }>('POST', '/api/files/sample', {}),
};

export const sharing = {
  links: (name: string) => request<{ enabled: boolean; links: ShareLink[]; url_base: string; embed_base: string }>('GET', `/api/dashboards/${enc(name)}/links`),
  create: (name: string, input: { expires_days: number; password?: string; label?: string; embed?: { sites: string[]; signed: boolean } }) =>
    request<CreatedLink>('POST', `/api/dashboards/${enc(name)}/links`, input),
  revoke: (name: string, prefix: string) => request<{ ok: true }>('DELETE', `/api/dashboards/${enc(name)}/links/${enc(prefix)}`),
  open: (token: string, key?: string) => getJson<SharedDashboard>(`/api/shared/${enc(token)}`, key),
  unlock: (token: string, password: string) => request<{ key: string }>('POST', `/api/shared/${enc(token)}/unlock`, { password }),
  data: (token: string, params: URLSearchParams, key?: string, signal?: AbortSignal) =>
    getJson<DashboardData>(`/api/shared/${enc(token)}/data?${params.toString()}`, key, signal),
};

/** How a dashboard is shared with another team: with its data (read-only, as whoever shared it) or as a template. */
export type TeamShareMode = 'data' | 'template';

/** A dashboard another team of the organization shares with the team the person works in. */
export interface ReceivedShare {
  id: string;
  title: string;
  /** The team it comes from. */
  team: string;
  mode: TeamShareMode;
  shared_by: string;
  shared_at: string;
}

/** The other teams a dashboard is shared with, for those who may share it. */
export interface DashboardTeams {
  /** Published for the team or an area: it can be shared with other teams. */
  can_share: boolean;
  published: boolean;
  visibility: Visibility;
  /** The other teams of the organization. */
  teams: { ref: string; name: string }[];
  /** working: false while it may not be shared (made private, unpublished, or whoever shared it can no longer share it). */
  shares: { team: string; team_name: string; mode: TeamShareMode; shared_by: string; shared_at: string; working: boolean }[];
}

export const teamSharing = {
  forDashboard: (name: string) => request<DashboardTeams>('GET', `/api/dashboards/${enc(name)}/teams`),
  share: (name: string, team: string, mode: TeamShareMode) => request<DashboardTeams>('POST', `/api/dashboards/${enc(name)}/teams`, { team, mode }),
  unshare: (name: string, team: string) => request<DashboardTeams>('DELETE', `/api/dashboards/${enc(name)}/teams/${team.split('/').map(enc).join('/')}`),
  received: () => request<{ shares: ReceivedShare[] }>('GET', '/api/team-shares'),
  open: (id: string) => getJson<SharedDashboard>(`/api/team-shares/${enc(id)}`),
};

export interface Me {
  user: { name: string; email: string };
  admin: {
    installation: boolean;
    organizations: { id: string; name: string }[];
    teams: { id: string; name: string; organization: string }[];
  };
  teams: { id: string; name: string; organization: string; role: Role }[];
  active_team: string | null;
  locale: string;
  mcp_url: string;
  /** Formats plugins add to download data in, besides CSV. */
  data_formats?: DataFormat[];
  /** Kinds of database plugins add, for the connection form. */
  connection_kinds?: PluginConnectionKind[];
}

/** What plugins add to this installation, as /api/me says: kept here for the pages that offer it. */
let extras: { formats: DataFormat[]; kinds: PluginConnectionKind[] } = { formats: [], kinds: [] };

export function setInstallationExtras(me: Pick<Me, 'data_formats' | 'connection_kinds'>): void {
  extras = { formats: me.data_formats ?? [], kinds: me.connection_kinds ?? [] };
}

/** Download formats and kinds of database plugins add here. */
export function installationExtras(): { formats: DataFormat[]; kinds: PluginConnectionKind[] } {
  return extras;
}

/** Who a published dashboard is for: its owner, its area's members (and the team's leads), or the whole team. */
export type Visibility = 'private' | 'area' | 'team';

/** Who a dashboard's published version is for, in a word or two: "Only me", "Area Sales", "Team". */
export function audienceLabel(d: { visibility: Visibility; area: { name: string } | null }): string {
  if (d.visibility === 'area') return t('home.card.area', { area: d.area?.name ?? '' });
  return t(d.visibility === 'team' ? 'home.card.team' : 'home.card.private');
}

export interface DashboardSummary {
  name: string;
  title: string;
  owner: string;
  mine: boolean;
  visibility: Visibility;
  /** Who edits it: whoever the role and visibility allow, or only the people listed (and the team's leads). */
  edit_policy: 'role' | 'listed';
  /** Its owner or a team lead: can change who sees and edits it. */
  can_share: boolean;
  area: { id: string; name: string } | null;
  published: boolean;
  unpublished_changes: boolean;
  can_edit: boolean;
  /** Can archive and restore it: whoever can edit it, or a team lead when its owner left the team. */
  can_manage: boolean;
  /** Its owner, or a team lead for a team dashboard: can delete it once archived. */
  can_delete: boolean;
  draft_version: number;
  published_version: number | null;
  updated_at: string;
  archived: boolean;
  archived_at: string | null;
  archived_by: string | null;
  /** Offered as a template of the team: what it is good for, who offered it and when. */
  template: { note: string; by: string | null; at: string } | null;
}

/** A block of a template's page, as its picture in the gallery draws it: no data. */
export interface LayoutBlock {
  label: string;
  width: 'full' | 'two-thirds' | 'half' | 'third' | 'quarter';
  kind: 'figures' | 'chart' | 'table' | 'text';
}

/** A dashboard of the team offered as a template. */
export interface TeamTemplate {
  name: string;
  title: string;
  description: string | null;
  note: string;
  by: string | null;
  at: string;
  area: { id: string; name: string } | null;
  layout: LayoutBlock[];
}

/** A template another team of the organization shares with this one. */
export interface SharedTemplate {
  id: string;
  title: string;
  team: string;
  shared_by: string | null;
  shared_at: string;
  description: string | null;
  layout: LayoutBlock[];
}

/** Who sees and edits a dashboard: for its owner and the team's leads. */
export interface DashboardAccess {
  name: string;
  visibility: Visibility;
  edit_policy: 'role' | 'listed';
  area: { id: string; name: string } | null;
  owner: string;
  /** Every member of the team, with what they were granted and what they can do with it. */
  members: { email: string; name: string; role: Role; owner: boolean; in_area: boolean; grant: 'view' | 'edit' | null; sees: boolean; edits: boolean }[];
}

/** How often a delivery goes out: every day, Monday to Friday, one day a week or one day a month; an alert may be checked every hour. */
export type Frequency = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly';

/** Why a delivery's last run failed. */
export type ScheduleError = 'owner_left' | 'no_access' | 'unpublished' | 'no_recipients' | 'send_failed' | 'data_failed' | 'pdf_failed' | 'figure_failed';

export type Aggregate = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'first' | 'last';
export type AlertOperator = 'above' | 'at_least' | 'below' | 'at_most' | 'equals' | 'not_equals';

/** A figure an alert watches: an aggregate of a column (none: the rows, counted) of one of the dashboard's sources. */
export interface FigureRef {
  source: string;
  column: string | null;
  aggregate: Aggregate;
  /** The page's label, for one of its key figures. */
  label: string | null;
  /** Its format on the page, such as money:EUR. */
  format: string | null;
  /** Rows in the order of this column first (a trend's x). */
  order: string | null;
  /** Only the rows that match, as the page's figure reads them (where="is_total == 0"). */
  where?: string | null;
}

/** What makes a delivery an alert: a figure against a threshold, or two figures that should match (a reconciliation check). */
export type AlertCondition =
  | { kind: 'threshold'; figure: FigureRef; op: AlertOperator; value: number; repeat: boolean; recovery: boolean }
  | { kind: 'match'; figure: FigureRef; other: FigureRef; tolerance: number; unit: 'percent' | 'absolute'; repeat: boolean; recovery: boolean };

/** A figure as a check read it; problem says why it has no value. */
export interface FigureValue {
  label: string | null;
  value: number | null;
  text: string;
  problem: 'source_failed' | 'no_column' | 'no_value' | null;
  missing?: string;
}

/** A condition checked against the data: whether it holds (null: it could not be told), the figures, the threshold as they show it. */
export interface AlertCheck {
  values: FigureValue[];
  holds: boolean | null;
  difference: { text: string; percent: string | null } | null;
  limit: string;
}

/** A scheduled delivery of a dashboard by email. */
export interface Schedule {
  id: string;
  frequency: Frequency;
  /** 1 (Monday) to 7 (Sunday), for weekly. */
  weekday: number | null;
  /** 1 to 28, for monthly. */
  month_day: number | null;
  /** 0 to 23, in the team's time zone. */
  hour: number;
  filters: Record<string, string | string[]>;
  attach_csv: boolean;
  /** The format its data goes in: csv, or one a plugin adds (xlsx). */
  data_format?: string;
  /** The dashboard goes printed as a PDF. */
  attach_pdf: boolean;
  paused: boolean;
  recipients: { email: string; name: string }[];
  /** Addresses outside the team; one whose domain the organization no longer approves is skipped. */
  outside: { email: string; allowed: boolean }[];
  created_by: string;
  mine: boolean;
  can_change: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  /** checked: an alert was checked and nothing called for an email. */
  last_status: 'sent' | 'failed' | 'checked' | null;
  last_error: ScheduleError | null;
  /** Null for a plain delivery. */
  condition: AlertCondition | null;
  /** An alert's state: what its last check found (null: not checked yet), since when, and when it last went out. */
  alert: { state: 'ok' | 'firing' | null; since: string | null; check: AlertCheck | null; sent_at: string | null } | null;
}

/** A dashboard's deliveries and what scheduling one needs. */
export interface DashboardSchedules {
  /** Email is set up in this installation. */
  mail: boolean;
  /** The server can print the dashboard as a PDF (a browser starts there). */
  pdf: boolean;
  published: boolean;
  time_zone: string;
  can_create: boolean;
  /** Members who see the published version: the people a delivery can go to. */
  audience: { email: string; name: string }[];
  filters: ({ name: string; label: string; type: 'date_range'; default: string } | { name: string; label: string; type: 'list' })[];
  /** The relative periods a delivery may use. */
  presets: string[];
  /** Email domains outside the team a delivery may go to, as the organization approves them; none: members only. */
  outside_domains: string[];
  /** The page's key figures, which an alert can watch. */
  figures: FigureRef[];
  /** Its data sources, for an alert on another figure. */
  sources: { name: string; label: string }[];
  schedules: Schedule[];
}

export interface ScheduleInput {
  frequency: Frequency;
  weekday?: number | null;
  month_day?: number | null;
  hour: number;
  filters: Record<string, string | string[]>;
  recipients: string[];
  attach_csv: boolean;
  data_format?: string;
  attach_pdf: boolean;
  condition: AlertCondition | null;
}

/** Why a scheduled investigation's last run failed. */
export type InvestigationError = 'owner_left' | 'no_ai' | 'no_recipients' | 'budget' | 'no_answer' | 'failed' | 'send_failed';

/** A question the analysis assistant asks again on a schedule, as the person who set it, emailing its answer. */
export interface Investigation {
  id: string;
  question: string;
  /** When to send it, in the person's words; null: every time. */
  alert_when: string | null;
  /** Each answer is shared with the team, so everyone it goes to opens it. */
  share: boolean;
  frequency: Exclude<Frequency, 'hourly'>;
  weekday: number | null;
  month_day: number | null;
  hour: number;
  paused: boolean;
  recipients: { email: string; name: string }[];
  next_run_at: string | null;
  last_run_at: string | null;
  /** quiet: it ran, and its condition did not hold, so nothing was sent. */
  last_status: 'sent' | 'quiet' | 'failed' | null;
  last_error: InvestigationError | null;
  /** The last run's answer: a conversation of the person's. */
  last_conversation: string | null;
}

/** The person's scheduled investigations, and what setting one needs. */
export interface InvestigationsPage {
  mail: boolean;
  ai: boolean;
  time_zone: string;
  /** Members of the team: who the answers can go to. */
  audience: { email: string; name: string }[];
  /** What one run may spend of the team's assistant budget, at most, in US dollars. */
  max_usd: number;
  max_per_person: number;
  items: Investigation[];
}

export interface InvestigationInput {
  question: string;
  alert_when: string | null;
  share: boolean;
  frequency: Exclude<Frequency, 'hourly'>;
  weekday: number | null;
  month_day: number | null;
  hour: number;
  recipients: string[];
  language: string;
}

/** A dashboard's versions, newest first, and what each changed. */
export interface DashboardVersions {
  draft: number;
  published: number | null;
  versions: { number: number; author: string | null; source: 'web' | 'ai' | 'mcp'; saved_at: string; changes: BlockChanges }[];
}

export type DashboardFilter =
  | { name: string; type: 'date_range'; label?: string; default?: string; tabs?: string[] }
  | { name: string; type: 'list'; label?: string; tabs?: string[]; options: { data: string; column: string; count?: string } }
  | { name: string; type: 'search'; label?: string; placeholder?: string; tabs?: string[] };

export type FilterValues = Record<string, string | string[]>;

export type SourceData = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string };

export interface Dashboard extends DashboardSummary {
  /** history: an earlier version, shown to editors. */
  version: { kind: 'draft' | 'published' | 'history'; number: number; author: string | null; saved_at: string };
  can_publish_team: boolean;
  /** It has an area and this person may publish it for that area. */
  can_publish_area: boolean;
  can_publish_private: boolean;
  doc: {
    title: string;
    description?: string;
    filters?: DashboardFilter[];
    tabs?: { id: string; label: string }[];
    data?: Record<string, { dataset: string; label?: string }>;
    drill?: Record<string, { dataset: string; label?: string; inputs: string[] }>;
    look?: Look;
    /** What the assistant assumed, for an editor to check before publishing. */
    assumptions?: string[];
    html: string;
    /** A page made outside the platform draws it instead of html blocks. */
    page?: { bundle: string };
  };
  /** A page made outside the platform: where its files are, and (editors) what they are. */
  page?: OutsidePage | null;
  /** The page as the frame draws it: every element numbered, so a selection can name it. */
  frame_html: string;
  frame_plugins: string[];
  /** List filters whose choices follow other filters: changing those clears them. */
  filter_deps?: Record<string, string[]>;
  locale: string;
  /** Currency of the page's money figures: its own, the team's or the installation's. */
  currency: string;
  /** The design system it is drawn with: the one its look names, else the team's; null: the platform's look. */
  design: DesignSystemInfo | null;
  /** The script of the team's own components as this version draws them; null: none. */
  frame_components?: FrameComponents | null;
  /** Threads of comments on its blocks still open. */
  open_comments?: number;
}

/** A comment on a block of a dashboard. */
export interface DashboardComment {
  id: string;
  author: string | null;
  mine: boolean;
  /** Null once deleted: it keeps its place in the thread. */
  body: string | null;
  mentions: { id: string; name: string }[];
  created_at: string;
  edited_at: string | null;
}

/** A thread of comments on one block. */
export interface CommentThread {
  id: string;
  block: string;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  /** This person may mark it resolved or open it again. */
  can_resolve: boolean;
  comments: DashboardComment[];
}

/** Someone who sees the dashboard: a comment may mention them. */
export interface CommentPerson {
  id: string;
  name: string;
  me: boolean;
}

/** What a comment says, and the people it mentions (written in it as @Name). */
export interface CommentInput {
  body: string;
  mentions: string[];
}

/** What the person clicked in the drawn dashboard, as the frame reports it. */
export interface FrameSelection {
  /** Number of the element in the page. */
  node: number;
  block: string;
  tag: string;
  /** What it shows on screen. */
  text: string;
  /** The loop rows it was drawn with, outermost first. */
  rows: (Record<string, unknown> | undefined)[];
  /** Data sources it reads. */
  sources: string[];
  attributes: Record<string, string>;
  /** A data point inside a component: a table cell, a bar, a day of a line. */
  point?: { label?: string; column?: string; row?: Record<string, unknown> };
  /** The block and the elements between it and the selection, to widen it. */
  path: { node: number; tag: string; current: boolean }[];
}

/** An analysis answer: conclusion, findings with their evidence and confidence, and charts. */
export interface AnalysisAnswer {
  conclusion: string;
  findings: { text: string; confidence: 'confirmed' | 'likely' | 'inconclusive'; evidence: string[] }[];
  ruled_out: { explanation: string; why: string; evidence: string[] }[];
  unverified: string[];
  next_step: string;
  visuals: {
    evidence: string;
    kind: 'table' | 'bar' | 'line';
    title: string;
    x: string;
    y: string[];
    columns?: string[];
    where?: string[];
    sort_by?: string;
    order?: 'desc' | 'asc';
    limit?: number;
  }[];
  /** A scheduled question's condition: whether it held, and why. Its email went only when it did. */
  alert?: { holds: boolean; why: string };
}

/** A query result an analysis cites (E1, E2…). */
export interface Evidence {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  columns: { name: string; type: string }[];
  rows: unknown[][];
  truncated: boolean;
  /** Carried from an earlier investigation the analysis builds on: which, whose, its id there and when it was read. */
  origin?: { conversation: string; title: string; owner: string; evidence: string; at: string };
}

/** An earlier investigation an analysis builds on. */
export interface Crossed {
  id: string;
  title: string;
  owner: string;
}

/** A change made by touching the dashboard, without AI. */
export type TouchEdit =
  | { op: 'text'; node: number; text: string }
  | { op: 'move'; block: string; target: string; place: 'before' | 'after' }
  | { op: 'width'; block: string; width: 'full' | 'two-thirds' | 'half' | 'third' | 'quarter' }
  | { op: 'duplicate'; block: string }
  | { op: 'remove'; block: string }
  | { op: 'look'; look: Look }
  | { op: 'assumptions'; keep: string[] }
  /** A component's attributes set by hand: a value each, or null to take one out. */
  | { op: 'attrs'; node: number; attrs: Record<string, string | null> }
  /** What a block measures and how to read it; empty takes it out. */
  | { op: 'describe'; block: string; text: string }
  /** A rule of the page switched off, or on again. */
  | { op: 'rule'; node: number; rule: 'if' | 'when'; on: boolean };

/** An attribute of a component, as its plugin's manifest describes it. */
export interface ComponentAttribute {
  type: 'string' | 'number' | 'boolean' | 'enum' | 'data' | 'column' | 'columns' | 'format' | 'condition' | 'drill';
  description: string;
  required?: boolean;
  values?: string[];
  /** For a column, columns or condition: the attribute naming the data source it reads. */
  of?: string;
  min?: number;
  max?: number;
  default?: string | number | boolean;
}

/** A component the team's dashboards can use. */
export interface ComponentSpec {
  tag: string;
  title: string;
  description: string;
  attributes: Record<string, ComponentAttribute>;
}

/** Where a data source of a dashboard comes from. */
export interface SourceInfo {
  source: string;
  label: string;
  dataset: string;
  params: Record<string, unknown>;
  description: string | null;
  certified: boolean;
  certified_by: string | null;
  columns: { name: string; type: string }[];
  sql: string | null;
  /** How long its results are kept, in seconds: 0 not at all, null the default (five minutes). */
  cache_seconds: number | null;
  /** The datasets its query is built on, and whether a team lead certified them. */
  based_on: { name: string; certified: boolean }[];
}

export interface DrillRows {
  label: string;
  columns: { name: string; type: string; title: string }[];
  rows: unknown[][];
  truncated: boolean;
}

export interface DashboardData {
  /** As the server used them: a list keeps only what is among its choices now; a search is its text. */
  filters: Record<string, { from: string; to: string; preset: string; previous_from: string; previous_to: string } | string[] | string>;
  data: Record<string, SourceData>;
  loaded_at: string;
  /** Seconds after which the page reads its data again by itself (some of it is live); null or absent when none is. */
  refresh_seconds?: number | null;
}

export interface Invitation {
  id: string;
  email: string;
  role: Role | null;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

/** What inviting someone returns: the link only when no email was sent. */
export interface Delivery {
  email: string;
  sent: boolean;
  url?: string;
  expires_at: string;
}

export interface TeamRegion {
  currency: string | null;
  time_zone: string | null;
  locale: string | null;
}

export interface TeamAdmin {
  id: string;
  name: string;
  organization: { id: string; name: string };
  can_manage_organization: boolean;
  mail: boolean;
  /** sso: the organization's single sign-on gave this membership and keeps it up to date. */
  /** two_factor: signs in with a code after the password. */
  members: { email: string; name: string; role: Role; active: boolean; sso?: boolean; two_factor?: boolean; areas: string[] }[];
  invitations: Invitation[];
  areas: { id: string; name: string; members: string[]; dashboards: number }[];
  connections: {
    name: string;
    kind: string;
    url: string;
    username: string;
    databases: string[];
    timeout_s: number;
    max_rows: number;
    datasets: number;
    health: ConnectionHealth;
    /** Areas that query it otherwise than with the team's database user. */
    access: AreaConnectionAccess[];
    /** The database agent that reaches it, by name; null: the platform reaches it itself. */
    agent?: string | null;
  }[];
  /** The team's database agents: programs in other networks that reach databases for it. */
  agents?: DatabaseAgent[];
  plugins: {
    name: string;
    title: string;
    description: string;
    version: string;
    builtin: boolean;
    enabled: boolean;
    components: string[];
    /** What else it adds, for everyone: themes for design systems, kinds of database, file formats. */
    themes?: string[];
    connectors?: string[];
    formats?: string[];
    /** Its connectors and formats are off: whoever runs the server did not allow its server code. */
    server_off?: boolean;
  }[];
  /** Kinds of database plugins add, for the connection form. */
  connection_kinds?: PluginConnectionKind[];
  ai: AiUsage;
  /** Where the team works; each null field takes the installation's (region_defaults). */
  region: TeamRegion;
  region_defaults: { currency: string; time_zone: string; locale: string };
  /** The organization's design systems, and the team's default. */
  design: DesignChoices;
  /** The team's own components (pt-x-…) and their review. */
  own_components: OwnComponentSummary[];
  guides: TeamGuideSummary[];
  datasets: TeamDataset[];
  /** Tools of the team's applications waiting for a lead: new or changed. */
  apps_waiting: number;
  /** Pages made outside the platform waiting for a lead to allow them. */
  pages_waiting: number;
}

/** A design system read from a picture, to review before saving. */
export interface DesignSuggestion {
  name: string;
  tokens: DesignTokens;
  /** What the assistant saw, in the person's language. */
  notes: string;
  /** What the platform changed: accent_contrast (darkened to be read), palette (filled out), or a choice it did not know. */
  fixed: string[];
}

/** What a lead decided about a tool of an application. */
export type AppToolClass = 'read' | 'sensitive' | 'action' | 'blocked';
/** What the assistant may do with it now. */
export type AppToolStatus = 'unclassified' | 'enabled' | 'changed' | 'blocked';

export interface AppTool {
  name: string;
  title: string | null;
  description: string;
  input_schema: Record<string, unknown>;
  class: AppToolClass | null;
  status: AppToolStatus;
  /** What the server's annotations suggest. */
  suggestion: AppToolClass | null;
  approved_by: string | null;
  approved_at: string | null;
  max_per_turn: number;
  max_per_day: number;
  calls_24h: number;
  failed_24h: number;
}

/** One of the team's other applications, through its MCP server. */
export interface TeamApp {
  name: string;
  description: string;
  url: string;
  header_name: string | null;
  has_secret: boolean;
  timeout_s: number;
  /** Who the application sees asking: the team's key, or each person's own account (with the team's key as fallback). */
  sign_in: AppSignIn;
  /** People who connected their own account in it. */
  accounts: number;
  checked_at: string | null;
  created_by: string | null;
  tools: AppTool[];
}

export type AppSignIn = 'team' | 'person' | 'person_or_team';

/** A team application that uses each person's account, and whether this person connected theirs. */
export interface MyAppAccount {
  name: string;
  description: string;
  sign_in: Exclude<AppSignIn, 'team'>;
  connected_at: string | null;
}

export interface AppCall {
  at: string;
  app: string;
  tool: string;
  by: string | null;
  outcome: 'ok' | 'error' | 'timeout' | 'unreachable' | 'refused';
  error: string | null;
  duration_ms: number;
  bytes: number;
  /** Null for a sensitive tool: its arguments are not kept. */
  args: unknown;
  /** What made it: the assistant reading, an action a person confirmed, or a dataset (a dashboard). */
  source: 'assistant' | 'action' | 'dataset';
}

export interface AppInput {
  name?: string;
  description?: string;
  url?: string;
  /** Null takes the header off. */
  header_name?: string | null;
  secret?: string;
  timeout_s?: number;
  sign_in?: AppSignIn;
}

/** What reading an application's tools again found. */
export interface AppToolChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

/** How a connection has been doing, from the queries the platform ran on it. */
export interface ConnectionHealth {
  status: 'unused' | 'ok' | 'failing';
  last_ok_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
  queries_24h: number;
  errors_24h: number;
  median_ms_24h: number | null;
}

/** One entry of the audit log. */
export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  actor: { name: string; email: string } | null;
  team: { id: string; name: string } | null;
}

export interface AuditPage {
  entries: AuditEntry[];
  more: boolean;
}

/** A dataset as the team's leads review it. */
export interface TeamDataset {
  name: string;
  description: string;
  connection: string;
  parameters: number;
  columns: number;
  used_by: { name: string; title: string }[];
  updated_at: string;
  updated_by: string | null;
  certified: boolean;
  certified_at: string | null;
  certified_by: string | null;
  /** How long its results are kept for dashboards, in seconds: 0 not at all, null the default (five minutes; 30 seconds for one that reads an application). */
  cache_seconds: number | null;
  /** It reads a tool of one of the team's applications ({{app:…}}). */
  reads_apps: boolean;
  /** The datasets its query selects from ({{dataset:name}}), and those that select from it. */
  based_on: string[];
  base_of: string[];
}

/** append: each run's rows added with its time (a history); replace: the table is the last run (a copy). */
export type ExtractMode = 'append' | 'replace';

/** A dataset saved on a schedule into a table of imported files. */
export interface DatasetExtract {
  id: string;
  dataset: string;
  table: string;
  mode: ExtractMode;
  every_minutes: number;
  /** Days an appended extract keeps; null for a copy. */
  keep_days: number | null;
  /** Whose reading of the dataset it saves. */
  created_by: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: 'ok' | 'failed' | null;
  last_error: string | null;
  last_rows: number | null;
  paused: boolean;
}

/** How often an extract can run, in minutes, and how many days an appended one keeps. */
export const EXTRACT_EVERY = [15, 30, 60, 360, 1440] as const;
export const EXTRACT_KEEP = [7, 30, 90, 365] as const;

/** The lengths a lead can choose to keep a dataset's results for, in seconds. */
export const CACHE_CHOICES = [0, 10, 30, 60, 300, 900, 3600, 21600, 86400] as const;

/** How a dataset's runs went: the last day, and its latest runs. */
export interface DatasetRuns {
  day: { runs: number; failed: number; median_ms: number | null };
  runs: { at: string; by: string | null; source: string; duration_ms: number; rows: number | null; error: string | null }[];
}

export interface TeamDatasetDetail extends Omit<TeamDataset, 'parameters' | 'columns'> {
  sql: string;
  parameters: { name: string; type: string; description?: string }[];
  columns: { name: string; type: string }[];
}

/** A guide for the assistant, written by the team's leads. */
export interface TeamGuide {
  name: string;
  description: string;
  body: string;
  updated_at: string;
  updated_by: string | null;
}

/** A guide as the team's administration lists it. */
export interface TeamGuideSummary {
  name: string;
  description: string;
  /** Characters of the instructions (SKILL.md). */
  size: number;
  updated_at: string;
  updated_by: string | null;
  /** The files that come with the guide, and their characters. */
  files: number;
  files_size: number;
  /** Files that neither the instructions nor another file name (the reader's "Not mentioned"). */
  unmentioned: number;
}

/** A file that comes with a guide (a skill folder's references, examples, SQL). */
export interface GuideFile {
  path: string;
  size: number;
  /** Its first heading, or a comment on its first line. */
  title: string;
  updated_at: string;
  updated_by: string | null;
  /** How the assistant reads it when it opens it: whole, its outline then one section, or its start then some lines. */
  reads: GuideReadMode;
  /** Whether the guide's instructions or another of its files name it (its path, its name or its folder). */
  mentioned: boolean;
}

/** The lines of a guide that hold every word searched for. */
export interface GuideSearch {
  query: string;
  /** Lines found in all; matches holds the first ones. */
  total: number;
  matches: { guide: string; file: string; line: number; heading?: string; text: string }[];
  /** The words looked for, without case or accents, to mark them in each line. */
  words: string[];
}

/** What importing a skill folder did. */
export interface GuideImport {
  name: string;
  status: 'created' | 'replaced';
  files: number;
  characters: number;
  skipped: { path: string; reason: GuideFileProblem }[];
}

/** A team's assistant spending this month, in US dollars. */
export interface AiUsage {
  enabled: boolean;
  used_usd: number;
  limit_usd: number;
  default_limit: boolean;
}

/** Claude through Anthropic's API, or a model behind an OpenAI-compatible API. */
export type AiProvider = 'anthropic' | 'openai';

export interface OrganizationAi {
  configured: boolean;
  key_hint: string | null;
  provider: AiProvider;
  /** The API's address, for another provider's model. */
  base_url: string | null;
  model: string;
  /** Another provider's prices, in US dollars per million tokens. */
  price_input: number | null;
  price_output: number | null;
  /** The platform no longer offers the chosen model: the assistant stops until an admin chooses another. */
  model_retired?: boolean;
  team_monthly_limit_usd: number;
  updated_at: string | null;
  models: { id: string; label: string }[];
  teams: { team: string; name: string; used_usd: number; limit_usd: number | null }[];
}

export interface BlockChanges {
  added: string[];
  changed: string[];
  removed: string[];
  settings: boolean;
}

export interface ChatChange {
  dashboard: string;
  title: string;
  from: number;
  to: number;
  blocks: BlockChanges;
}

export type ChatItem =
  | { kind: 'user'; turn: number; text: string }
  | { kind: 'text'; turn: number; text: string }
  | { kind: 'progress'; turn: number; text: string }
  /** images: pictures the tool took (the assistant looking at a dashboard), as files of the conversation. */
  | { kind: 'tool'; turn: number; id: string; name: string; ok: boolean | null; evidence?: string; images?: string[] }
  /** rating: what the people who read it thought of it. */
  | { kind: 'analysis'; turn: number; answer: AnalysisAnswer; rating?: RatingSummary }
  | { kind: 'file'; turn: number; name: string; media_type: string; file_kind: 'image' | 'pdf' | 'text' }
  | { kind: 'plan'; turn: number; plan: Plan }
  | { kind: 'proposals'; turn: number; proposals: Proposal[] }
  | ({ kind: 'change'; turn: number; undoable: boolean; undone: boolean } & ChatChange)
  /** An action in one of the team's applications the assistant proposed: it runs only when the person confirms it. */
  | { kind: 'action'; turn: number; id: string; action: AppAction };

/** A call of an application's action tool, as the assistant proposed it. */
export interface AppAction {
  id: string;
  app: string;
  tool: string;
  title: string | null;
  args: Record<string, unknown>;
  status: 'pending' | 'running' | 'done' | 'failed' | 'rejected' | 'expired';
  /** What the application answered, or why it did not run. */
  result: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

/** build: next to a dashboard. analysis: questions about the data. create: started in the creation wizard. */
export type ConversationMode = 'build' | 'analysis' | 'create';

/** The assistant's plan for a new dashboard, in plain words, to correct before it builds. */
export interface Plan {
  title: string;
  summary: string;
  sources: { dataset: string; status: 'existing' | 'new'; reads: string; counts: string; sql: string; certified: boolean }[];
  measures: { name: string; definition: string }[];
  filters: { label: string; kind: 'date_range' | 'list'; default: string }[];
  blocks: { name: string; shows: string }[];
  not_found: string[];
  assumptions: string[];
  questions: string[];
}

/** A dashboard the team's data supports, offered when exploring. */
export interface Proposal {
  title: string;
  pitch: string;
  uses: string[];
}

/** The creation wizard's choices, sent with each of its messages. */
export interface WizardChoices {
  phase: 'propose' | 'plan' | 'build';
  start?: 'describe' | 'report' | 'template' | 'explore';
  connection?: string;
  template?: { dashboard: string } | { shared: string } | { starter: string };
  look?: Look;
}

/** How an area queries a connection when not with the team's database user: one of its own, or none. */
export interface AreaConnectionAccess {
  area: string;
  area_name: string;
  access: 'own' | 'none';
  username: string | null;
}

/** How long an organization keeps what its people asked and did, in days; null: as long as it exists. */
export interface Retention {
  conversations: number | null;
  query_log: number;
  activity: number | null;
}

/** The lengths an admin may choose for each, in days. */
export const RETENTION_CHOICES = {
  conversations: [30, 90, 180, 365, 730, null],
  query_log: [7, 30, 90, 180, 365],
  activity: [90, 365, 730, 1825, null],
} as const;

export interface CreateOptions {
  connections: { name: string; kind: string; databases: string[] }[];
  datasets: number;
  certified: number;
  can_save_datasets: boolean;
  starters: string[];
  /** Templates other teams of the organization share with this one. */
  shared_templates: { id: string; title: string; team: string }[];
}

export interface UploadedFile {
  id: string;
  name: string;
  kind: 'image' | 'pdf' | 'text';
  size: number;
}

export interface Conversation {
  id: string;
  title: string;
  mode: ConversationMode;
  dashboard: string | null;
  running: boolean;
  items: ChatItem[];
  /** The person's own; false: an investigation another member shared with the team, read only. */
  mine?: boolean;
  owner?: string;
  shared?: boolean;
  /** A shared one a team lead offers as a reference question. */
  reference?: boolean;
  can_reference?: boolean;
  /** The earlier investigations it builds on. */
  crossed?: Crossed[];
  /** It read a sensitive tool of the team's applications: it is not shared with the team. */
  sensitive?: boolean;
}

/** What readers thought of an answer: how many found it useful or not, the person's own word, and the notes. */
export interface RatingSummary {
  up: number;
  down: number;
  mine: { rating: 1 | -1; note: string | null } | null;
  notes: { name: string; rating: 1 | -1; note: string }[];
}

/** An investigation shared in the team. */
export interface SharedInvestigation {
  id: string;
  title: string;
  owner: string;
  mine: boolean;
  shared_at: string;
  reference: boolean;
  /** The question it asked, whole, to ask it again. */
  question: string;
  up: number;
  down: number;
}

/** What the server streams while the assistant works. */
export type ChatEvent =
  | { type: 'turn'; turn: number; conversation: string }
  | { type: 'block'; kind: 'text' | 'progress' }
  | { type: 'text'; delta: string }
  | { type: 'progress'; delta: string }
  | { type: 'tool'; id: string; name: string }
  | { type: 'tool_done'; id: string; ok: boolean; evidence?: string; images?: string[] }
  | { type: 'analysis'; answer: AnalysisAnswer }
  | { type: 'plan'; plan: Plan }
  | { type: 'proposals'; proposals: Proposal[] }
  | ({ type: 'change' } & ChatChange)
  | { type: 'action'; id: string; action: AppAction }
  | { type: 'usage'; used_usd: number; limit_usd: number }
  | { type: 'notice'; code: string; message: string }
  | { type: 'error'; code: string; message: string; params?: Record<string, unknown> }
  | { type: 'done'; turn: number };

/** Where the person is, so the assistant knows what "this chart" means. */
export interface ChatContext {
  dashboard?: string;
  version?: 'draft' | 'published' | number;
  tab?: string;
  filters?: FilterValues;
  language?: string;
  /** What is selected: which element and what it showed. The server reads the element from the page. */
  selection?: Pick<FrameSelection, 'node' | 'text' | 'rows' | 'point'>;
  /** The creation wizard's step and choices. */
  wizard?: WizardChoices;
}

export interface OrganizationAdmin {
  id: string;
  name: string;
  mail: boolean;
  admins: { email: string; name: string }[];
  invitations: Invitation[];
  teams: { id: string; name: string; members: number; leads: string[] }[];
  /** Whether people may create share links, and how many work now. */
  share_links: boolean;
  /** Members who sign in with a password also need a code from an app. */
  require_two_factor?: boolean;
  /** How long it keeps assistant conversations, the query log and the activity log, in days; null as long as it exists. */
  retention?: Retention;
  active_share_links: number;
  /** Email domains scheduled deliveries may go to outside the teams, and how many addresses get them. */
  delivery_domains: string[];
  outside_recipients: number;
  design_systems: DesignSystem[];
  /** Themes plugins offer, to add as design systems. */
  plugin_themes?: PluginTheme[];
  /** The organization's single sign-on, null when it has none; the redirect URI its provider must know. */
  sso: SsoSettings | null;
  sso_redirect_uri: string;
  /** The organization's directory (SCIM): its address, its token, and the people and groups it keeps. */
  scim?: ScimStatus;
}

export interface ScimStatus {
  url: string;
  token: { prefix: string; created_at: string; last_used_at: string | null } | null;
  people: { active: number; inactive: number };
  groups: number;
  /** It works within the single sign-on's domains, with its group rules: without one it refuses. */
  ready: boolean;
}

/** A kind of database a plugin adds: the address schemes that pick it, and whether it takes a user and password. */
export interface PluginConnectionKind {
  kind: string;
  title: string;
  description: string;
  schemes: string[];
  example: string;
  credentials: boolean;
}

/** A theme a plugin offers, to add as a design system of the organization. */
export interface PluginTheme {
  plugin: string;
  plugin_title: string;
  id: string;
  name: string;
  description: string;
  tokens: DesignTokens;
}

/** A rule of single sign-on: people in this group of the provider ("*": everyone) get this team and role. */
export interface SsoRule {
  group: string;
  team: string;
  role: Role;
}

/** An organization's identity provider (OpenID Connect), as its admins see it: the secret never comes back. */
export interface SsoSettings {
  issuer: string;
  client_id: string;
  has_secret: boolean;
  label: string;
  domains: string[];
  groups_claim: string;
  rules: SsoRule[];
  required: boolean;
  enabled: boolean;
  redirect_uri: string;
  updated_at: string;
}

export interface SsoInput {
  issuer: string;
  client_id: string;
  /** Empty: keep the one saved. */
  client_secret: string;
  label: string;
  domains: string;
  groups_claim: string;
  rules: SsoRule[];
  required: boolean;
  enabled: boolean;
}

export interface InstallationAdmin {
  mail: boolean;
  organizations: { id: string; name: string; teams: number; admins: string[] }[];
  people: { email: string; name: string; installation_admin: boolean; active: boolean; deactivated?: boolean; teams: string[]; admin_of: string[] }[];
}

export interface InvitationView {
  email: string;
  kind: 'team' | 'organization';
  role: Role | null;
  team: string | null;
  organization: string;
  invited_by: string | null;
  expires_at: string;
  status: 'open' | 'expired' | 'used';
  account_exists: boolean;
  signed_in_as: string | null;
}

export interface DatabaseAgent {
  name: string;
  prefix: string;
  created_at: string;
  last_seen_at: string | null;
  /** It asked for work in the last 45 seconds. */
  online: boolean;
  version: string | null;
  host: string | null;
  /** The addresses it says it reaches. */
  allow: string[];
  connections: string[];
}

export interface ConnectionInput {
  name?: string;
  url?: string;
  username?: string;
  password?: string;
  /** The team's agent that reaches it; '' for none (the platform reaches it itself). */
  agent?: string;
  databases?: string[];
  timeout_s?: number;
  max_rows?: number;
}

const enc = encodeURIComponent;
const teamPath = (team: string) => `/api/admin/teams/${team.split('/').map(enc).join('/')}`;
/** A guide file's path in a URL: each part encoded, the slashes kept. */
const filePath = (path: string) => path.split('/').map(enc).join('/');

/** What a plugin adds, in the gallery's words. */
export type PluginAdds = 'components' | 'themes' | 'connectors' | 'formats';

/** The installation's plugins and its gallery, for the installation's admins. */
export interface PluginsAdmin {
  installed: {
    name: string;
    version: string;
    title: string;
    description: string;
    source: 'shipped' | 'installed';
    adds: PluginAdds[];
    server: boolean;
    server_runs: boolean;
    /** Removed from the folder: it goes at the next start. */
    removed: boolean;
    /** Another version on disk: it loads at the next start. */
    next_version: string | null;
  }[];
  /** Installed since the server started: they load at the next start. */
  pending: { name: string; version: string }[];
  gallery: {
    url: string;
    error: string | null;
    problems: string[];
    plugins: {
      name: string;
      version: string;
      title: string;
      description: string;
      author?: string;
      homepage?: string;
      license?: string;
      adds: PluginAdds[];
      server: boolean;
      status: 'available' | 'installed' | 'update' | 'shipped';
    }[];
  } | null;
  server_plugins: string[];
}

export const admin = {
  installation: () => request<InstallationAdmin>('GET', '/api/admin/installation'),
  plugins: () => request<PluginsAdmin>('GET', '/api/admin/plugins'),
  installPlugin: (name: string, upgrade = false) =>
    request<{ name: string; version: string; replaced: string | null; server: boolean; server_runs: boolean }>('POST', '/api/admin/plugins/install', { name, upgrade }),
  removePlugin: (name: string) => request<{ ok: true }>('DELETE', `/api/admin/plugins/${enc(name)}`),
  createOrganization: (name: string, id?: string) => request<{ id: string; name: string }>('POST', '/api/admin/organizations', { name, id }),
  resetLink: (email: string) => request<{ email: string; url: string; expires_at: string }>('POST', '/api/admin/people/reset-link', { email }),

  organization: (org: string) => request<OrganizationAdmin>('GET', `/api/admin/orgs/${enc(org)}`),
  createTeam: (org: string, name: string, id?: string) =>
    request<{ id: string; name: string; ref: string }>('POST', `/api/admin/orgs/${enc(org)}/teams`, { name, id }),
  renameTeam: (org: string, team: string, change: { name?: string; id?: string }) =>
    request<{ id: string; name: string; ref: string }>('PATCH', `/api/admin/orgs/${enc(org)}/teams/${enc(team)}`, change),
  inviteAdmin: (org: string, email: string) => request<Delivery>('POST', `/api/admin/orgs/${enc(org)}/invitations`, { email }),
  renewAdminInvitation: (org: string, id: string) => request<Delivery>('POST', `/api/admin/orgs/${enc(org)}/invitations/${enc(id)}/renew`, {}),
  withdrawAdminInvitation: (org: string, id: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/invitations/${enc(id)}`),
  removeAdmin: (org: string, email: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/admins/${enc(email)}`),

  team: (team: string) => request<TeamAdmin>('GET', teamPath(team)),
  invite: (team: string, email: string, role: Role) => request<Delivery>('POST', `${teamPath(team)}/invitations`, { email, role }),
  renewInvitation: (team: string, id: string) => request<Delivery>('POST', `${teamPath(team)}/invitations/${enc(id)}/renew`, {}),
  withdrawInvitation: (team: string, id: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/invitations/${enc(id)}`),
  setRole: (team: string, email: string, role: Role) => request<{ ok: true }>('PATCH', `${teamPath(team)}/members/${enc(email)}`, { role }),
  removeMember: (team: string, email: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/members/${enc(email)}`),
  createArea: (team: string, name: string) => request<{ id: string; name: string }>('POST', `${teamPath(team)}/areas`, { name }),
  renameArea: (team: string, area: string, name: string) => request<{ ok: true }>('PATCH', `${teamPath(team)}/areas/${enc(area)}`, { name }),
  deleteArea: (team: string, area: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/areas/${enc(area)}`),
  addToArea: (team: string, area: string, email: string) => request<{ ok: true }>('PUT', `${teamPath(team)}/areas/${enc(area)}/members/${enc(email)}`),
  removeFromArea: (team: string, area: string, email: string) =>
    request<{ ok: true }>('DELETE', `${teamPath(team)}/areas/${enc(area)}/members/${enc(email)}`),
  checkConnection: (team: string, input: ConnectionInput) => request<{ databases: string[] }>('POST', `${teamPath(team)}/connections/check`, input),
  createConnection: (team: string, input: ConnectionInput) => request<{ ok: true; extra: string[] }>('POST', `${teamPath(team)}/connections`, input),
  updateConnection: (team: string, name: string, input: ConnectionInput) =>
    request<{ ok: true; extra: string[] }>('PATCH', `${teamPath(team)}/connections/${enc(name)}`, input),
  testConnection: (team: string, name: string) =>
    request<{ ok: true; missing: string[]; extra: string[] }>('POST', `${teamPath(team)}/connections/${enc(name)}/test`, {}),
  deleteConnection: (team: string, name: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/connections/${enc(name)}`),
  /** A database agent of the team, and its token: shown once. */
  createAgent: (team: string, name: string) => request<{ name: string; token: string; prefix: string }>('POST', `${teamPath(team)}/agents`, { name }),
  rotateAgentToken: (team: string, name: string) => request<{ name: string; token: string; prefix: string }>('POST', `${teamPath(team)}/agents/${enc(name)}/token`, {}),
  deleteAgent: (team: string, name: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/agents/${enc(name)}`),
  /** The team's applications (MCP servers), their tools and the latest calls. */
  apps: (team: string) => request<{ apps: TeamApp[]; calls: AppCall[] }>('GET', `${teamPath(team)}/apps`),
  createApp: (team: string, input: AppInput) => request<{ ok: true; tools: number; needs_account?: true }>('POST', `${teamPath(team)}/apps`, input),
  updateApp: (team: string, name: string, input: AppInput) => request<{ ok: true } & AppToolChanges>('PATCH', `${teamPath(team)}/apps/${enc(name)}`, input),
  deleteApp: (team: string, name: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/apps/${enc(name)}`),
  refreshApp: (team: string, name: string) => request<{ ok: true } & AppToolChanges>('POST', `${teamPath(team)}/apps/${enc(name)}/refresh`, {}),
  /** A lead's decision about a tool, for the version it has now, and its limits. */
  classifyTool: (team: string, app: string, tool: string, body: { class: AppToolClass; max_per_turn?: number; max_per_day?: number }) =>
    request<{ ok: true; status: AppToolStatus }>('PUT', `${teamPath(team)}/apps/${enc(app)}/tools/${enc(tool)}`, body),
  /** The same decision about several tools at once. */
  classifyTools: (team: string, app: string, tools: string[], cls: AppToolClass) =>
    request<{ ok: true; decided: number }>('PUT', `${teamPath(team)}/apps/${enc(app)}/tools`, { tools, class: cls }),
  /** An area queries the connection as a database user of its own (tried first), or not at all. */
  setAreaAccess: (team: string, conn: string, area: string, body: { access: 'own'; username: string; password: string } | { access: 'none' }) =>
    request<{ access: 'own' | 'none'; missing: string[] }>('PUT', `${teamPath(team)}/connections/${enc(conn)}/access/${enc(area)}`, body),
  /** The area queries the connection with the team's database user again. */
  clearAreaAccess: (team: string, conn: string, area: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/connections/${enc(conn)}/access/${enc(area)}`),
  setShareLinks: (org: string, enabled: boolean) => request<{ enabled: boolean }>('PUT', `/api/admin/orgs/${enc(org)}/share-links`, { enabled }),
  setTwoFactorRequired: (org: string, required: boolean) => request<{ required: boolean }>('PUT', `/api/admin/orgs/${enc(org)}/two-factor`, { required }),
  setRetention: (org: string, retention: Partial<Retention>) => request<Retention>('PUT', `/api/admin/orgs/${enc(org)}/retention`, retention),
  /** Takes two-step sign-in off a member who lost their phone and recovery codes (organization admins). */
  resetTwoFactor: (team: string, email: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/members/${enc(email)}/two-factor`),
  /** Domains as typed (separated by commas or spaces); the answer has them as saved. */
  setDeliveryDomains: (org: string, domains: string) => request<{ domains: string[] }>('PUT', `/api/admin/orgs/${enc(org)}/delivery-domains`, { domains }),
  /** A new design system of the organization (no id) or a change to one; the answer has it as saved. */
  saveDesignSystem: (org: string, id: string | null, input: { name: string; tokens: DesignTokens }) =>
    id === null
      ? request<DesignSystem>('POST', `/api/admin/orgs/${enc(org)}/design-systems`, input)
      : request<DesignSystem>('PUT', `/api/admin/orgs/${enc(org)}/design-systems/${enc(id)}`, input),
  deleteDesignSystem: (org: string, id: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/design-systems/${enc(id)}`),
  /** The style of a picture (a report, a page) as design tokens, for an admin to review: nothing is saved. */
  designFromImage: (org: string, file: File, language: string) =>
    request<DesignSuggestion>('POST', `/api/admin/orgs/${enc(org)}/design-systems/from-image?language=${enc(language)}`, file, {
      headers: { 'content-type': file.type || 'application/octet-stream' },
    }),
  ownComponent: (team: string, tag: string) => request<{ tag: string; versions: OwnComponentVersion[] }>('GET', `${teamPath(team)}/components/${enc(tag)}`),
  /** A lead approves or rejects the version waiting for review. */
  reviewComponent: (team: string, tag: string, version: number, decision: 'approve' | 'reject', note: string) =>
    request<{ tag: string; versions: OwnComponentVersion[] }>('POST', `${teamPath(team)}/components/${enc(tag)}/${version}/review`, { decision, note }),
  deleteComponent: (team: string, tag: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/components/${enc(tag)}`),
  /** Pages made outside the platform waiting for a lead: their files, at a folder they can be opened from. */
  pendingPages: (team: string) => request<{ pages: PendingPage[] }>('GET', `${teamPath(team)}/pages`),
  allowPendingPage: (team: string, bundle: string) => request<{ allowed: true; sites: string[] }>('POST', `${teamPath(team)}/pages/${enc(bundle)}/allow`, {}),
  /** Saves the organization's single sign-on, once the server checked that its provider answers. */
  saveSso: (org: string, input: SsoInput) => request<SsoSettings>('PUT', `/api/admin/orgs/${enc(org)}/sso`, input),
  removeSso: (org: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/sso`),
  /** A new token for the organization's directory, replacing the one it had: shown once. */
  createScimToken: (org: string) => request<{ token: string; prefix: string }>('POST', `/api/admin/orgs/${enc(org)}/scim-token`, {}),
  removeScimToken: (org: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/scim-token`),
  /** The design system the team's dashboards use unless they pick another; null: the platform's look. */
  setTeamDesignSystem: (team: string, design: string | null) => request<{ design: string | null }>('PUT', `${teamPath(team)}/design-system`, { design }),
  /** Deletes or renames a dataset no dashboard uses. */
  deleteDataset: (team: string, name: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/datasets/${enc(name)}`),
  renameDataset: (team: string, name: string, next: string) => request<{ ok: true }>('PATCH', `${teamPath(team)}/datasets/${enc(name)}`, { name: next }),
  /** Where the team works: currency, time zone and number and date format; empty fields take the installation's. */
  setTeamRegion: (team: string, region: TeamRegion) => request<TeamRegion>('PUT', `${teamPath(team)}/region`, region),
  setPlugin: (team: string, plugin: string, enabled: boolean) =>
    request<{ ok: true }>(enabled ? 'PUT' : 'DELETE', `${teamPath(team)}/plugins/${enc(plugin)}`),
  dataset: (team: string, name: string) => request<TeamDatasetDetail>('GET', `${teamPath(team)}/datasets/${enc(name)}`),
  datasetRuns: (team: string, name: string) => request<DatasetRuns>('GET', `${teamPath(team)}/datasets/${enc(name)}/runs`),
  /** Datasets saved on a schedule into tables of imported files. */
  extracts: (team: string) => request<{ extracts: DatasetExtract[] }>('GET', `${teamPath(team)}/extracts`),
  createExtract: (team: string, input: { dataset: string; table: string; mode: ExtractMode; every_minutes: number; keep_days?: number }) =>
    request<{ extract: DatasetExtract }>('POST', `${teamPath(team)}/extracts`, input),
  updateExtract: (team: string, id: string, input: { every_minutes?: number; keep_days?: number; paused?: boolean }) =>
    request<{ extract: DatasetExtract }>('PATCH', `${teamPath(team)}/extracts/${enc(id)}`, input),
  deleteExtract: (team: string, id: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/extracts/${enc(id)}`),
  /** Runs it now; its next run is a whole interval later. */
  runExtract: (team: string, id: string) => request<{ extract: DatasetExtract }>('POST', `${teamPath(team)}/extracts/${enc(id)}/run`, {}),
  certifyDataset: (team: string, name: string, on: boolean) =>
    request<{ ok: true }>(on ? 'PUT' : 'DELETE', `${teamPath(team)}/datasets/${enc(name)}/certified`),
  /** How long dashboards are served a dataset's results before its query runs again; null is the default. */
  setDatasetCache: (team: string, name: string, seconds: number | null) =>
    request<{ seconds: number | null }>('PUT', `${teamPath(team)}/datasets/${enc(name)}/cache`, { seconds }),
  guide: (team: string, name: string) => request<TeamGuide>('GET', `${teamPath(team)}/guides/${enc(name)}`),
  createGuide: (team: string, guide: { name: string; description: string; body: string }) =>
    request<{ name: string; status: 'created' }>('POST', `${teamPath(team)}/guides`, guide),
  updateGuide: (team: string, name: string, guide: { name: string; description: string; body: string }) =>
    request<{ name: string; status: 'updated' }>('PUT', `${teamPath(team)}/guides/${enc(name)}`, guide),
  deleteGuide: (team: string, name: string) => request<{ ok: true }>('DELETE', `${teamPath(team)}/guides/${enc(name)}`),
  /** Imports a skill folder; replace swaps a guide of the same name for it. */
  importGuide: (team: string, files: { path: string; text: string }[], replace: boolean) =>
    request<GuideImport>('POST', `${teamPath(team)}/guides/import`, { files, replace }),
  /** A guide's files, and the paths removed from it that its next import leaves out. */
  guideFiles: (team: string, name: string) => request<{ files: GuideFile[]; removed: string[] }>('GET', `${teamPath(team)}/guides/${enc(name)}/files`),
  /** Lets the files removed from a guide come back with its next import. */
  allowRemovedFiles: (team: string, name: string) => request<{ allowed: number }>('DELETE', `${teamPath(team)}/guides/${enc(name)}/removed`),
  /** Where the guide downloads as its skill folder, zipped. */
  guideZipUrl: (team: string, name: string) => `${teamPath(team)}/guides/${enc(name)}/zip`,
  guideFile: (team: string, name: string, path: string) =>
    request<GuideFile & { body: string }>('GET', `${teamPath(team)}/guides/${enc(name)}/files/${filePath(path)}`),
  deleteGuideFile: (team: string, name: string, path: string) =>
    request<{ ok: true }>('DELETE', `${teamPath(team)}/guides/${enc(name)}/files/${filePath(path)}`),
  /** The lines of one guide (its instructions and files) that hold every word of q. */
  searchGuide: (team: string, name: string, q: string, signal?: AbortSignal) =>
    request<GuideSearch>('GET', `${teamPath(team)}/guides/${enc(name)}/search?q=${enc(q)}`, undefined, { signal }),
  organizationAudit: (org: string, before?: number) =>
    request<AuditPage>('GET', `/api/admin/orgs/${enc(org)}/audit${before ? `?before=${before}` : ''}`),
  teamAudit: (team: string, before?: number) => request<AuditPage>('GET', `${teamPath(team)}/audit${before ? `?before=${before}` : ''}`),
  organizationAi: (org: string) => request<OrganizationAi>('GET', `/api/admin/orgs/${enc(org)}/ai`),
  saveOrganizationAi: (
    org: string,
    input: {
      api_key?: string;
      model?: string;
      team_monthly_limit_usd?: number;
      provider?: AiProvider;
      base_url?: string;
      price_input?: number | null;
      price_output?: number | null;
    },
  ) =>
    request<OrganizationAi>('PUT', `/api/admin/orgs/${enc(org)}/ai`, input),
  removeOrganizationAi: (org: string) => request<{ ok: true }>('DELETE', `/api/admin/orgs/${enc(org)}/ai`),
  setTeamAiLimit: (org: string, team: string, limit: number | null) =>
    request<{ ok: true }>('PUT', `/api/admin/orgs/${enc(org)}/teams/${enc(team)}/ai`, { limit_usd: limit }),
};

/** The stream of an answer ended before the server said it was done: what arrived is only part of it. */
export class StreamInterrupted extends Error {}

/**
 * Reads a server-sent event stream from a POST response, one event at a time,
 * until the server says the turn is done (or failed). A stream that ends before
 * that was cut off, and says so. Whatever happens, the response is closed when
 * this returns, so the server stops a turn nobody reads any more.
 */
async function readEvents(res: Response, onEvent: (e: ChatEvent) => void) {
  if (!res.body) throw new StreamInterrupted(t('chat.interrupted'));
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n?/g, '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        // Lines starting with ":" are comments the server sends to keep the connection open.
        const data = chunk
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        const event = JSON.parse(data) as ChatEvent;
        if (event.type === 'done' || event.type === 'error') finished = true;
        onEvent(event);
      }
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  if (!finished) throw new StreamInterrupted(t('chat.interrupted'));
}

export const investigations = {
  list: () => request<InvestigationsPage>('GET', '/api/investigations'),
  create: (input: InvestigationInput) => request<Investigation>('POST', '/api/investigations', input),
  update: (id: string, input: Partial<InvestigationInput> & { paused?: boolean }) => request<Investigation>('PUT', `/api/investigations/${enc(id)}`, input),
  remove: (id: string) => request<{ ok: true }>('DELETE', `/api/investigations/${enc(id)}`),
  /** Runs it within a minute, as at its time. */
  run: (id: string) => request<Investigation>('POST', `/api/investigations/${enc(id)}/run`),
};

export const chat = {
  status: () => request<AiUsage>('GET', '/api/ai/status'),
  list: (dashboard?: string) =>
    request<{ conversations: { id: string; title: string; dashboard: string | null; mode: ConversationMode; updated_at: string }[] }>(
      'GET',
      `/api/chat${dashboard ? `?dashboard=${enc(dashboard)}` : ''}`,
    ),
  create: (dashboard?: string, mode: ConversationMode = 'build') => request<{ id: string }>('POST', '/api/chat', { ...(dashboard ? { dashboard } : {}), mode }),
  evidence: (id: string, evidence: string) => request<Evidence>('GET', `/api/chat/${enc(id)}/evidence/${enc(evidence)}`),
  /** Where a picture of a conversation is served: one the assistant took looking at a dashboard. */
  pictureUrl: (id: string, file: string) => `/api/chat/${enc(id)}/files/${enc(file)}`,
  /** Pins a table or chart of an answer to a dashboard: a new dataset and a block in its draft. */
  pin: (id: string, input: { dashboard: string; tab?: string; visual: AnalysisAnswer['visuals'][number] }) =>
    request<{ dashboard: string; version: number; from: number; block: string; dataset: string }>('POST', `/api/chat/${enc(id)}/pin`, input),
  get: (id: string) => request<Conversation>('GET', `/api/chat/${enc(id)}`),
  /** The investigations shared in the team, reference questions first. */
  shared: () => request<{ investigations: SharedInvestigation[] }>('GET', '/api/chat/shared'),
  share: (id: string, shared: boolean) => request<{ shared: boolean }>('POST', `/api/chat/${enc(id)}/share`, { shared }),
  /** Builds an analysis on earlier investigations: their evidence comes into it. */
  cross: (id: string, investigations: string[]) => request<{ crossed: Crossed[] }>('POST', `/api/chat/${enc(id)}/cross`, { investigations }),
  reference: (id: string, reference: boolean) => request<{ reference: boolean }>('POST', `/api/chat/${enc(id)}/reference`, { reference }),
  rate: (id: string, turn: number, rating: 1 | -1 | null, note?: string) =>
    request<RatingSummary>('POST', `/api/chat/${enc(id)}/rating`, { turn, rating, ...(note ? { note } : {}) }),
  createOptions: () => request<CreateOptions>('GET', '/api/create/options'),
  /** Uploads a file for the assistant to read with the next message. */
  upload: (id: string, file: File) =>
    request<UploadedFile>('POST', `/api/chat/${enc(id)}/files?name=${enc(file.name)}`, file, { headers: { 'content-type': file.type || 'application/octet-stream' } }),
  remove: (id: string) => request<{ ok: true }>('DELETE', `/api/chat/${enc(id)}`),
  undo: (id: string, turn: number, dashboard: string) => request<{ dashboard: string; version: number }>('POST', `/api/chat/${enc(id)}/undo`, { turn, dashboard }),
  /** Confirms (runs) or rejects an action the assistant proposed. */
  decideAction: (id: string, action: string, decision: 'confirm' | 'reject') =>
    request<{ action: AppAction }>('POST', `/api/chat/${enc(id)}/actions/${enc(action)}`, { decision }),
  /** Sends a message; the answer arrives as events until the turn is done. */
  async send(id: string, text: string, context: ChatContext, onEvent: (e: ChatEvent) => void, signal: AbortSignal, files: string[] = []) {
    const res = await call('POST', `/api/chat/${enc(id)}/messages`, { body: { text, context, ...(files.length ? { files } : {}) }, signal });
    await readEvents(res, onEvent);
  },
};

export const account = {
  /** sso: a button with the provider's name, 'discover' (an email first, to find the provider), or null. */
  options: () => request<{ mail: boolean; locale: string; sso?: { label: string } | 'discover' | null }>('GET', '/api/auth/options'),
  /** Starts a single sign-on: where to go to sign in with the provider. */
  ssoStart: (email?: string) => request<{ url: string }>('POST', '/api/auth/sso/start', email ? { email } : {}),
  forgot: (email: string) => request<{ ok: true; mail: boolean }>('POST', '/api/auth/forgot', { email }),
  reset: (token: string) => request<{ email: string }>('GET', `/api/auth/reset/${enc(token)}`),
  setPassword: (token: string, password: string) => request<{ ok: true; email: string }>('POST', '/api/auth/reset', { token, password }),
  invitation: (token: string) => request<InvitationView>('GET', `/api/invitations/${enc(token)}`),
  accept: (token: string, account?: { name: string; password: string }) =>
    request<{ ok: true } | SecondStep>('POST', `/api/invitations/${enc(token)}/accept`, account ?? {}),
  /** The second step of a sign-in: a code from the app, or a recovery code. */
  twoFactor: (ticket: string, code: string) => request<{ ok: true }>('POST', '/api/auth/two-factor', { ticket, code }),
  /** Setting it up to sign in, where the organization requires it: the secret to scan. */
  twoFactorSetup: (ticket: string) => request<TwoFactorSetup>('POST', '/api/auth/two-factor/setup', { ticket }),
  twoFactorConfirm: (ticket: string, code: string) => request<{ recovery_codes: string[] }>('POST', '/api/auth/two-factor/setup/confirm', { ticket, code }),
};

/** A right password with something still to come: a code, or setting up two-step sign-in first. */
export interface SecondStep {
  two_factor: 'code' | 'enroll';
  ticket: string;
}

/** What setting up two-step sign-in shows: the secret, as text and as a QR code (SVG) to scan. */
export interface TwoFactorSetup {
  secret: string;
  uri: string;
  qr_svg: string;
}

export interface TwoFactorStatus {
  enabled: boolean;
  enabled_at: string | null;
  /** An organization of the person's requires it: it cannot be turned off. */
  required: boolean;
  /** Recovery codes not used yet. */
  recovery_left: number;
}

/** The person's own two-step sign-in. */
export const security = {
  status: () => request<TwoFactorStatus>('GET', '/api/me/two-factor'),
  setup: () => request<TwoFactorSetup>('POST', '/api/me/two-factor/setup', {}),
  confirm: (code: string) => request<{ recovery_codes: string[] }>('POST', '/api/me/two-factor/confirm', { code }),
  recovery: (code: string) => request<{ recovery_codes: string[] }>('POST', '/api/me/two-factor/recovery', { code }),
  off: (code: string) => request<{ ok: true }>('POST', '/api/me/two-factor/off', { code }),
};

export const api = {
  /** The person's own accounts in the team's applications. */
  myApps: () => request<{ apps: MyAppAccount[] }>('GET', '/api/me/apps'),
  /** Starts signing in to an application as oneself: the browser goes to the address returned. */
  connectApp: (name: string) => request<{ url: string }>('POST', `/api/me/apps/${enc(name)}/sign-in`, {}),
  disconnectApp: (name: string) => request<{ ok: true }>('DELETE', `/api/me/apps/${enc(name)}`),
  me: () => request<Me>('GET', '/api/me'),
  login: (email: string, password: string) => request<{ ok: true } | SecondStep>('POST', '/api/auth/login', { email, password }),
  logout: () => request<{ ok: true }>('POST', '/api/auth/logout', {}),
  switchTeam: (team: string) => request<{ ok: true }>('POST', '/api/me/team', { team }),
  dashboards: (scope: string, query: string) =>
    request<{ dashboards: DashboardSummary[] }>('GET', `/api/dashboards?scope=${encodeURIComponent(scope)}&q=${encodeURIComponent(query)}`),
  dashboard: (name: string, version?: string) =>
    request<Dashboard>('GET', `/api/dashboards/${encodeURIComponent(name)}${version ? `?version=${version}` : ''}`),
  /** The threads of comments on a dashboard's blocks, and the people a comment may mention. */
  comments: (name: string) => request<{ threads: CommentThread[]; can_moderate: boolean; people: CommentPerson[] }>('GET', `/api/dashboards/${encodeURIComponent(name)}/comments`),
  startComment: (name: string, block: string, input: CommentInput) =>
    request<{ thread: CommentThread }>('POST', `/api/dashboards/${encodeURIComponent(name)}/comments`, { block, ...input }),
  replyComment: (name: string, thread: string, input: CommentInput) =>
    request<{ thread: CommentThread }>('POST', `/api/dashboards/${encodeURIComponent(name)}/comments/${encodeURIComponent(thread)}/replies`, input),
  editComment: (name: string, comment: string, input: CommentInput) =>
    request<{ thread: CommentThread }>('PATCH', `/api/dashboards/${encodeURIComponent(name)}/comments/${encodeURIComponent(comment)}`, input),
  deleteComment: (name: string, comment: string) => request<{ thread: CommentThread | null }>('DELETE', `/api/dashboards/${encodeURIComponent(name)}/comments/${encodeURIComponent(comment)}`),
  resolveComment: (name: string, thread: string, resolved: boolean) =>
    request<{ thread: CommentThread }>('PUT', `/api/dashboards/${encodeURIComponent(name)}/comments/${encodeURIComponent(thread)}/resolved`, { resolved }),
  data: (name: string, params: URLSearchParams, signal?: AbortSignal) =>
    request<DashboardData>('GET', `/api/dashboards/${encodeURIComponent(name)}/data?${params.toString()}`, undefined, { signal }),
  /** A change made by touching the draft; base is the draft version it was made on. */
  edit: (name: string, edit: TouchEdit, base: number, copyLabel: string) =>
    request<{ version: number }>('POST', `/api/dashboards/${encodeURIComponent(name)}/edit`, { edit, base_version: base, copy_label: copyLabel }),
  /** The design systems the team's dashboards can be drawn with, and the team's default. */
  designSystems: () => request<DesignChoices>('GET', '/api/design-systems'),
  /** The components the team's dashboards can use, with their attributes: the controls to set them by hand. */
  components: () => request<{ components: ComponentSpec[] }>('GET', '/api/components'),
  /** Saves an earlier version as the new draft (undo and redo). */
  revert: (name: string, version: number, base: number) =>
    request<{ version: number }>('POST', `/api/dashboards/${encodeURIComponent(name)}/revert`, { version, base_version: base }),
  versions: (name: string) => request<DashboardVersions>('GET', `/api/dashboards/${encodeURIComponent(name)}/versions`),
  source: (name: string, source: string, version: 'draft' | 'published' | number) =>
    request<SourceInfo>('GET', `/api/dashboards/${encodeURIComponent(name)}/sources/${encodeURIComponent(source)}?version=${version}`),
  areas: () => request<{ areas: { id: string; name: string }[] }>('GET', '/api/areas'),
  /**
   * A page made outside the platform: its files (base64) or a zip, as a new
   * draft dashboard, or a new draft of the page named.
   */
  uploadPage: (input: { name?: string; files?: { path: string; data: string }[]; zip?: string; base_version?: number }) =>
    request<PageSaved>('POST', '/api/pages', input),
  /** A team lead allows a page's files: it may reach the sites it names and open links. */
  allowPage: (name: string, bundle: string) => request<{ allowed: true; sites: string[] }>('POST', `/api/dashboards/${encodeURIComponent(name)}/page/allow`, { bundle }),
  /** A private copy for the caller; the name is chosen by the platform unless given. */
  duplicate: (name: string, copyLabel: string) =>
    request<{ name: string; title: string; version: number }>('POST', `/api/dashboards/${encodeURIComponent(name)}/duplicate`, { copy_label: copyLabel }),
  moveDashboard: (name: string, area: string | null) => request<{ name: string }>('PUT', `/api/dashboards/${encodeURIComponent(name)}/area`, { area }),
  archive: (name: string) => request<{ name: string }>('POST', `/api/dashboards/${encodeURIComponent(name)}/archive`, {}),
  restore: (name: string) => request<{ name: string }>('POST', `/api/dashboards/${encodeURIComponent(name)}/restore`, {}),
  /** The template gallery: the team's templates and those other teams share with it. */
  templates: () => request<{ team: TeamTemplate[]; shared: SharedTemplate[] }>('GET', '/api/templates'),
  /** Offers a published dashboard as a template of the team, with what it is good for; null stops offering it. */
  setTemplate: (name: string, note: string | null) =>
    note === null
      ? request<{ name: string; note: null }>('DELETE', `/api/dashboards/${encodeURIComponent(name)}/template`)
      : request<{ name: string; note: string }>('PUT', `/api/dashboards/${encodeURIComponent(name)}/template`, { note }),
  /** Deletes an archived dashboard and its versions for good. */
  deleteDashboard: (name: string) => request<{ name: string }>('DELETE', `/api/dashboards/${encodeURIComponent(name)}`),
  /** Publishes the draft the person reviewed: version is its number, so a draft that moved since is refused (dashboard.stale). */
  publish: (name: string, visibility: Visibility, version: number) =>
    request<{ ok: true }>('POST', `/api/dashboards/${encodeURIComponent(name)}/publish`, { visibility, version }),
  access: (name: string) => request<DashboardAccess>('GET', `/api/dashboards/${encodeURIComponent(name)}/access`),
  setAccess: (name: string, input: { edit_policy?: 'role' | 'listed'; grants?: { email: string; can_edit: boolean }[] }) =>
    request<DashboardAccess>('PUT', `/api/dashboards/${encodeURIComponent(name)}/access`, input),
  schedules: (name: string) => request<DashboardSchedules>('GET', `/api/dashboards/${encodeURIComponent(name)}/schedules`),
  createSchedule: (name: string, input: ScheduleInput) => request<Schedule>('POST', `/api/dashboards/${encodeURIComponent(name)}/schedules`, input),
  updateSchedule: (id: string, input: Partial<ScheduleInput> & { paused?: boolean }) => request<Schedule>('PUT', `/api/schedules/${encodeURIComponent(id)}`, input),
  deleteSchedule: (id: string) => request<{ ok: true }>('DELETE', `/api/schedules/${encodeURIComponent(id)}`),
  /** Sends a delivery now to the person asking only. */
  /** pdf_failed: the test went without the PDF, which could not be made. */
  testSchedule: (id: string) => request<{ sent: true; to: string; pdf_failed?: true; holds?: boolean | null }>('POST', `/api/schedules/${encodeURIComponent(id)}/test`),
  /** While an alert is set: the columns of the sources it may read (null: could not be read), and its condition checked now. */
  checkAlert: (name: string, input: { filters: Record<string, string | string[]>; sources: string[]; condition: AlertCondition | null }, signal?: AbortSignal) =>
    request<{ columns: Record<string, string[] | null>; check: AlertCheck | null }>('POST', `/api/dashboards/${encodeURIComponent(name)}/schedules/check`, input, { signal }),
  tokens: () =>
    request<{ tokens: { prefix: string; name: string; created_at: string; last_used_at: string | null }[] }>('GET', '/api/tokens'),
  createToken: (name: string) => request<{ token: string; prefix: string; mcp_url: string }>('POST', '/api/tokens', { name }),
  revokeToken: (prefix: string) => request<{ ok: true }>('DELETE', `/api/tokens/${encodeURIComponent(prefix)}`),
};
