-- Stelic Milestone Center: database schema for Databricks Lakebase (Postgres).
-- Run once in the Lakebase SQL editor, as a role that can create schemas.
-- The app also runs these statements at startup (all are IF NOT EXISTS), so this file is safe to re-run.

CREATE SCHEMA IF NOT EXISTS milestone_center;
SET search_path TO milestone_center;

-- People who can sign in. New registrations wait in 'pending' until an admin approves them.
CREATE TABLE IF NOT EXISTS users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username       text NOT NULL,
  username_key   text NOT NULL UNIQUE,          -- lower-cased username, the unique login ID
  email          text NOT NULL,
  email_key      text NOT NULL UNIQUE,
  name           text NOT NULL,
  pass_salt      text NOT NULL,
  pass_hash      text NOT NULL,                  -- scrypt; plain passwords are never stored
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','rejected','disabled')),
  is_admin       boolean NOT NULL DEFAULT false,
  must_change_pw boolean NOT NULL DEFAULT false,
  failed_logins  int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  approved_by    uuid,
  approved_at    timestamptz,
  last_login     timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  text PRIMARY KEY,                  -- sha256 of the cookie token
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS projects (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  code        text,                              -- P6 project ID
  data        jsonb NOT NULL DEFAULT '{}'::jsonb, -- tracked selections, baseline choice, summary counts
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- Zoho project key (for example ST-436), stored upper-case. Behind the Stelic Hub (HUB_GATE=1),
-- the project's Zoho team can read the project. Also in sql/2026-12-hub.sql for existing databases.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS zoho_key text;
CREATE INDEX IF NOT EXISTS projects_zoho_key_idx ON projects(zoho_key);

-- Group access: who can see and change each project.
CREATE TABLE IF NOT EXISTS project_members (
  project_id  text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner','editor','viewer')),
  added_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user_idx ON project_members(user_id);

-- One row per schedule update (extracted milestones kept as JSON).
CREATE TABLE IF NOT EXISTS uploads (
  id           text PRIMARY KEY,
  project_id   text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  data_date    date,
  data         jsonb NOT NULL,
  uploaded_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS uploads_project_idx ON uploads(project_id, data_date);

-- Non-milestone activities for each upload (used by "Include all activities" and the WBS tree).
CREATE TABLE IF NOT EXISTS upload_activities (
  upload_id   text PRIMARY KEY,
  project_id  text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  items       jsonb NOT NULL
);

-- Everything people do: uploads, configuration saves, baseline changes, membership and approvals.
CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     uuid,
  username    text,
  project_id  text,
  action      text NOT NULL,
  detail      jsonb
);
CREATE INDEX IF NOT EXISTS audit_project_idx ON audit_log(project_id, at DESC);
