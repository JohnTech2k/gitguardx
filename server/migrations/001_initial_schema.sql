-- GuitGuardX Phase 4 Initial PostgreSQL Schema

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  filename   TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1. Verified developer accounts
CREATE TABLE IF NOT EXISTS developers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_user_id  BIGINT UNIQUE,
  username        TEXT NOT NULL,
  display_name    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Short-lived revokable team sessions (supports multiple IDE instances per developer)
CREATE TABLE IF NOT EXISTS team_sessions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  developer_id       UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
  token_hash         TEXT NOT NULL UNIQUE,
  client_instance_id TEXT NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  revoked_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_team_sessions_developer
  ON team_sessions (developer_id, expires_at);

-- 3. Shared project workspaces
CREATE TABLE IF NOT EXISTS workspaces (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                     TEXT NOT NULL,
  repo_canonical_id        TEXT NOT NULL,
  default_target_branch    TEXT NOT NULL DEFAULT 'main',
  hash_file_paths          BOOLEAN NOT NULL DEFAULT false,
  presence_ttl_seconds     INT NOT NULL DEFAULT 300 CHECK (presence_ttl_seconds >= 30 AND presence_ttl_seconds <= 3600),
  activity_retention_hours INT NOT NULL DEFAULT 24 CHECK (activity_retention_hours >= 1 AND activity_retention_hours <= 168),
  created_by               UUID NOT NULL REFERENCES developers(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspaces_repo
  ON workspaces (repo_canonical_id);

-- 4. Workspace memberships and RBAC
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id   UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  developer_id   UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  sharing_paused BOOLEAN NOT NULL DEFAULT false,
  joined_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, developer_id)
);

-- 5. Hashed single-use or bounded-use workspace invites
CREATE TABLE IF NOT EXISTS workspace_invites (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   UUID NOT NULL REFERENCES developers(id),
  expires_at   TIMESTAMPTZ NOT NULL,
  max_uses     INT NOT NULL DEFAULT 1 CHECK (max_uses >= 1 AND max_uses <= 100),
  use_count    INT NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspace_invites_workspace
  ON workspace_invites (workspace_id, expires_at);

-- 6. Real-time developer presence (Stage 2 consumer, schema provisioned in Stage 1)
CREATE TABLE IF NOT EXISTS developer_presence (
  workspace_id       UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  developer_id       UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
  client_instance_id TEXT NOT NULL,
  branch_name        TEXT NOT NULL,
  branch_state       TEXT NOT NULL CHECK (branch_state IN ('branch', 'detached', 'unborn')),
  base_branch        TEXT,
  head_commit_short  TEXT,
  ahead_count        INT NOT NULL DEFAULT 0,
  behind_count       INT NOT NULL DEFAULT 0,
  status             TEXT NOT NULL CHECK (status IN ('online', 'idle', 'offline')),
  last_heartbeat_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, developer_id, client_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_developer_presence_heartbeat
  ON developer_presence (workspace_id, last_heartbeat_at);

-- 7. Path-level / HMAC-hashed file activity metadata (zero source code stored)
CREATE TABLE IF NOT EXISTS file_activities (
  workspace_id       UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  developer_id       UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
  client_instance_id TEXT NOT NULL,
  branch_name        TEXT NOT NULL,
  file_path_key      TEXT NOT NULL,
  is_hashed          BOOLEAN NOT NULL DEFAULT false,
  change_kind        TEXT NOT NULL CHECK (change_kind IN ('modified', 'added', 'deleted', 'renamed', 'untracked', 'conflicted')),
  scope              TEXT NOT NULL CHECK (scope IN ('working_tree', 'unpushed_commit')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, developer_id, client_instance_id, file_path_key, scope)
);

CREATE INDEX IF NOT EXISTS idx_file_activities_overlap
  ON file_activities (workspace_id, file_path_key);
