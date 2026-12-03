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
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

export type Role = 'lead' | 'editor' | 'viewer';

export interface Me {
  user: { name: string; email: string };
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
  | { name: string; type: 'date_range'; label?: string; default?: string }
  | { name: string; type: 'list'; label?: string; options: { data: string; column: string; count?: string } };

export type FilterValues = Record<string, string | string[]>;

export type SourceData = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean } | { error: string };

export interface Dashboard extends DashboardSummary {
  version: { kind: 'draft' | 'published'; number: number; author: string | null; saved_at: string };
  can_publish_team: boolean;
  can_publish_private: boolean;
  doc: { title: string; description?: string; filters?: DashboardFilter[]; html: string };
  frame_plugins: string[];
  locale: string;
}

export interface DashboardData {
  filters: Record<string, { from: string; to: string; preset: string } | string[]>;
  data: Record<string, SourceData>;
  loaded_at: string;
}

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
  publish: (name: string, visibility: 'private' | 'team') =>
    request<{ ok: true }>('POST', `/api/dashboards/${encodeURIComponent(name)}/publish`, { visibility }),
  tokens: () =>
    request<{ tokens: { prefix: string; name: string; created_at: string; last_used_at: string | null }[] }>('GET', '/api/tokens'),
  createToken: (name: string) => request<{ token: string; prefix: string; mcp_url: string }>('POST', '/api/tokens', { name }),
  revokeToken: (prefix: string) => request<{ ok: true }>('DELETE', `/api/tokens/${encodeURIComponent(prefix)}`),
};
