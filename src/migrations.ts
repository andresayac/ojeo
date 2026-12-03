import type { Db } from './db.js';

/**
 * Schema changes, applied in order and never edited once released.
 * Every row that belongs to a team carries team_id, and every team belongs
 * to an organization: isolation is part of the model from the first version.
 */
const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE teams (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  slug text NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE team_members (
  team_id uuid NOT NULL REFERENCES teams(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('lead', 'editor', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE api_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  team_id uuid NOT NULL REFERENCES teams(id),
  name text NOT NULL,
  prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

CREATE TABLE connections (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  name text NOT NULL,
  kind text NOT NULL,
  settings jsonb NOT NULL,
  secret text NOT NULL,
  databases text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, name)
);

CREATE TABLE datasets (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  connection_id uuid NOT NULL REFERENCES connections(id),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  sql text NOT NULL,
  parameters jsonb NOT NULL DEFAULT '[]',
  columns jsonb NOT NULL DEFAULT '[]',
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, name)
);

CREATE TABLE query_log (
  id bigserial PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  user_id uuid REFERENCES users(id),
  connection_id uuid REFERENCES connections(id),
  dataset_id uuid REFERENCES datasets(id),
  source text NOT NULL,
  sql text NOT NULL,
  params jsonb,
  row_count integer,
  duration_ms integer,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX query_log_team_created ON query_log (team_id, created_at DESC);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE users ADD COLUMN password_hash text;

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  active_team_id uuid REFERENCES teams(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE areas (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  slug text NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, slug)
);

CREATE TABLE area_members (
  area_id uuid NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (area_id, user_id)
);

CREATE TABLE dashboards (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  area_id uuid REFERENCES areas(id),
  slug text NOT NULL,
  title text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(id),
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'team')),
  draft_version integer NOT NULL,
  published_version integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, slug)
);

CREATE TABLE dashboard_versions (
  dashboard_id uuid NOT NULL REFERENCES dashboards(id),
  version integer NOT NULL,
  doc jsonb NOT NULL,
  author_id uuid REFERENCES users(id),
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dashboard_id, version)
);

CREATE TABLE team_plugins (
  team_id uuid NOT NULL REFERENCES teams(id),
  plugin text NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, plugin)
);
`,
  },
  {
    version: 3,
    sql: `ALTER TABLE users ADD COLUMN last_team_id uuid REFERENCES teams(id);`,
  },
  {
    version: 4,
    sql: `
ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;

CREATE TABLE organization_admins (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE invitations (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  email text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('team', 'organization')),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  team_id uuid REFERENCES teams(id),
  role text CHECK (role IN ('lead', 'editor', 'viewer')),
  invited_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  CHECK ((kind = 'team') = (team_id IS NOT NULL AND role IS NOT NULL))
);
CREATE INDEX invitations_team ON invitations (team_id) WHERE team_id IS NOT NULL;
CREATE INDEX invitations_org ON invitations (organization_id);

CREATE TABLE password_resets (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
`,
  },
];

export async function migrate(db: Db): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set(
    (await db.query<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version),
  );
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    await db.transaction(async (tx) => {
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
    });
  }
}
