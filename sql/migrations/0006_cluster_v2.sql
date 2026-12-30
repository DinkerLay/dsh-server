-- DSH Server v2 Distributed Cluster Schema
-- Adds anti-split-brain session fencing, PG-backed KV storage (`storage-pg`),
-- pluggable tenant attachments, PG session search text, multi-node telemetry,
-- cluster node registry, and daily inventory snapshots.

-- 1. DB-level owner fencing for multi-worker failover & split-brain prevention
ALTER TABLE session_meta
  ADD COLUMN IF NOT EXISTS owner_node_id TEXT,
  ADD COLUMN IF NOT EXISTS owner_fence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_session_meta_owner_node
  ON session_meta (owner_node_id)
  WHERE owner_node_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_meta_user_updated
  ON session_meta (user_id, updated_at DESC);

-- 2. PG full-text & CJK search text column on session_events (replaces memory SQLite search)
ALTER TABLE session_events
  ADD COLUMN IF NOT EXISTS search_text TEXT;

CREATE INDEX IF NOT EXISTS idx_session_events_search_tsv
  ON session_events USING GIN (to_tsvector('simple', COALESCE(search_text, '')));

-- 3. Tenant-isolated PostgreSQL KV store (`storage-pg` replacing local `storage-json`)
CREATE TABLE IF NOT EXISTS storage_kv (
  tenant_id    TEXT NOT NULL,
  unit_name    TEXT NOT NULL,
  table_name   TEXT NOT NULL,
  record_key   TEXT NOT NULL,
  unit_version INT NOT NULL DEFAULT 1,
  value_json   JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, unit_name, table_name, record_key)
);

CREATE INDEX IF NOT EXISTS idx_storage_kv_tenant_unit
  ON storage_kv (tenant_id, unit_name);

-- 4. Pluggable tenant-isolated attachments (PG default + S3/R2 seam ready)
CREATE TABLE IF NOT EXISTS attachments (
  tenant_id      TEXT NOT NULL,
  attachment_id  TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('image', 'file')),
  storage_driver TEXT NOT NULL DEFAULT 'pg' CHECK (storage_driver IN ('pg', 's3', 'local')),
  media_type     TEXT,
  filename       TEXT,
  byte_size      BIGINT NOT NULL DEFAULT 0,
  width          INT,
  height         INT,
  object_key     TEXT,
  content_bytes  BYTEA,
  metadata_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, attachment_id)
);

CREATE INDEX IF NOT EXISTS idx_attachments_tenant_created
  ON attachments (tenant_id, created_at DESC);

-- 5. Multi-node telemetry dimensions on server_metrics_samples
ALTER TABLE server_metrics_samples
  ADD COLUMN IF NOT EXISTS node_id TEXT NOT NULL DEFAULT 'node-local',
  ADD COLUMN IF NOT EXISTS node_role TEXT NOT NULL DEFAULT 'worker',
  ADD COLUMN IF NOT EXISTS active_users INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_server_metrics_node_time
  ON server_metrics_samples (node_id, sampled_at DESC);

CREATE INDEX IF NOT EXISTS idx_server_metrics_role_time
  ON server_metrics_samples (node_role, sampled_at DESC);

-- 6. Cluster Node Registry (gateway / worker / sandbox / control-plane + VIP slot ready)
CREATE TABLE IF NOT EXISTS cluster_nodes (
  node_id          TEXT PRIMARY KEY,
  node_role        TEXT NOT NULL CHECK (node_role IN ('gateway', 'worker', 'sandbox', 'control-plane')),
  tenancy_mode     TEXT NOT NULL DEFAULT 'multi' CHECK (tenancy_mode IN ('multi', 'single')),
  tier             TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'vip')),
  endpoint_url     TEXT NOT NULL,
  hostname         TEXT NOT NULL,
  cpu_cores        INT NOT NULL DEFAULT 1,
  mem_total_mb     DOUBLE PRECISION NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'draining', 'offline')),
  active_users     INT NOT NULL DEFAULT 0,
  active_ws        INT NOT NULL DEFAULT 0,
  active_agents    INT NOT NULL DEFAULT 0,
  active_sandboxes INT NOT NULL DEFAULT 0,
  version          TEXT NOT NULL DEFAULT '2.0.0',
  metadata_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_heartbeat   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Daily Inventory Snapshots (users, sessions, events, tokens, storage growth)
CREATE TABLE IF NOT EXISTS daily_inventory_snapshots (
  day              DATE PRIMARY KEY,
  total_users      INT NOT NULL DEFAULT 0,
  new_users        INT NOT NULL DEFAULT 0,
  total_sessions   INT NOT NULL DEFAULT 0,
  new_sessions     INT NOT NULL DEFAULT 0,
  total_events     BIGINT NOT NULL DEFAULT 0,
  new_events       BIGINT NOT NULL DEFAULT 0,
  daily_tokens     BIGINT NOT NULL DEFAULT 0,
  daily_requests   INT NOT NULL DEFAULT 0,
  pg_db_size_mb    DOUBLE PRECISION NOT NULL DEFAULT 0,
  attachments_mb   DOUBLE PRECISION NOT NULL DEFAULT 0,
  workspaces_mb    DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
