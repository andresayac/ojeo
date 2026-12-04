import { translateError } from './i18n';

/** Calls to the platform API. Session cookies travel automatically. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; params?: Record<string, unknown> };
  // Errors come in English with a code; people read them in their language.
  if (!res.ok) throw new ApiError(res.status, translateError(data.error ?? res.statusText, data.code, data.params));
  return data as T;
}

export type Role = 'lead' | 'editor' | 'viewer';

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
}

export interface DashboardSummary {
  name: string;
  title: string;
  owner: string;
  mine: boolean;
  visibility: 'private' | 'team';
  area: { id: string; name: string } | null;
  published: boolean;
  unpublished_changes: boolean;
  can_edit: boolean;
  updated_at: string;
}

export type DashboardFilter =
  | { name: string; type: 'date_range'; label?: string; default?: string; tabs?: string[] }
  | { name: string; type: 'list'; label?: string; tabs?: string[]; options: { data: string; column: string; count?: string } };

export type FilterValues = Record<string, string | string[]>;

export type SourceData = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string };

export interface Dashboard extends DashboardSummary {
  version: { kind: 'draft' | 'published'; number: number; author: string | null; saved_at: string };
  can_publish_team: boolean;
  can_publish_private: boolean;
  doc: {
    title: string;
    description?: string;
    filters?: DashboardFilter[];
    tabs?: { id: string; label: string }[];
    data?: Record<string, { dataset: string; label?: string }>;
    drill?: Record<string, { dataset: string; label?: string; inputs: string[] }>;
    html: string;
  };
  frame_plugins: string[];
  locale: string;
}

export interface DrillRows {
  label: string;
  columns: { name: string; type: string; title: string }[];
  rows: unknown[][];
  truncated: boolean;
}

export interface DashboardData {
  filters: Record<string, { from: string; to: string; preset: string; previous_from: string; previous_to: string } | string[]>;
  data: Record<string, SourceData>;
  loaded_at: string;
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

export interface TeamAdmin {
  id: string;
  name: string;
  organization: { id: string; name: string };
  can_manage_organization: boolean;
  mail: boolean;
  members: { email: string; name: string; role: Role; active: boolean; areas: string[] }[];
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
  }[];
  plugins: { name: string; title: string; description: string; version: string; builtin: boolean; enabled: boolean; components: string[] }[];
}

export interface OrganizationAdmin {
  id: string;
  name: string;
  mail: boolean;
  admins: { email: string; name: string }[];
  invitations: Invitation[];
  teams: { id: string; name: string; members: number; leads: string[] }[];
}

export interface InstallationAdmin {
  mail: boolean;
  organizations: { id: string; name: string; teams: number; admins: string[] }[];
  people: { email: string; name: string; installation_admin: boolean; active: boolean; teams: string[]; admin_of: string[] }[];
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

export interface ConnectionInput {
  name?: string;
  url?: string;
  username?: string;
  password?: string;
  databases?: string[];
  timeout_s?: number;
  max_rows?: number;
}

const enc = encodeURIComponent;
const teamPath = (team: string) => `/api/admin/teams/${team.split('/').map(enc).join('/')}`;

export const admin = {
  installation: () => request<InstallationAdmin>('GET', '/api/admin/installation'),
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
  setPlugin: (team: string, plugin: string, enabled: boolean) =>
    request<{ ok: true }>(enabled ? 'PUT' : 'DELETE', `${teamPath(team)}/plugins/${enc(plugin)}`),
};

export const account = {
  options: () => request<{ mail: boolean; locale: string }>('GET', '/api/auth/options'),
  forgot: (email: string) => request<{ ok: true; mail: boolean }>('POST', '/api/auth/forgot', { email }),
  reset: (token: string) => request<{ email: string }>('GET', `/api/auth/reset/${enc(token)}`),
  setPassword: (token: string, password: string) => request<{ ok: true; email: string }>('POST', '/api/auth/reset', { token, password }),
  invitation: (token: string) => request<InvitationView>('GET', `/api/invitations/${enc(token)}`),
  accept: (token: string, account?: { name: string; password: string }) =>
    request<{ ok: true }>('POST', `/api/invitations/${enc(token)}/accept`, account ?? {}),
};

export const api = {
  me: () => request<Me>('GET', '/api/me'),
  login: (email: string, password: string) => request<{ ok: true }>('POST', '/api/auth/login', { email, password }),
  logout: () => request<{ ok: true }>('POST', '/api/auth/logout', {}),
  switchTeam: (team: string) => request<{ ok: true }>('POST', '/api/me/team', { team }),
  dashboards: (scope: string, query: string) =>
    request<{ dashboards: DashboardSummary[] }>('GET', `/api/dashboards?scope=${encodeURIComponent(scope)}&q=${encodeURIComponent(query)}`),
  dashboard: (name: string, version?: string) =>
    request<Dashboard>('GET', `/api/dashboards/${encodeURIComponent(name)}${version ? `?version=${version}` : ''}`),
  data: (name: string, params: URLSearchParams) =>
    request<DashboardData>('GET', `/api/dashboards/${encodeURIComponent(name)}/data?${params.toString()}`),
  drill: (name: string, drill: string, params: URLSearchParams) =>
    request<DrillRows>('GET', `/api/dashboards/${encodeURIComponent(name)}/drill/${encodeURIComponent(drill)}?${params.toString()}`),
  publish: (name: string, visibility: 'private' | 'team') =>
    request<{ ok: true }>('POST', `/api/dashboards/${encodeURIComponent(name)}/publish`, { visibility }),
  tokens: () =>
    request<{ tokens: { prefix: string; name: string; created_at: string; last_used_at: string | null }[] }>('GET', '/api/tokens'),
  createToken: (name: string) => request<{ token: string; prefix: string; mcp_url: string }>('POST', '/api/tokens', { name }),
  revokeToken: (prefix: string) => request<{ ok: true }>('DELETE', `/api/tokens/${encodeURIComponent(prefix)}`),
};
