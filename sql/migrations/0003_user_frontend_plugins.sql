-- Per-user frontend UI configuration (theme, feature toggles, slot preferences)
-- and per-user client Cordis plugins (compiled bundles served strictly to owner).

CREATE TABLE IF NOT EXISTS user_frontend_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_client_plugins (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  target_slots TEXT[] NOT NULL DEFAULT '{}',
  source_code TEXT NOT NULL,
  compiled_js TEXT NOT NULL DEFAULT '',
  compiled_rev TEXT NOT NULL DEFAULT '',
  external_deps TEXT[] NOT NULL DEFAULT '{}',
  inject_services TEXT[] NOT NULL DEFAULT '{}',
  isolation_mode TEXT NOT NULL DEFAULT 'none'
    CHECK (isolation_mode IN ('none', 'style', 'script', 'scriptandstyle')),
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'published')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_user_client_plugins_owner_enabled
  ON user_client_plugins (owner_user_id, enabled);

CREATE INDEX IF NOT EXISTS idx_user_client_plugins_visibility
  ON user_client_plugins (visibility) WHERE visibility = 'published';
