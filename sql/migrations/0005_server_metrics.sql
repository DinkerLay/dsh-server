-- Migration 0005: Persistent server hardware & engineering telemetry ring buffer (7-day retention)

CREATE TABLE IF NOT EXISTS server_metrics_samples (
  id BIGSERIAL PRIMARY KEY,
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  host_cpu_pct REAL NOT NULL DEFAULT 0,
  load_1m REAL NOT NULL DEFAULT 0,
  load_5m REAL NOT NULL DEFAULT 0,
  load_15m REAL NOT NULL DEFAULT 0,
  mem_total_mb REAL NOT NULL DEFAULT 0,
  mem_used_mb REAL NOT NULL DEFAULT 0,
  mem_available_mb REAL NOT NULL DEFAULT 0,
  mem_pct REAL NOT NULL DEFAULT 0,
  swap_used_mb REAL NOT NULL DEFAULT 0,
  node_rss_mb REAL NOT NULL DEFAULT 0,
  node_heap_used_mb REAL NOT NULL DEFAULT 0,
  node_heap_total_mb REAL NOT NULL DEFAULT 0,
  event_loop_p50_ms REAL NOT NULL DEFAULT 0,
  event_loop_p99_ms REAL NOT NULL DEFAULT 0,
  disk_total_gb REAL NOT NULL DEFAULT 0,
  disk_used_gb REAL NOT NULL DEFAULT 0,
  disk_avail_gb REAL NOT NULL DEFAULT 0,
  disk_pct REAL NOT NULL DEFAULT 0,
  active_ws INTEGER NOT NULL DEFAULT 0,
  active_agents INTEGER NOT NULL DEFAULT 0,
  sandbox_running INTEGER NOT NULL DEFAULT 0,
  sandbox_queued INTEGER NOT NULL DEFAULT 0,
  pg_active_conns INTEGER NOT NULL DEFAULT 0,
  pg_total_conns INTEGER NOT NULL DEFAULT 0,
  pg_db_size_mb REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_server_metrics_sampled_at
  ON server_metrics_samples (sampled_at DESC);
