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
  {
    version: 5,
    sql: `
CREATE TABLE organization_ai (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id),
  api_key_sealed text NOT NULL,
  key_hint text NOT NULL,
  model text NOT NULL,
  team_monthly_limit_usd double precision NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE teams ADD COLUMN ai_monthly_limit_usd double precision;

CREATE TABLE conversations (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id),
  user_id uuid NOT NULL REFERENCES users(id),
  dashboard_id uuid REFERENCES dashboards(id),
  title text NOT NULL DEFAULT '',
  model text NOT NULL,
  -- The last context message sent, so an unchanged one is not repeated.
  last_context text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_owner ON conversations (team_id, user_id, updated_at DESC);

-- The conversation exactly as sent to the model, in order. Never edited: the
-- model's reasoning stays valid only while earlier messages stay the same.
CREATE TABLE conversation_messages (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content text NOT NULL,
  turn integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, seq)
);

-- Dashboard drafts saved by the assistant, to mark what changed and undo it.
CREATE TABLE conversation_changes (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn integer NOT NULL,
  dashboard_id uuid NOT NULL REFERENCES dashboards(id),
  from_version integer NOT NULL,
  to_version integer NOT NULL,
  blocks text NOT NULL,
  undone boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_changes_turn ON conversation_changes (conversation_id, turn);

CREATE TABLE ai_usage (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  team_id uuid NOT NULL REFERENCES teams(id),
  user_id uuid REFERENCES users(id),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  model text NOT NULL,
  input_tokens integer NOT NULL,
  output_tokens integer NOT NULL,
  cache_read_tokens integer NOT NULL,
  cache_write_tokens integer NOT NULL,
  cost_usd double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_team_time ON ai_usage (team_id, created_at);
`,
  },
  {
    version: 6,
    sql: `
-- Notes for the assistant (such as "the person undid your changes") wait here
-- and go with the person's next message: the API only accepts a system
-- message right after a person's message.
ALTER TABLE conversations ADD COLUMN pending_note text;

-- Undo notes stored right after an answer made every later request fail.
-- They are dropped; the next context message gives the current draft anyway.
DELETE FROM conversation_messages m
 WHERE m.role = 'system'
   AND (SELECT p.role FROM conversation_messages p
         WHERE p.conversation_id = m.conversation_id AND p.seq < m.seq
         ORDER BY p.seq DESC LIMIT 1) = 'assistant';
`,
  },
  {
    version: 7,
    sql: `
-- Turns that got no answer (an error, a refusal) left the person's message
-- and its context behind, and the API refuses a context message that no answer
-- follows. Turns are now stored only with their first answer; these are dropped.
DELETE FROM conversation_messages m
 WHERE NOT EXISTS (SELECT 1 FROM conversation_messages a
                    WHERE a.conversation_id = m.conversation_id AND a.turn = m.turn AND a.role = 'assistant');
-- The context those turns carried never reached the model: send it again.
UPDATE conversations SET last_context = NULL;
`,
  },
  {
    version: 8,
    sql: `
-- build: the assistant that changes dashboards. analysis: the one that investigates the data, read-only.
ALTER TABLE conversations ADD COLUMN mode text NOT NULL DEFAULT 'build' CHECK (mode IN ('build', 'analysis'));

-- Query results an analysis cites (E1, E2…), kept to show them and draw the answer's charts.
CREATE TABLE conversation_evidence (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  id text NOT NULL,
  turn integer NOT NULL,
  tool text NOT NULL,
  input text NOT NULL,
  columns text NOT NULL,
  rows text NOT NULL,
  truncated boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, id)
);
`,
  },
  {
    version: 9,
    sql: `
-- Guides the team's leads write for the assistant (Agent Skills format).
CREATE TABLE team_guides (
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  body text NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, name)
);
`,
  },
  {
    version: 10,
    sql: `
-- A team lead checked the dataset's rules: the assistant prefers it. Changing its query removes it.
ALTER TABLE datasets ADD COLUMN certified_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE datasets ADD COLUMN certified_at timestamptz;
`,
  },
  {
    version: 11,
    sql: `
-- Who did what: sharing, people and permissions, connections, guides, certifications, questions to the AI.
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  team_id uuid REFERENCES teams(id) ON DELETE SET NULL,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_org ON audit_log (organization_id, id DESC);
CREATE INDEX audit_log_team ON audit_log (team_id, id DESC);
`,
  },
  {
    version: 12,
    sql: `
-- create: a conversation that started in the creation wizard and goes on next to its draft.
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_mode_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_mode_check CHECK (mode IN ('build', 'analysis', 'create'));

-- Files a person attached to a message (a report to rebuild): images and PDFs as base64, tables as text.
-- Messages keep only a reference, so the conversation stays small to read.
CREATE TABLE conversation_files (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  name text NOT NULL,
  media_type text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image', 'pdf', 'text')),
  size integer NOT NULL,
  data text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, id)
);
`,
  },
  {
    version: 13,
    sql: `
-- The currency of a team's money figures (ISO 4217); null: the installation's.
ALTER TABLE teams ADD COLUMN currency text;
`,
  },
  {
    version: 14,
    sql: `
-- Where a team works: its "today" (IANA time zone) and how its numbers and dates read (locale); null: the installation's.
ALTER TABLE teams ADD COLUMN time_zone text;
ALTER TABLE teams ADD COLUMN locale text;
`,
  },
  {
    version: 15,
    sql: `
-- An archived dashboard leaves the lists and cannot change until it is restored; only then can it be deleted.
ALTER TABLE dashboards ADD COLUMN archived_at timestamptz;
ALTER TABLE dashboards ADD COLUMN archived_by uuid REFERENCES users(id) ON DELETE SET NULL;
`,
  },
  {
    version: 16,
    sql: `
-- Links that open a published dashboard for someone outside the team. Only the token's hash is kept.
CREATE TABLE share_links (
  id uuid PRIMARY KEY,
  prefix text NOT NULL UNIQUE,
  token_hash text NOT NULL UNIQUE,
  dashboard_id uuid NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text NOT NULL DEFAULT '',
  password_hash text,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  uses integer NOT NULL DEFAULT 0
);
CREATE INDEX share_links_dashboard ON share_links (dashboard_id);
-- An organization can turn share links off; the links it has stop working while it does.
ALTER TABLE organizations ADD COLUMN share_links boolean NOT NULL DEFAULT true;
`,
  },
  {
    version: 17,
    sql: `
-- Files a team imported as tables (CSV, Excel, JSON). The rows live in the team's file store; this is who imported what.
CREATE TABLE file_tables (
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL,
  file_name text NOT NULL,
  rows integer NOT NULL,
  columns jsonb NOT NULL DEFAULT '[]',
  imported_by uuid REFERENCES users(id) ON DELETE SET NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, name)
);
`,
  },
  {
    version: 18,
    sql: `
-- Indexes for the reads the platform actually makes. Connection health and
-- dataset activity read the query log by connection and by dataset; the old
-- (team, time) index served no query.
CREATE INDEX query_log_connection_created ON query_log (connection_id, created_at DESC);
CREATE INDEX query_log_dataset ON query_log (dataset_id) WHERE dataset_id IS NOT NULL;
DROP INDEX IF EXISTS query_log_team_created;
CREATE INDEX query_log_created ON query_log (created_at);
-- Every request reads the person's teams; a new password closes their sessions.
CREATE INDEX team_members_user ON team_members (user_id);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);
CREATE INDEX api_tokens_user ON api_tokens (user_id);
`,
  },
  {
    version: 19,
    sql: `
-- Every query a dataset had. A save that changes the query, parameters or
-- connection adds a version; the datasets row keeps the latest (version).
ALTER TABLE datasets ADD COLUMN version integer NOT NULL DEFAULT 1;
CREATE TABLE dataset_versions (
  dataset_id uuid NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  version integer NOT NULL,
  sql text NOT NULL,
  parameters jsonb NOT NULL DEFAULT '[]',
  columns jsonb NOT NULL DEFAULT '[]',
  -- A connection a published dashboard still reads cannot be deleted; older versions lose theirs.
  connection_id uuid REFERENCES connections(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dataset_id, version)
);
INSERT INTO dataset_versions (dataset_id, version, sql, parameters, columns, connection_id, created_by, created_at)
SELECT id, 1, sql, parameters, columns, connection_id, updated_by, updated_at FROM datasets;

-- The dataset versions a published version of a dashboard reads, set when it is
-- published: {"<dataset name>": {"id": "<dataset id>", "version": <n>}}.
ALTER TABLE dashboard_versions ADD COLUMN dataset_pins jsonb;
UPDATE dashboard_versions v
   SET dataset_pins = COALESCE((
     SELECT jsonb_object_agg(ds.name, jsonb_build_object('id', ds.id, 'version', ds.version))
       FROM datasets ds
      WHERE ds.team_id = d.team_id
        AND (EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(v.doc->'data') = 'object' THEN v.doc->'data' ELSE '{}'::jsonb END) e
                      WHERE e.value->>'dataset' = ds.name)
          OR EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(v.doc->'drill') = 'object' THEN v.doc->'drill' ELSE '{}'::jsonb END) e
                      WHERE e.value->>'dataset' = ds.name))
   ), '{}'::jsonb)
  FROM dashboards d
 WHERE d.id = v.dashboard_id AND v.version = d.published_version;

-- What a version changed from the one before (blocks added, changed, removed;
-- settings), stored when it is saved so the history does not read every page.
-- Older versions get it the first time the history lists them.
ALTER TABLE dashboard_versions ADD COLUMN changes jsonb;
`,
  },
  {
    version: 20,
    sql: `
-- State that every server process shares and that outlives a restart.

-- Brakes on guessing (sign-in, password recovery, share-link passwords): attempts
-- per key in a window that starts with the key's first attempt. Keys can hold an
-- email or an address: only their SHA-256 is kept. subject_hash says what a key is
-- about (an email), so a new password lifts every brake on it at once.
CREATE TABLE rate_limits (
  key_hash text PRIMARY KEY,
  subject_hash text,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  count integer NOT NULL
);
CREATE INDEX rate_limits_subject ON rate_limits (subject_hash) WHERE subject_hash IS NOT NULL;

-- A share link opened with its password stays open in that browser for a while.
-- Only the hash of the key the browser holds is kept.
CREATE TABLE share_unlocks (
  key_hash text PRIMARY KEY,
  link_id uuid NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX share_unlocks_link ON share_unlocks (link_id);

-- Assistant turns running now, on any process. A turn refreshes heartbeat_at while
-- it runs and deletes its row when it ends; the row of a process that died stops
-- counting once its heartbeat is old.
CREATE TABLE running_turns (
  conversation_id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  team_id uuid NOT NULL,
  process_id text NOT NULL,
  turn_id uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX running_turns_user ON running_turns (user_id);
CREATE INDEX running_turns_team ON running_turns (team_id);
`,
  },
  {
    version: 21,
    sql: `
-- More state that every server process on one PostgreSQL server shares. The
-- embedded database belongs to one process, which keeps both in memory instead.

-- Dashboard data: the rows of a data source, per team, dataset version and
-- parameters (key_hash: the SHA-256 of that key), compressed. Served by every
-- process until expires_at, counted from when the rows were fetched; a refresh
-- replaces the row for all of them.
CREATE TABLE dataset_results (
  key_hash text PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  fetched_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  bytes integer NOT NULL,
  payload bytea NOT NULL
);
CREATE INDEX dataset_results_expires ON dataset_results (expires_at);

-- Queries running on a connection, on any process: one row per slot (as many
-- as the connection runs at once), taken by a query until it ends. A lease
-- lasts as long as its query can run, plus a margin, so the slot of a process
-- that stopped frees itself.
CREATE TABLE query_slots (
  connection_id uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  slot integer NOT NULL,
  lease_id uuid NOT NULL,
  holder text NOT NULL,
  taken_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, slot)
);
`,
  },
  {
    version: 22,
    sql: `
-- Files that come with a guide (an Agent Skills folder: references, examples,
-- SQL), kept as text. The assistant reads the guide first and opens only the
-- file, or the section of a file, a question needs. Renaming a guide (an
-- UPDATE of its name) renames its files with it; deleting it deletes them.
CREATE TABLE team_guide_files (
  team_id uuid NOT NULL,
  guide_name text NOT NULL,
  path text NOT NULL,
  -- The file's first heading, kept so a guide's index needs no file bodies.
  title text NOT NULL DEFAULT '',
  body text NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, guide_name, path),
  FOREIGN KEY (team_id, guide_name) REFERENCES team_guides(team_id, name) ON UPDATE CASCADE ON DELETE CASCADE
);
`,
  },
  {
    version: 23,
    sql: `
-- The assistant's provider: Claude through Anthropic's API (as before), or a
-- model behind an OpenAI-compatible API (OpenAI, Gemini, Mistral, a local
-- server…) at base_url. Its prices, in US dollars per million tokens, count
-- what each team spends; without them the highest known price is counted.
ALTER TABLE organization_ai ADD COLUMN provider text NOT NULL DEFAULT 'anthropic' CHECK (provider IN ('anthropic', 'openai'));
ALTER TABLE organization_ai ADD COLUMN base_url text;
ALTER TABLE organization_ai ADD COLUMN price_input double precision;
ALTER TABLE organization_ai ADD COLUMN price_output double precision;
`,
  },
  {
    version: 24,
    sql: `
-- Who sees and edits a dashboard. Besides private (its owner) and team (every
-- member), an area dashboard is for the members of its area (and the team's
-- leads). Per-dashboard access extends what a role allows: a person granted
-- view sees it, one granted edit edits it whatever their role. edit_policy
-- 'listed' restricts editing to its owner, the people granted edit and the
-- team's leads.
ALTER TABLE dashboards DROP CONSTRAINT IF EXISTS dashboards_visibility_check;
ALTER TABLE dashboards ADD CONSTRAINT dashboards_visibility_check CHECK (visibility IN ('private', 'area', 'team'));
ALTER TABLE dashboards ADD COLUMN edit_policy text NOT NULL DEFAULT 'role' CHECK (edit_policy IN ('role', 'listed'));
CREATE TABLE dashboard_access (
  dashboard_id uuid NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  can_edit boolean NOT NULL DEFAULT false,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dashboard_id, user_id)
);
CREATE INDEX dashboard_access_user ON dashboard_access (user_id);
`,
  },
  {
    version: 25,
    sql: `
-- Scheduled delivery: a dashboard's published version by email, on a schedule
-- in the team's time zone, with relative filters ("last 7 days"). It reads the
-- data as the person who scheduled it and goes to members of the team who can
-- see that version. next_run_at is claimed by one server process at a time.
CREATE TABLE dashboard_schedules (
  id uuid PRIMARY KEY,
  dashboard_id uuid NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  frequency text NOT NULL CHECK (frequency IN ('daily', 'weekdays', 'weekly', 'monthly')),
  weekday smallint CHECK (weekday BETWEEN 1 AND 7),
  month_day smallint CHECK (month_day BETWEEN 1 AND 28),
  hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  filters jsonb NOT NULL DEFAULT '{}',
  attach_csv boolean NOT NULL DEFAULT false,
  paused boolean NOT NULL DEFAULT false,
  next_run_at timestamptz NOT NULL,
  last_run_at timestamptz,
  last_status text CHECK (last_status IN ('sent', 'failed')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dashboard_schedules_due ON dashboard_schedules (next_run_at) WHERE NOT paused;
CREATE INDEX dashboard_schedules_dashboard ON dashboard_schedules (dashboard_id);
CREATE TABLE dashboard_schedule_recipients (
  schedule_id uuid NOT NULL REFERENCES dashboard_schedules(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (schedule_id, user_id)
);
`,
  },
  {
    version: 26,
    sql: `
-- Files a lead removed from a guide, by path: importing the folder again
-- (replacing the guide) leaves them out, so pruning a guide sticks. A lead can
-- let them come back.
ALTER TABLE team_guides ADD COLUMN removed_files text[] NOT NULL DEFAULT '{}';
`,
  },
  {
    version: 27,
    sql: `
-- A scheduled delivery may carry the dashboard itself, printed as a PDF on the server.
ALTER TABLE dashboard_schedules ADD COLUMN attach_pdf boolean NOT NULL DEFAULT false;
`,
  },
  {
    version: 28,
    sql: `
-- Email domains an organization lets scheduled deliveries go to outside the
-- team. None (the default): deliveries go to members only.
ALTER TABLE organizations ADD COLUMN delivery_domains text[] NOT NULL DEFAULT '{}';
-- People outside the team a delivery goes to, by address, each with the key
-- of their link to stop receiving it.
CREATE TABLE dashboard_schedule_guests (
  schedule_id uuid NOT NULL REFERENCES dashboard_schedules(id) ON DELETE CASCADE,
  email text NOT NULL,
  token text NOT NULL UNIQUE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (schedule_id, email)
);
-- Members get that link too.
ALTER TABLE dashboard_schedule_recipients ADD COLUMN token text;
UPDATE dashboard_schedule_recipients SET token = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
ALTER TABLE dashboard_schedule_recipients ALTER COLUMN token SET NOT NULL;
CREATE UNIQUE INDEX dashboard_schedule_recipients_token ON dashboard_schedule_recipients (token);
`,
  },
  {
    version: 29,
    sql: `
-- A dashboard shared with another team of its organization: with its data (that
-- team opens the published version, read as whoever shared it) or as a template
-- (that team starts a dashboard of its own from it, with its own data).
CREATE TABLE dashboard_team_shares (
  id uuid PRIMARY KEY,
  dashboard_id uuid NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('data', 'template')),
  shared_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dashboard_id, team_id)
);
CREATE INDEX dashboard_team_shares_team ON dashboard_team_shares (team_id);
`,
  },
  {
    version: 30,
    sql: `
-- Design systems of an organization: colors, type and component styles its
-- dashboards are drawn with. slug is the id dashboards name in their look.
CREATE TABLE design_systems (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  tokens jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);
-- The one a team's dashboards use unless they pick another.
ALTER TABLE teams ADD COLUMN design_system_id uuid REFERENCES design_systems(id) ON DELETE SET NULL;
`,
  },
  {
    version: 31,
    sql: `
-- Single sign-on: an organization's identity provider (OpenID Connect), for
-- the people of its email domains. rules give teams by the provider's groups.
CREATE TABLE organization_sso (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  issuer text NOT NULL,
  client_id text NOT NULL,
  client_secret text NOT NULL,
  label text NOT NULL,
  domains text[] NOT NULL,
  groups_claim text NOT NULL DEFAULT 'groups',
  rules jsonb NOT NULL DEFAULT '[]',
  required boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Sign-ins on their way to the provider and back, for ten minutes: kept by the
-- hash of their state, tied to the browser that started them.
CREATE TABLE sso_states (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  verifier text NOT NULL,
  nonce text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Who a person is at an organization's provider (its "sub"), once they signed in through it.
CREATE TABLE user_identities (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subject text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, subject),
  UNIQUE (organization_id, user_id)
);
-- A membership the provider's groups gave ('sso'): it follows them at each sign-in. Others are left as admins set them.
ALTER TABLE team_members ADD COLUMN managed_by text;
`,
  },
  {
    version: 32,
    sql: `
-- A team's own components (pt-x-…), written when no plugin's fits: each version
-- with its manifest (spec: what it is, its attributes, an example and sample
-- data to preview it) and its code. Drafts may use a version still pending; a
-- published dashboard draws the approved one, once a team lead approved it.
CREATE TABLE team_components (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tag text NOT NULL,
  version integer NOT NULL,
  spec jsonb NOT NULL,
  code text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'replaced')),
  proposed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_note text,
  UNIQUE (team_id, tag, version)
);
CREATE INDEX team_components_team ON team_components (team_id, tag);
`,
  },
  {
    version: 33,
    sql: `
-- Alerts: a delivery with a condition on the dashboard's figures (a threshold,
-- or two figures that should match) is sent only when the condition starts to
-- hold, and as chosen while it holds and when it stops. alert_state is what the
-- last check found (null: not checked yet), alert_since when that began, and
-- alert_check the figures it read. An alert may be checked every hour.
ALTER TABLE dashboard_schedules ADD COLUMN condition jsonb;
ALTER TABLE dashboard_schedules ADD COLUMN alert_state text CHECK (alert_state IN ('ok', 'firing'));
ALTER TABLE dashboard_schedules ADD COLUMN alert_since timestamptz;
ALTER TABLE dashboard_schedules ADD COLUMN alert_check jsonb;
ALTER TABLE dashboard_schedules ADD COLUMN alert_sent_at timestamptz;
ALTER TABLE dashboard_schedules DROP CONSTRAINT dashboard_schedules_frequency_check;
ALTER TABLE dashboard_schedules ADD CONSTRAINT dashboard_schedules_frequency_check
  CHECK (frequency IN ('hourly', 'daily', 'weekdays', 'weekly', 'monthly'));
-- A check that sent nothing.
ALTER TABLE dashboard_schedules DROP CONSTRAINT dashboard_schedules_last_status_check;
ALTER TABLE dashboard_schedules ADD CONSTRAINT dashboard_schedules_last_status_check CHECK (last_status IN ('sent', 'failed', 'checked'));
`,
  },
  {
    version: 34,
    sql: `
-- A share link may be embedded in other sites: the sites (origins) whose pages
-- may show it in a frame; none: it opens only on its own. With a signing secret
-- (sealed with the server's key), each view must carry a token the site's server
-- signs with it, which may fix filters to values the viewer cannot change.
ALTER TABLE share_links ADD COLUMN embed_sites text[] NOT NULL DEFAULT '{}';
ALTER TABLE share_links ADD COLUMN embed_secret text;
`,
  },
  {
    version: 35,
    sql: `
-- Scheduled investigations: a question for the analysis assistant, asked again
-- on a schedule as the person who set it, whose answer goes by email to members
-- of the team; with alert_when, only when the assistant finds that it holds.
-- Each run is a conversation of that person's (last_conversation_id: the latest).
CREATE TABLE analysis_schedules (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question text NOT NULL,
  alert_when text,
  language text NOT NULL DEFAULT 'en',
  frequency text NOT NULL CHECK (frequency IN ('daily', 'weekdays', 'weekly', 'monthly')),
  weekday smallint CHECK (weekday BETWEEN 1 AND 7),
  month_day smallint CHECK (month_day BETWEEN 1 AND 28),
  hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  paused boolean NOT NULL DEFAULT false,
  next_run_at timestamptz NOT NULL,
  last_run_at timestamptz,
  last_status text CHECK (last_status IN ('sent', 'quiet', 'failed')),
  last_error text,
  last_conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX analysis_schedules_due ON analysis_schedules (next_run_at) WHERE NOT paused;
CREATE INDEX analysis_schedules_team ON analysis_schedules (team_id, created_by);
-- Who gets the answers, each with the key of their link to stop receiving them.
CREATE TABLE analysis_schedule_recipients (
  schedule_id uuid NOT NULL REFERENCES analysis_schedules(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  PRIMARY KEY (schedule_id, user_id)
);
`,
  },
  {
    version: 36,
    sql: `
-- Two-step sign-in: a person's authenticator secret (sealed with the server's
-- key; set while setting it up, on once totp_enabled_at is set), the last time
-- step a code was used for (a code works once), and one-time recovery codes.
ALTER TABLE users ADD COLUMN totp_secret text;
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN totp_last_step bigint;
CREATE TABLE user_recovery_codes (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (user_id, code_hash)
);
-- An organization may require it of its members who sign in with a password.
ALTER TABLE organizations ADD COLUMN require_two_factor boolean NOT NULL DEFAULT false;
-- A sign-in halfway: the password was right, and the code (or setting it up)
-- is still to come. Kept by the hash of its ticket, for a few minutes.
CREATE TABLE sign_in_tickets (
  ticket_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('code', 'enroll')),
  pending_secret text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    version: 37,
    sql: `
-- An investigation (an analysis conversation) its owner shares with the team:
-- the members read it, with its evidence, and cannot write in it. A team lead
-- may mark a shared one as a reference question, offered to start from.
ALTER TABLE conversations ADD COLUMN shared_at timestamptz;
ALTER TABLE conversations ADD COLUMN reference_at timestamptz;
ALTER TABLE conversations ADD COLUMN reference_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX conversations_shared ON conversations (team_id, shared_at DESC) WHERE shared_at IS NOT NULL;
-- What people who read an answer thought of it: useful or not, and why.
CREATE TABLE answer_ratings (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn integer NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating smallint NOT NULL CHECK (rating IN (-1, 1)),
  note text,
  rated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, turn, user_id)
);
-- A scheduled question may share each answer with the team, so everyone it goes to can open it.
ALTER TABLE analysis_schedules ADD COLUMN share boolean NOT NULL DEFAULT false;
`,
  },
  {
    version: 38,
    sql: `
-- How long a dataset's results are served to dashboards before its query runs
-- again, as a team lead chose it: 0 never keeps them; null is the platform's
-- default (five minutes).
ALTER TABLE datasets ADD COLUMN cache_seconds integer CHECK (cache_seconds BETWEEN 0 AND 86400);
`,
  },
  {
    version: 39,
    sql: `
-- The datasets a dataset is built on ({{dataset:name}} in its SQL), by name:
-- those of its latest version on the dataset, and each version's own.
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS bases text[] NOT NULL DEFAULT '{}';
ALTER TABLE dataset_versions ADD COLUMN IF NOT EXISTS bases text[] NOT NULL DEFAULT '{}';
`,
  },
  {
    version: 40,
    sql: `
-- A published dashboard its owner or a team lead offers as a starting point
-- for new ones, with what it is good for: the team's template gallery.
ALTER TABLE dashboards ADD COLUMN template_note text;
ALTER TABLE dashboards ADD COLUMN template_at timestamptz;
ALTER TABLE dashboards ADD COLUMN template_by uuid REFERENCES users(id) ON DELETE SET NULL;
`,
  },
  {
    version: 41,
    sql: `
-- How long an organization keeps what its people asked and did, in days:
-- assistant conversations and the activity log for as long as it exists
-- (null) unless an admin chooses; the query log ninety days, as before.
ALTER TABLE organizations ADD COLUMN keep_conversations_days integer CHECK (keep_conversations_days > 0);
ALTER TABLE organizations ADD COLUMN keep_query_log_days integer NOT NULL DEFAULT 90 CHECK (keep_query_log_days > 0);
ALTER TABLE organizations ADD COLUMN keep_activity_days integer CHECK (keep_activity_days > 0);
`,
  },
  {
    version: 42,
    sql: `
-- How the members of an area query a connection: as a database user of their
-- own ('own', its password encrypted with the server's key), whose privileges
-- and row policies the database enforces, or not at all ('none'). Areas without
-- a row use the team's credential.
CREATE TABLE connection_access (
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  area_id uuid NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
  access text NOT NULL CHECK (access IN ('own', 'none')),
  username text,
  secret text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, area_id),
  CHECK ((access = 'own') = (username IS NOT NULL AND secret IS NOT NULL))
);
`,
  },
  {
    version: 43,
    sql: `
-- The earlier investigations an analysis builds on ([{id, title, owner}]), and
-- where evidence carried from one came from: the investigation, its owner, the
-- evidence's id there and when it was read.
ALTER TABLE conversations ADD COLUMN crossed jsonb NOT NULL DEFAULT '[]';
ALTER TABLE conversation_evidence ADD COLUMN origin jsonb;
`,
  },
  {
    version: 44,
    sql: `
-- The team's other applications (a CRM, a ticketing tool) the assistant may
-- read, through their MCP servers: the address, and a header to send with its
-- value encrypted with the server's key.
CREATE TABLE apps (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  url text NOT NULL,
  header_name text,
  secret text,
  timeout_ms integer NOT NULL DEFAULT 30000,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz,
  UNIQUE (team_id, name),
  CHECK ((header_name IS NULL) = (secret IS NULL))
);

-- Each tool an application's server offers, as it was last read, and what a
-- lead decided about it: read, sensitive, action (not run yet) or blocked. A
-- decision holds for the version it was made on (approved_hash): a tool that
-- changes stays off until a lead looks at it again.
CREATE TABLE app_tools (
  id uuid PRIMARY KEY,
  app_id uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  name text NOT NULL,
  title text,
  description text NOT NULL DEFAULT '',
  input_schema jsonb NOT NULL,
  annotations jsonb,
  hash text NOT NULL,
  class text CHECK (class IN ('read', 'sensitive', 'action', 'blocked')),
  approved_hash text,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  max_per_turn integer NOT NULL DEFAULT 5,
  max_per_day integer NOT NULL DEFAULT 200,
  UNIQUE (app_id, name)
);

-- Every call the assistant made to an application's tool: who, from which
-- conversation, how it went and how much came back. The arguments of a
-- sensitive tool are not kept.
CREATE TABLE app_calls (
  id bigserial PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  app_id uuid REFERENCES apps(id) ON DELETE SET NULL,
  app text NOT NULL,
  tool text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer NOT NULL DEFAULT 0,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'error', 'timeout', 'unreachable', 'refused')),
  error text,
  bytes integer NOT NULL DEFAULT 0,
  args jsonb
);
CREATE INDEX app_calls_team ON app_calls (team_id, created_at DESC);
CREATE INDEX app_calls_tool ON app_calls (app_id, tool, created_at);

-- A conversation that read a sensitive tool is not shared with the team.
ALTER TABLE conversations ADD COLUMN sensitive_at timestamptz;
`,
  },
  {
    version: 45,
    sql: `
-- Calls of an application's action tools the assistant proposed: they run
-- only when the person confirms them, with the arguments shown, within an
-- hour, and for the version of the tool proposed.
CREATE TABLE app_actions (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn integer NOT NULL,
  tool_use_id text NOT NULL,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  app_id uuid REFERENCES apps(id) ON DELETE SET NULL,
  app text NOT NULL,
  tool text NOT NULL,
  title text,
  tool_hash text NOT NULL,
  args jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'rejected')),
  result text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz
);
CREATE INDEX app_actions_conversation ON app_actions (conversation_id);

-- Action tools were never run; now the assistant proposes them. A lead
-- decides again about each one, knowing that.
UPDATE app_tools SET approved_hash = NULL WHERE class = 'action';
`,
  },
  {
    version: 46,
    sql: `
-- What made a call to an application's tool: the assistant reading, an action
-- a person confirmed, or a dataset that reads the tool as a table (a dashboard).
ALTER TABLE app_calls ADD COLUMN source text NOT NULL DEFAULT 'assistant' CHECK (source IN ('assistant', 'action', 'dataset'));
UPDATE app_calls c SET source = 'action' FROM app_actions a
 WHERE a.app_id = c.app_id AND a.tool = c.tool AND a.conversation_id = c.conversation_id AND a.decided_at IS NOT NULL
   AND c.created_at BETWEEN a.decided_at AND a.decided_at + interval '3 minutes';
`,
  },
  {
    version: 47,
    sql: `
-- Comments on a block of a dashboard: a thread (thread_id null) and its
-- replies, who wrote each, the people it mentions, and whether the thread is
-- resolved. A deleted comment keeps its place in the thread, without its text.
CREATE TABLE dashboard_comments (
  id uuid PRIMARY KEY,
  dashboard_id uuid NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  block text NOT NULL,
  thread_id uuid REFERENCES dashboard_comments(id) ON DELETE CASCADE,
  author_id uuid REFERENCES users(id) ON DELETE SET NULL,
  body text,
  mentions uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((deleted_at IS NULL) = (body IS NOT NULL))
);
CREATE INDEX dashboard_comments_dashboard ON dashboard_comments (dashboard_id, created_at);
`,
  },
  {
    version: 48,
    sql: `
-- A dataset whose rows are saved on a schedule into a table of imported
-- files, as the lead who set it may read them: appended with the time of each
-- run (history), or replacing the table (a copy). Kept a number of days when
-- appended.
CREATE TABLE dataset_extracts (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  dataset_id uuid NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  table_name text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('append', 'replace')),
  every_minutes integer NOT NULL,
  keep_days integer,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz,
  last_status text CHECK (last_status IN ('ok', 'failed')),
  last_error text,
  last_rows integer,
  paused boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, table_name)
);
CREATE INDEX dataset_extracts_due ON dataset_extracts (next_run_at) WHERE NOT paused;
`,
  },
  {
    version: 49,
    sql: `
-- Pages made outside the platform: the files of a page (an HTML file, a folder
-- or a zip), kept as uploaded, the same files once per team. A dashboard draws
-- one by naming it in its document. Until a team lead allows it, a page runs
-- closed: only its own files, no other sites, no links out.
CREATE TABLE page_bundles (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  sha256 text NOT NULL,
  entry text NOT NULL,
  sites text[] NOT NULL DEFAULT '{}',
  size integer NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  UNIQUE (team_id, sha256)
);
CREATE TABLE page_bundle_files (
  bundle_id uuid NOT NULL REFERENCES page_bundles(id) ON DELETE CASCADE,
  path text NOT NULL,
  content bytea NOT NULL,
  PRIMARY KEY (bundle_id, path)
);
`,
  },
  {
    version: 50,
    sql: `
-- A delivery's data can go in a format a plugin adds (xlsx) instead of CSV.
-- NULL is CSV; a format whose plugin is gone is sent as CSV.
ALTER TABLE dashboard_schedules ADD COLUMN data_format text;
`,
  },
  {
    version: 51,
    sql: `
-- Who an application sees asking: the team's key (team), each person's own
-- account in it (person), or theirs and the team's key for whoever has not
-- connected one (person_or_team). Accounts are signed in with the
-- application's OAuth: the platform registers itself once per application
-- (oauth_client), and keeps each person's tokens, encrypted.
ALTER TABLE apps ADD COLUMN sign_in text NOT NULL DEFAULT 'team' CHECK (sign_in IN ('team', 'person', 'person_or_team'));
ALTER TABLE apps ADD COLUMN oauth_client text;
CREATE TABLE app_accounts (
  app_id uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tokens text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, user_id)
);
-- A sign-in on its way: the person went to the application and comes back with a code.
CREATE TABLE app_sign_ins (
  state text PRIMARY KEY,
  app_id uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verifier text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    version: 52,
    sql: `
-- SCIM 2.0: the organization's directory (Entra ID, Okta, Google…) creates,
-- changes and deactivates its people, and says which groups they are in. The
-- groups give teams with the single sign-on's rules. The directory calls with
-- a token of the organization's, kept as its hash.
CREATE TABLE scim_tokens (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
-- The people the directory manages, and whether it has them active. One it
-- deleted stays, inactive, so they do not sign in until it creates them again.
CREATE TABLE scim_users (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name text NOT NULL,
  external_id text,
  active boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE scim_groups (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  display_name text NOT NULL,
  external_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, display_name)
);
CREATE TABLE scim_group_members (
  group_id uuid NOT NULL REFERENCES scim_groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
`,
  },
  {
    version: 53,
    sql: `
-- Database agents: programs a team runs in a network the platform cannot
-- reach, which call out to the platform for the queries of the connections
-- that go through them. Each is known by its token, kept as its hash.
CREATE TABLE db_agents (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  info jsonb NOT NULL DEFAULT '{}',
  UNIQUE (team_id, name)
);
ALTER TABLE connections ADD COLUMN agent_id uuid REFERENCES db_agents(id) ON DELETE RESTRICT;
-- Jobs on their way to an agent and back, when several processes share the
-- database: the job (it carries the credential) encrypted, until answered.
CREATE TABLE agent_jobs (
  id uuid PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES db_agents(id) ON DELETE CASCADE,
  job text NOT NULL,
  state text NOT NULL,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at timestamptz
);
CREATE INDEX agent_jobs_agent ON agent_jobs (agent_id, state, created_at);
`,
  },
];

/**
 * The newest schema this code knows. Versions may have gaps and need not be
 * listed in order (branches add theirs in parallel); they are applied in order.
 */
export const SCHEMA_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));

export async function migrate(db: Db): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set(
    (await db.query<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version),
  );
  // A database a newer version of the platform already changed: running older code on it would break it.
  const newest = Math.max(0, ...done);
  if (newest > SCHEMA_VERSION) {
    throw new Error(
      `The database was upgraded by a newer version of the platform (schema ${newest}; this version knows up to ${SCHEMA_VERSION}). Run the newer version, or restore a backup made before the upgrade.`,
    );
  }
  for (const m of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (done.has(m.version)) continue;
    await db.transaction(async (tx) => {
      // Two processes starting together (a server and the command line, two replicas)
      // take turns here, and the second sees the migration already applied.
      await tx.query('SELECT pg_advisory_xact_lock(727274)');
      if ((await tx.query('SELECT 1 FROM schema_migrations WHERE version = $1', [m.version])).length) return;
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
    });
  }
}
