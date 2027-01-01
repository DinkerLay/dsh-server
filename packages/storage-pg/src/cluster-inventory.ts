import type pg from 'pg'

export type ClusterNodeRole = 'gateway' | 'worker' | 'sandbox' | 'control-plane'
export type ClusterNodeStatus = 'online' | 'draining' | 'offline'
export type TenancyMode = 'multi' | 'single'
export type NodeTier = 'shared' | 'vip'

export interface ClusterNodeRecord {
  nodeId: string
  nodeRole: ClusterNodeRole
  tenancyMode: TenancyMode
  tier: NodeTier
  endpointUrl: string
  hostname: string
  cpuCores: number
  memTotalMb: number
  status: ClusterNodeStatus
  activeUsers: number
  activeWs: number
  activeAgents: number
  activeSandboxes: number
  version: string
  metadata: Record<string, unknown>
  lastHeartbeat: string
  createdAt: string
  healthy: boolean
}

export interface DailyInventoryRow {
  day: string
  totalUsers: number
  newUsers: number
  totalSessions: number
  newSessions: number
  totalEvents: number
  newEvents: number
  dailyTokens: number
  dailyRequests: number
  pgDbSizeMb: number
  attachmentsMb: number
  workspacesMb: number
}

export interface NodeMetricsSampleInput {
  nodeId: string
  nodeRole: ClusterNodeRole
  hostCpuPct: number
  load1m: number
  load5m: number
  load15m: number
  memTotalMb: number
  memUsedMb: number
  memAvailableMb: number
  memPct: number
  swapUsedMb: number
  nodeRssMb: number
  nodeHeapUsedMb: number
  nodeHeapTotalMb: number
  eventLoopP50Ms: number
  eventLoopP99Ms: number
  diskTotalGb: number
  diskUsedGb: number
  diskAvailGb: number
  diskPct: number
  activeUsers: number
  activeWs: number
  activeAgents: number
  sandboxRunning: number
  sandboxQueued: number
  pgActiveConns: number
  pgTotalConns: number
  pgDbSizeMb: number
}

export interface NodeMetricsPoint extends NodeMetricsSampleInput {
  sampledAt: string
}

/**
 * Shared PostgreSQL repository for cluster-wide topology, multi-node 7-day telemetry,
 * and daily inventory / storage growth reporting.
 * Used by Workers, Gateways, Sandbox Runners, and the standalone Control Plane.
 */
export class PgClusterRepository {
  constructor(private readonly pool: pg.Pool) {}

  async upsertNodeHeartbeat(input: {
    nodeId: string
    nodeRole: ClusterNodeRole
    tenancyMode?: TenancyMode
    tier?: NodeTier
    endpointUrl: string
    hostname: string
    cpuCores: number
    memTotalMb: number
    status: ClusterNodeStatus
    activeUsers?: number
    activeWs?: number
    activeAgents?: number
    activeSandboxes?: number
    version?: string
    metadata?: Record<string, unknown>
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO cluster_nodes (
         node_id, node_role, tenancy_mode, tier, endpoint_url, hostname,
         cpu_cores, mem_total_mb, status,
         active_users, active_ws, active_agents, active_sandboxes,
         version, metadata_json, last_heartbeat
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,NOW())
       ON CONFLICT (node_id) DO UPDATE SET
         node_role = EXCLUDED.node_role,
         tenancy_mode = EXCLUDED.tenancy_mode,
         tier = EXCLUDED.tier,
         endpoint_url = EXCLUDED.endpoint_url,
         hostname = EXCLUDED.hostname,
         cpu_cores = EXCLUDED.cpu_cores,
         mem_total_mb = EXCLUDED.mem_total_mb,
         status = CASE
           WHEN cluster_nodes.status = 'draining' AND EXCLUDED.status = 'online' THEN 'draining'
           ELSE EXCLUDED.status
         END,
         active_users = EXCLUDED.active_users,
         active_ws = EXCLUDED.active_ws,
         active_agents = EXCLUDED.active_agents,
         active_sandboxes = EXCLUDED.active_sandboxes,
         version = EXCLUDED.version,
         metadata_json = EXCLUDED.metadata_json,
         last_heartbeat = NOW()`,
      [
        input.nodeId,
        input.nodeRole,
        input.tenancyMode ?? 'multi',
        input.tier ?? 'shared',
        input.endpointUrl,
        input.hostname,
        input.cpuCores,
        input.memTotalMb,
        input.status,
        input.activeUsers ?? 0,
        input.activeWs ?? 0,
        input.activeAgents ?? 0,
        input.activeSandboxes ?? 0,
        input.version ?? '2.0.0',
        JSON.stringify(input.metadata ?? {}),
      ],
    )
  }

  async setNodeStatus(nodeId: string, status: ClusterNodeStatus): Promise<void> {
    await this.pool.query(
      `UPDATE cluster_nodes SET status = $2 WHERE node_id = $1`,
      [nodeId, status],
    )
  }

  async deleteNode(nodeId: string): Promise<void> {
    await this.pool.query(`DELETE FROM cluster_nodes WHERE node_id = $1`, [nodeId])
  }

  async listNodes(staleThresholdMs = 30_000): Promise<ClusterNodeRecord[]> {
    const { rows } = await this.pool.query<{
      node_id: string
      node_role: ClusterNodeRole
      tenancy_mode: TenancyMode
      tier: NodeTier
      endpoint_url: string
      hostname: string
      cpu_cores: number
      mem_total_mb: number
      status: ClusterNodeStatus
      active_users: number
      active_ws: number
      active_agents: number
      active_sandboxes: number
      version: string
      metadata_json: Record<string, unknown>
      last_heartbeat: Date
      created_at: Date
    }>(
      `SELECT * FROM cluster_nodes ORDER BY node_role ASC, node_id ASC`,
    )
    const now = Date.now()
    return rows.map((r) => {
      const ageMs = now - r.last_heartbeat.getTime()
      const isStale = ageMs > staleThresholdMs
      const effectiveStatus: ClusterNodeStatus = isStale ? 'offline' : r.status
      return {
        nodeId: r.node_id,
        nodeRole: r.node_role,
        tenancyMode: r.tenancy_mode,
        tier: r.tier,
        endpointUrl: r.endpoint_url,
        hostname: r.hostname,
        cpuCores: r.cpu_cores,
        memTotalMb: Number(r.mem_total_mb),
        status: effectiveStatus,
        activeUsers: r.active_users,
        activeWs: r.active_ws,
        activeAgents: r.active_agents,
        activeSandboxes: r.active_sandboxes,
        version: r.version,
        metadata: r.metadata_json ?? {},
        lastHeartbeat: r.last_heartbeat.toISOString(),
        createdAt: r.created_at.toISOString(),
        healthy: !isStale && r.status !== 'offline',
      }
    })
  }

  async insertMetricsSample(p: NodeMetricsSampleInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO server_metrics_samples (
         node_id, node_role, active_users,
         host_cpu_pct, load_1m, load_5m, load_15m,
         mem_total_mb, mem_used_mb, mem_available_mb, mem_pct, swap_used_mb,
         node_rss_mb, node_heap_used_mb, node_heap_total_mb,
         event_loop_p50_ms, event_loop_p99_ms,
         disk_total_gb, disk_used_gb, disk_avail_gb, disk_pct,
         active_ws, active_agents, sandbox_running, sandbox_queued,
         pg_active_conns, pg_total_conns, pg_db_size_mb
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28
       )`,
      [
        p.nodeId,
        p.nodeRole,
        p.activeUsers,
        p.hostCpuPct,
        p.load1m,
        p.load5m,
        p.load15m,
        p.memTotalMb,
        p.memUsedMb,
        p.memAvailableMb,
        p.memPct,
        p.swapUsedMb,
        p.nodeRssMb,
        p.nodeHeapUsedMb,
        p.nodeHeapTotalMb,
        p.eventLoopP50Ms,
        p.eventLoopP99Ms,
        p.diskTotalGb,
        p.diskUsedGb,
        p.diskAvailGb,
        p.diskPct,
        p.activeWs,
        p.activeAgents,
        p.sandboxRunning,
        p.sandboxQueued,
        p.pgActiveConns,
        p.pgTotalConns,
        p.pgDbSizeMb,
      ],
    )
    // Rolling 7-day cleanup (probabilistic so not every insert scans)
    if (Math.random() < 0.05) {
      await this.pool.query(
        `DELETE FROM server_metrics_samples WHERE sampled_at < NOW() - INTERVAL '7 days'`,
      )
    }
  }

  /** Batch-insert multiple node metric samples in chunked round-trips (used by Control Plane for Redis-only remote nodes). */
  async insertMetricsSamplesBatch(samples: readonly NodeMetricsSampleInput[]): Promise<void> {
    if (samples.length === 0) return
    const colsPerRow = 28
    const chunkSize = 500 // 500 * 28 = 14,000 params (well under PG's 65,535 bind-parameter ceiling)
    for (let offset = 0; offset < samples.length; offset += chunkSize) {
      const chunk = samples.slice(offset, offset + chunkSize)
      const valuesSql: string[] = []
      const params: unknown[] = []
      for (let i = 0; i < chunk.length; i++) {
        const p = chunk[i]!
        const base = i * colsPerRow
        const placeholders: string[] = []
        for (let c = 1; c <= colsPerRow; c++) placeholders.push(`$${base + c}`)
        valuesSql.push(`(${placeholders.join(',')})`)
        params.push(
          p.nodeId,
          p.nodeRole,
          p.activeUsers,
          p.hostCpuPct,
          p.load1m,
          p.load5m,
          p.load15m,
          p.memTotalMb,
          p.memUsedMb,
          p.memAvailableMb,
          p.memPct,
          p.swapUsedMb,
          p.nodeRssMb,
          p.nodeHeapUsedMb,
          p.nodeHeapTotalMb,
          p.eventLoopP50Ms,
          p.eventLoopP99Ms,
          p.diskTotalGb,
          p.diskUsedGb,
          p.diskAvailGb,
          p.diskPct,
          p.activeWs,
          p.activeAgents,
          p.sandboxRunning,
          p.sandboxQueued,
          p.pgActiveConns,
          p.pgTotalConns,
          p.pgDbSizeMb,
        )
      }
      await this.pool.query(
        `INSERT INTO server_metrics_samples (
           node_id, node_role, active_users,
           host_cpu_pct, load_1m, load_5m, load_15m,
           mem_total_mb, mem_used_mb, mem_available_mb, mem_pct, swap_used_mb,
           node_rss_mb, node_heap_used_mb, node_heap_total_mb,
           event_loop_p50_ms, event_loop_p99_ms,
           disk_total_gb, disk_used_gb, disk_avail_gb, disk_pct,
           active_ws, active_agents, sandbox_running, sandbox_queued,
           pg_active_conns, pg_total_conns, pg_db_size_mb
         ) VALUES ${valuesSql.join(', ')}`,
        params,
      )
    }
  }

  async queryMetricsHistory(opts: {
    range?: '1h' | '6h' | '24h' | '7d'
    nodeId?: string
    nodeRole?: ClusterNodeRole
    maxPoints?: number
  }): Promise<NodeMetricsPoint[]> {
    const range = opts.range ?? '1h'
    const intervalSql =
      range === '7d' ? '7 days' : range === '24h' ? '24 hours' : range === '6h' ? '6 hours' : '1 hour'
    const params: unknown[] = []
    const conds: string[] = [`sampled_at >= NOW() - INTERVAL '${intervalSql}'`]
    if (opts.nodeId) {
      params.push(opts.nodeId)
      conds.push(`node_id = $${params.length}`)
    }
    if (opts.nodeRole) {
      params.push(opts.nodeRole)
      conds.push(`node_role = $${params.length}`)
    }

    const { rows } = await this.pool.query<Record<string, unknown>>(
      `SELECT *
       FROM server_metrics_samples
       WHERE ${conds.join(' AND ')}
       ORDER BY sampled_at ASC`,
      params,
    )

    const mapped: NodeMetricsPoint[] = rows.map((r) => ({
      sampledAt: new Date(r.sampled_at as string | Date).toISOString(),
      nodeId: String(r.node_id ?? 'node-local'),
      nodeRole: (r.node_role as ClusterNodeRole) ?? 'worker',
      activeUsers: Number(r.active_users ?? 0),
      hostCpuPct: Number(r.host_cpu_pct ?? 0),
      load1m: Number(r.load_1m ?? 0),
      load5m: Number(r.load_5m ?? 0),
      load15m: Number(r.load_15m ?? 0),
      memTotalMb: Number(r.mem_total_mb ?? 0),
      memUsedMb: Number(r.mem_used_mb ?? 0),
      memAvailableMb: Number(r.mem_available_mb ?? 0),
      memPct: Number(r.mem_pct ?? 0),
      swapUsedMb: Number(r.swap_used_mb ?? 0),
      nodeRssMb: Number(r.node_rss_mb ?? 0),
      nodeHeapUsedMb: Number(r.node_heap_used_mb ?? 0),
      nodeHeapTotalMb: Number(r.node_heap_total_mb ?? 0),
      eventLoopP50Ms: Number(r.event_loop_p50_ms ?? 0),
      eventLoopP99Ms: Number(r.event_loop_p99_ms ?? 0),
      diskTotalGb: Number(r.disk_total_gb ?? 0),
      diskUsedGb: Number(r.disk_used_gb ?? 0),
      diskAvailGb: Number(r.disk_avail_gb ?? 0),
      diskPct: Number(r.disk_pct ?? 0),
      activeWs: Number(r.active_ws ?? 0),
      activeAgents: Number(r.active_agents ?? 0),
      sandboxRunning: Number(r.sandbox_running ?? 0),
      sandboxQueued: Number(r.sandbox_queued ?? 0),
      pgActiveConns: Number(r.pg_active_conns ?? 0),
      pgTotalConns: Number(r.pg_total_conns ?? 0),
      pgDbSizeMb: Number(r.pg_db_size_mb ?? 0),
    }))

    const maxPoints = opts.maxPoints ?? 180
    if (mapped.length <= maxPoints) return mapped
    const step = mapped.length / maxPoints
    const out: NodeMetricsPoint[] = []
    for (let i = 0; i < maxPoints; i++) {
      out.push(mapped[Math.min(mapped.length - 1, Math.floor(i * step))]!)
    }
    return out
  }

  /**
   * Bucketed cluster-wide (or single-node) time-series aggregation over `server_metrics_samples`.
   * Aggregates per `(bucket, node_id)` first and then across distinct nodes per bucket so
   * multi-node dashboards never suffer from interleaved-node sawtooth artifacts.
   */
  async queryClusterMetricsSeries(opts: {
    range?: '1h' | '6h' | '24h' | '7d'
    nodeId?: string
    nodeRole?: ClusterNodeRole
  }): Promise<{
    bucketSec: number
    points: Array<{
      sampledAt: string
      hostCpuPct: number
      hostCpuAvgPct: number
      appHostCpuPct: number
      sandboxHostCpuPct: number | null
      load1m: number
      memPct: number
      appMemPct: number
      sandboxMemPct: number | null
      nodeRssMb: number
      workerRssTotalMb: number
      workerRssMaxMb: number
      eventLoopP99Ms: number
      cordisInstances: number
      activeSessions: number
      activeWs: number
      activeAgents: number
      workerCount: number
      sandboxRunning: number
      sandboxQueued: number
      pgActiveConns: number
      pgTotalConns: number
    }>
  }> {
    const range = opts.range ?? '1h'
    const intervalSql =
      range === '7d' ? '7 days' : range === '24h' ? '24 hours' : range === '6h' ? '6 hours' : '1 hour'
    const bucketSec = range === '7d' ? 3600 : range === '24h' ? 600 : range === '6h' ? 120 : 30
    const params: unknown[] = [bucketSec]
    const conds: string[] = [`sampled_at >= NOW() - INTERVAL '${intervalSql}'`]
    if (opts.nodeId) {
      params.push(opts.nodeId)
      conds.push(`node_id = $${params.length}`)
    }
    if (opts.nodeRole) {
      params.push(opts.nodeRole)
      conds.push(`node_role = $${params.length}`)
    }

    const { rows } = await this.pool.query<Record<string, unknown>>(
      `WITH per_node AS (
         SELECT
           to_timestamp(floor(extract(epoch FROM sampled_at) / $1) * $1) AS bucket_ts,
           node_id,
           MAX(node_role) AS node_role,
           AVG(host_cpu_pct) AS cpu_pct,
           MAX(load_1m) AS load_1m,
           AVG(mem_pct) AS mem_pct,
           AVG(node_rss_mb) AS rss_mb,
           MAX(event_loop_p99_ms) AS el_p99_ms,
           MAX(active_users) AS active_users,
           MAX(active_ws) AS active_ws,
           MAX(active_agents) AS active_agents,
           MAX(sandbox_running) AS sandbox_running,
           MAX(sandbox_queued) AS sandbox_queued,
           MAX(pg_active_conns) AS pg_active_conns,
           MAX(pg_total_conns) AS pg_total_conns
         FROM server_metrics_samples
         WHERE ${conds.join(' AND ')}
         GROUP BY bucket_ts, node_id
       )
       SELECT
         bucket_ts,
         ROUND(COALESCE(MAX(cpu_pct), 0)::numeric, 1)::float8 AS host_cpu_pct,
         ROUND(COALESCE(AVG(cpu_pct), 0)::numeric, 1)::float8 AS host_cpu_avg_pct,
         ROUND(COALESCE(MAX(CASE WHEN node_role != 'sandbox' THEN cpu_pct ELSE NULL END), MAX(cpu_pct), 0)::numeric, 1)::float8 AS app_host_cpu_pct,
         ROUND(MAX(CASE WHEN node_role = 'sandbox' THEN cpu_pct ELSE NULL END)::numeric, 1)::float8 AS sandbox_host_cpu_pct,
         ROUND(COALESCE(MAX(load_1m), 0)::numeric, 2)::float8 AS load_1m,
         ROUND(COALESCE(MAX(mem_pct), 0)::numeric, 1)::float8 AS mem_pct,
         ROUND(COALESCE(MAX(CASE WHEN node_role != 'sandbox' THEN mem_pct ELSE NULL END), MAX(mem_pct), 0)::numeric, 1)::float8 AS app_mem_pct,
         ROUND(MAX(CASE WHEN node_role = 'sandbox' THEN mem_pct ELSE NULL END)::numeric, 1)::float8 AS sandbox_mem_pct,
         ROUND(COALESCE(MAX(rss_mb), 0)::numeric, 1)::float8 AS node_rss_mb,
         ROUND(COALESCE(SUM(CASE WHEN node_role = 'worker' THEN rss_mb ELSE 0 END), 0)::numeric, 1)::float8 AS worker_rss_total_mb,
         ROUND(COALESCE(MAX(CASE WHEN node_role = 'worker' THEN rss_mb ELSE NULL END), MAX(rss_mb), 0)::numeric, 1)::float8 AS worker_rss_max_mb,
         ROUND(COALESCE(MAX(CASE WHEN node_role = 'worker' THEN el_p99_ms ELSE NULL END), MAX(el_p99_ms), 0)::numeric, 2)::float8 AS el_p99_ms,
         COALESCE(SUM(CASE WHEN node_role = 'worker' THEN active_users ELSE 0 END), 0)::int AS cordis_instances,
         COALESCE(SUM(CASE WHEN node_role = 'worker' THEN active_agents ELSE 0 END), 0)::int AS active_sessions,
         COALESCE(SUM(CASE WHEN node_role = 'worker' THEN active_ws ELSE 0 END), 0)::int AS active_ws,
         COALESCE(COUNT(DISTINCT CASE WHEN node_role = 'worker' THEN node_id END), 0)::int AS worker_count,
         COALESCE(SUM(CASE WHEN node_role = 'sandbox' THEN sandbox_running ELSE 0 END), 0)::int AS sandbox_running,
         COALESCE(SUM(CASE WHEN node_role = 'sandbox' THEN sandbox_queued ELSE 0 END), 0)::int AS sandbox_queued,
         COALESCE(MAX(pg_active_conns), 0)::int AS pg_active_conns,
         COALESCE(MAX(pg_total_conns), 0)::int AS pg_total_conns
       FROM per_node
       GROUP BY bucket_ts
       ORDER BY bucket_ts ASC`,
      params,
    )

    return {
      bucketSec,
      points: rows.map((r) => ({
        sampledAt: new Date(r.bucket_ts as string | Date).toISOString(),
        hostCpuPct: Number(r.host_cpu_pct ?? 0),
        hostCpuAvgPct: Number(r.host_cpu_avg_pct ?? 0),
        appHostCpuPct: Number(r.app_host_cpu_pct ?? r.host_cpu_pct ?? 0),
        sandboxHostCpuPct: r.sandbox_host_cpu_pct != null ? Number(r.sandbox_host_cpu_pct) : null,
        load1m: Number(r.load_1m ?? 0),
        memPct: Number(r.mem_pct ?? 0),
        appMemPct: Number(r.app_mem_pct ?? r.mem_pct ?? 0),
        sandboxMemPct: r.sandbox_mem_pct != null ? Number(r.sandbox_mem_pct) : null,
        nodeRssMb: Number(r.node_rss_mb ?? 0),
        workerRssTotalMb: Number(r.worker_rss_total_mb ?? 0),
        workerRssMaxMb: Number(r.worker_rss_max_mb ?? 0),
        eventLoopP99Ms: Number(r.el_p99_ms ?? 0),
        cordisInstances: Number(r.cordis_instances ?? 0),
        activeSessions: Number(r.active_sessions ?? 0),
        activeWs: Number(r.active_ws ?? 0),
        activeAgents: Number(r.active_sessions ?? 0),
        workerCount: Number(r.worker_count ?? 0),
        sandboxRunning: Number(r.sandbox_running ?? 0),
        sandboxQueued: Number(r.sandbox_queued ?? 0),
        pgActiveConns: Number(r.pg_active_conns ?? 0),
        pgTotalConns: Number(r.pg_total_conns ?? 0),
      })),
    }
  }

  async queryLlmThroughputSeries(opts: {
    range?: '1h' | '6h' | '24h' | '7d'
  }): Promise<
    Array<{
      sampledAt: string
      requestsPerMin: number
      kTokensPerMin: number
      totalRequests: number
      totalTokens: number
    }>
  > {
    const range = opts.range ?? '1h'
    const intervalSql =
      range === '7d' ? '7 days' : range === '24h' ? '24 hours' : range === '6h' ? '6 hours' : '1 hour'
    const bucketSec = range === '7d' ? 3600 : range === '24h' ? 600 : range === '6h' ? 300 : 60
    const bucketMins = bucketSec / 60

    const { rows } = await this.pool.query<Record<string, unknown>>(
      `SELECT
         to_timestamp(floor(extract(epoch FROM created_at) / $1) * $1) AS bucket_ts,
         COUNT(*)::int AS reqs,
         COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS tokens
       FROM usage_logs
       WHERE created_at >= NOW() - INTERVAL '${intervalSql}'
       GROUP BY bucket_ts
       ORDER BY bucket_ts ASC`,
      [bucketSec],
    )

    return rows.map((r) => {
      const reqs = Number(r.reqs ?? 0)
      const tokens = Number(r.tokens ?? 0)
      return {
        sampledAt: new Date(r.bucket_ts as string | Date).toISOString(),
        requestsPerMin: Math.round((reqs / bucketMins) * 10) / 10,
        kTokensPerMin: Math.round((tokens / 1000 / bucketMins) * 10) / 10,
        totalRequests: reqs,
        totalTokens: tokens,
      }
    })
  }

  /**
   * Compute and upsert today's Daily Inventory snapshot, then return the last N days
   * of inventory growth (users, sessions, events, tokens, PG size, attachments, workspaces).
   */
  async captureAndListDailyInventory(opts?: { days?: number; workspacesMb?: number }): Promise<{
    today: DailyInventoryRow
    history: DailyInventoryRow[]
    tableBreakdown: Array<{ table: string; rows: number; sizeMb: number }>
  }> {
    const days = Math.max(1, Math.min(opts?.days ?? 14, 90))
    const workspacesMb = Math.round((opts?.workspacesMb ?? 0) * 100) / 100

    const [totalsRes, todayRes, dbSizeRes, tablesRes] = await Promise.all([
      this.pool.query<{
        total_users: string
        total_sessions: string
        total_events: string
        attachments_bytes: string
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM users) AS total_users,
           (SELECT COUNT(*)::text FROM session_meta) AS total_sessions,
           (SELECT COALESCE(SUM(event_count), 0)::text FROM session_meta) AS total_events,
           (SELECT COALESCE(SUM(byte_size), 0)::text FROM attachments) AS attachments_bytes`,
      ),
      this.pool.query<{
        new_users: string
        new_sessions: string
        new_events: string
        daily_tokens: string
        daily_requests: string
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM users WHERE created_at >= CURRENT_DATE) AS new_users,
           (SELECT COUNT(*)::text FROM session_meta WHERE created_at >= CURRENT_DATE) AS new_sessions,
           (SELECT COUNT(*)::text FROM session_events WHERE ts_ms >= (EXTRACT(EPOCH FROM CURRENT_DATE) * 1000)::bigint) AS new_events,
           (SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0)::text FROM usage_logs WHERE created_at >= CURRENT_DATE) AS daily_tokens,
           (SELECT COUNT(*)::text FROM usage_logs WHERE created_at >= CURRENT_DATE) AS daily_requests`,
      ),
      this.pool.query<{ db_mb: number }>(
        `SELECT ROUND((pg_database_size(current_database())::numeric / (1024 * 1024)), 2)::float8 AS db_mb`,
      ),
      this.pool.query<{ tbl: string; est_rows: string; size_mb: number }>(
        `SELECT
           relname AS tbl,
           n_live_tup::text AS est_rows,
           ROUND((pg_total_relation_size(relid)::numeric / (1024 * 1024)), 2)::float8 AS size_mb
         FROM pg_stat_user_tables
         ORDER BY pg_total_relation_size(relid) DESC`,
      ),
    ])

    const tot = totalsRes.rows[0]!
    const td = todayRes.rows[0]!
    const pgDbSizeMb = Number(dbSizeRes.rows[0]?.db_mb ?? 0)
    const attachmentsMb = Math.round((Number(tot.attachments_bytes ?? 0) / (1024 * 1024)) * 100) / 100

    await this.pool.query(
      `INSERT INTO daily_inventory_snapshots (
         day, total_users, new_users, total_sessions, new_sessions,
         total_events, new_events, daily_tokens, daily_requests,
         pg_db_size_mb, attachments_mb, workspaces_mb, updated_at
       ) VALUES (
         CURRENT_DATE, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW()
       )
       ON CONFLICT (day) DO UPDATE SET
         total_users = EXCLUDED.total_users,
         new_users = EXCLUDED.new_users,
         total_sessions = EXCLUDED.total_sessions,
         new_sessions = EXCLUDED.new_sessions,
         total_events = EXCLUDED.total_events,
         new_events = EXCLUDED.new_events,
         daily_tokens = EXCLUDED.daily_tokens,
         daily_requests = EXCLUDED.daily_requests,
         pg_db_size_mb = EXCLUDED.pg_db_size_mb,
         attachments_mb = EXCLUDED.attachments_mb,
         workspaces_mb = EXCLUDED.workspaces_mb,
         updated_at = NOW()`,
      [
        Number(tot.total_users),
        Number(td.new_users),
        Number(tot.total_sessions),
        Number(td.new_sessions),
        Number(tot.total_events),
        Number(td.new_events),
        Number(td.daily_tokens),
        Number(td.daily_requests),
        pgDbSizeMb,
        attachmentsMb,
        workspacesMb,
      ],
    )

    const { rows: histRows } = await this.pool.query<Record<string, unknown>>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day,
              total_users, new_users, total_sessions, new_sessions,
              total_events, new_events, daily_tokens, daily_requests,
              pg_db_size_mb, attachments_mb, workspaces_mb
       FROM daily_inventory_snapshots
       WHERE day >= CURRENT_DATE - ($1::int * INTERVAL '1 day')
       ORDER BY day ASC`,
      [days],
    )

    const history: DailyInventoryRow[] = histRows.map((r) => ({
      day: String(r.day),
      totalUsers: Number(r.total_users ?? 0),
      newUsers: Number(r.new_users ?? 0),
      totalSessions: Number(r.total_sessions ?? 0),
      newSessions: Number(r.new_sessions ?? 0),
      totalEvents: Number(r.total_events ?? 0),
      newEvents: Number(r.new_events ?? 0),
      dailyTokens: Number(r.daily_tokens ?? 0),
      dailyRequests: Number(r.daily_requests ?? 0),
      pgDbSizeMb: Number(r.pg_db_size_mb ?? 0),
      attachmentsMb: Number(r.attachments_mb ?? 0),
      workspacesMb: Number(r.workspaces_mb ?? 0),
    }))

    const today = history[history.length - 1] ?? {
      day: new Date().toISOString().slice(0, 10),
      totalUsers: Number(tot.total_users),
      newUsers: Number(td.new_users),
      totalSessions: Number(tot.total_sessions),
      newSessions: Number(td.new_sessions),
      totalEvents: Number(tot.total_events),
      newEvents: Number(td.new_events),
      dailyTokens: Number(td.daily_tokens),
      dailyRequests: Number(td.daily_requests),
      pgDbSizeMb,
      attachmentsMb,
      workspacesMb,
    }

    return {
      today,
      history,
      tableBreakdown: tablesRes.rows.map((r) => ({
        table: r.tbl,
        rows: Number(r.est_rows ?? 0),
        sizeMb: Number(r.size_mb ?? 0),
      })),
    }
  }
}
