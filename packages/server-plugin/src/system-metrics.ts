import fs from 'node:fs/promises'
import os from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type pg from 'pg'
import type { QuotaConcurrencyManager, SandboxExecutionQueue } from '@dsh-server/quota'

export type MetricsTimeRange = '1h' | '6h' | '24h' | '7d'

export interface ServerMetricsPoint {
  sampledAt: string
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
  activeWs: number
  activeAgents: number
  sandboxRunning: number
  sandboxQueued: number
  pgActiveConns: number
  pgTotalConns: number
  pgDbSizeMb: number
}

export interface TelemetryAlert {
  severity: 'warn' | 'critical'
  code: string
  title: string
  detail: string
}

export interface ServerMetricsReport {
  range: MetricsTimeRange
  host: {
    hostname: string
    platform: string
    arch: string
    cpuModel: string
    cpuCores: number
    hostUptimeSec: number
    processUptimeSec: number
    nodeVersion: string
    dshHome: string
    usersRoot: string
  }
  current: ServerMetricsPoint
  tables: {
    users: number
    sessions: number
    sessionEvents: number
    usageLogs: number
    auditLogs: number
    auditLast5m: number
    providerKeys: number
    metricsSamples: number
  }
  alerts: TelemetryAlert[]
  summary: {
    sampleCount: number
    cpuAvg: number
    cpuPeak: number
    memAvgPct: number
    memPeakPct: number
    rssPeakMb: number
    loopP99PeakMs: number
    agentsPeak: number
    wsPeak: number
  }
  history: ServerMetricsPoint[]
}

interface CpuTicks {
  idle: number
  total: number
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

async function readLinuxCpuTicks(): Promise<CpuTicks | undefined> {
  try {
    const raw = await fs.readFile('/proc/stat', 'utf8')
    const firstLine = raw.split('\n', 1)[0] ?? ''
    if (!firstLine.startsWith('cpu ')) return undefined
    const nums = firstLine
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n))
    if (nums.length < 4) return undefined
    const idle = (nums[3] ?? 0) + (nums[4] ?? 0) // idle + iowait
    const total = nums.reduce((acc, v) => acc + v, 0)
    return { idle, total }
  } catch {
    return undefined
  }
}

function readOsCpuTicks(): CpuTicks {
  const cpus = os.cpus()
  let idle = 0
  let total = 0
  for (const c of cpus) {
    idle += c.times.idle
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq
  }
  return { idle, total }
}

async function readHostMemory(): Promise<{
  totalMb: number
  usedMb: number
  availableMb: number
  pct: number
  swapUsedMb: number
}> {
  try {
    const raw = await fs.readFile('/proc/meminfo', 'utf8')
    const map = new Map<string, number>()
    for (const line of raw.split('\n')) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line)
      if (m) map.set(m[1]!, Number(m[2])) // values in kB
    }
    const totalKb = map.get('MemTotal') ?? 0
    const availKb =
      map.get('MemAvailable') ??
      (map.get('MemFree') ?? 0) + (map.get('Buffers') ?? 0) + (map.get('Cached') ?? 0)
    const swapTotalKb = map.get('SwapTotal') ?? 0
    const swapFreeKb = map.get('SwapFree') ?? 0
    if (totalKb > 0) {
      const usedKb = Math.max(0, totalKb - availKb)
      return {
        totalMb: round1(totalKb / 1024),
        usedMb: round1(usedKb / 1024),
        availableMb: round1(availKb / 1024),
        pct: round1((usedKb / totalKb) * 100),
        swapUsedMb: round1(Math.max(0, swapTotalKb - swapFreeKb) / 1024),
      }
    }
  } catch {
    // non-Linux fallback below
  }
  const totalMb = round1(os.totalmem() / (1024 * 1024))
  const freeMb = round1(os.freemem() / (1024 * 1024))
  const usedMb = round1(Math.max(0, totalMb - freeMb))
  return {
    totalMb,
    usedMb,
    availableMb: freeMb,
    pct: totalMb > 0 ? round1((usedMb / totalMb) * 100) : 0,
    swapUsedMb: 0,
  }
}

async function readDiskUsage(targetDir: string): Promise<{
  totalGb: number
  usedGb: number
  availGb: number
  pct: number
}> {
  try {
    const st = await fs.statfs(targetDir)
    const bsize = Number(st.bsize || 4096)
    const totalBytes = Number(st.blocks || 0) * bsize
    const availBytes = Number(st.bavail || 0) * bsize
    const freeBytes = Number(st.bfree || 0) * bsize
    const usedBytes = Math.max(0, totalBytes - freeBytes)
    const gb = 1024 * 1024 * 1024
    return {
      totalGb: round2(totalBytes / gb),
      usedGb: round2(usedBytes / gb),
      availGb: round2(availBytes / gb),
      pct: totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0,
    }
  } catch {
    return { totalGb: 0, usedGb: 0, availGb: 0, pct: 0 }
  }
}

const RANGE_HOURS: Record<MetricsTimeRange, number> = {
  '1h': 1,
  '6h': 6,
  '24h': 24,
  '7d': 168,
}

export function parseMetricsRange(raw: string | null | undefined): MetricsTimeRange {
  if (raw === '1h' || raw === '6h' || raw === '24h' || raw === '7d') return raw
  return '6h'
}

/**
 * Lightweight host + Node.js + PostgreSQL + DSH concurrency metrics collector.
 * Persists 30s samples to PostgreSQL `server_metrics_samples` with 7-day rolling retention
 * (< 20,160 rows max, ~3 MB disk, zero external monitoring daemon overhead).
 */
export class ServerMetricsCollector {
  private prevTicks: CpuTicks | undefined
  private readonly loopDelay: ReturnType<typeof monitorEventLoopDelay>
  private sampleTimer: ReturnType<typeof setInterval> | undefined
  private pruneTimer: ReturnType<typeof setInterval> | undefined
  private lastSample: ServerMetricsPoint | undefined

  constructor(
    private readonly pool: pg.Pool,
    private readonly quota: QuotaConcurrencyManager,
    private readonly sandboxQueue: SandboxExecutionQueue,
    private readonly opts: {
      dshHome: string
      usersRoot: string
      sampleIntervalMs?: number
      retentionDays?: number
    },
  ) {
    this.loopDelay = monitorEventLoopDelay({ resolution: 20 })
    this.loopDelay.enable()
  }

  start(): void {
    const intervalMs = Math.max(5_000, this.opts.sampleIntervalMs ?? 30_000)
    const retentionDays = Math.max(1, this.opts.retentionDays ?? 7)

    // Seed CPU ticks and capture an initial sample shortly after boot
    void (async () => {
      this.prevTicks = (await readLinuxCpuTicks()) ?? readOsCpuTicks()
      setTimeout(() => {
        void this.sampleAndPersist().catch(() => {})
      }, 2_000).unref?.()
    })()

    this.sampleTimer = setInterval(() => {
      void this.sampleAndPersist().catch(() => {})
    }, intervalMs)
    this.sampleTimer.unref?.()

    this.pruneTimer = setInterval(() => {
      void this.pool
        .query(`DELETE FROM server_metrics_samples WHERE sampled_at < NOW() - ($1::int || ' days')::interval`, [
          retentionDays,
        ])
        .catch(() => {})
    }, 3_600_000)
    this.pruneTimer.unref?.()
  }

  stop(): void {
    if (this.sampleTimer) clearInterval(this.sampleTimer)
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.sampleTimer = undefined
    this.pruneTimer = undefined
    try {
      this.loopDelay.disable()
    } catch {
      // ignore
    }
  }

  async collectPoint(resetLoopHistogram = false): Promise<ServerMetricsPoint> {
    const [curTicks, mem, disk, pgStats] = await Promise.all([
      readLinuxCpuTicks().then((t) => t ?? readOsCpuTicks()),
      readHostMemory(),
      readDiskUsage(this.opts.dshHome),
      this.readPgRuntimeStats(),
    ])

    let hostCpuPct = this.lastSample?.hostCpuPct ?? 0
    if (this.prevTicks && curTicks.total > this.prevTicks.total) {
      const dTotal = curTicks.total - this.prevTicks.total
      const dIdle = Math.max(0, curTicks.idle - this.prevTicks.idle)
      // Avoid 1-tick quantization jitter when getReport() runs milliseconds after sampleAndPersist()
      if (dTotal >= 50 || !this.lastSample) {
        hostCpuPct = round1(Math.min(100, Math.max(0, ((dTotal - dIdle) / dTotal) * 100)))
        if (resetLoopHistogram) {
          this.prevTicks = curTicks
        }
      }
    } else if (!this.prevTicks) {
      this.prevTicks = curTicks
    }

    const [load1m, load5m, load15m] = os.loadavg()
    const nodeMem = process.memoryUsage()
    const live = this.quota.getLiveSnapshot()
    const sq = this.sandboxQueue.getSnapshot()

    const p50Ns = Number(this.loopDelay.percentile(50) || 0)
    const p99Ns = Number(this.loopDelay.percentile(99) || 0)
    if (resetLoopHistogram) {
      this.loopDelay.reset()
    }

    const point: ServerMetricsPoint = {
      sampledAt: new Date().toISOString(),
      hostCpuPct,
      load1m: round2(load1m ?? 0),
      load5m: round2(load5m ?? 0),
      load15m: round2(load15m ?? 0),
      memTotalMb: mem.totalMb,
      memUsedMb: mem.usedMb,
      memAvailableMb: mem.availableMb,
      memPct: mem.pct,
      swapUsedMb: mem.swapUsedMb,
      nodeRssMb: round1(nodeMem.rss / (1024 * 1024)),
      nodeHeapUsedMb: round1(nodeMem.heapUsed / (1024 * 1024)),
      nodeHeapTotalMb: round1(nodeMem.heapTotal / (1024 * 1024)),
      eventLoopP50Ms: round2(Math.max(0, p50Ns / 1e6)),
      eventLoopP99Ms: round2(Math.max(0, p99Ns / 1e6)),
      diskTotalGb: disk.totalGb,
      diskUsedGb: disk.usedGb,
      diskAvailGb: disk.availGb,
      diskPct: disk.pct,
      activeWs: live.activeWsConnections,
      activeAgents: live.totalActiveAgents,
      sandboxRunning: sq.running,
      sandboxQueued: sq.queued,
      pgActiveConns: pgStats.activeConns,
      pgTotalConns: pgStats.totalConns,
      pgDbSizeMb: pgStats.dbSizeMb,
    }
    this.lastSample = point
    return point
  }

  async sampleAndPersist(): Promise<ServerMetricsPoint> {
    const p = await this.collectPoint(true)
    await this.pool.query(
      `INSERT INTO server_metrics_samples (
         sampled_at, host_cpu_pct, load_1m, load_5m, load_15m,
         mem_total_mb, mem_used_mb, mem_available_mb, mem_pct, swap_used_mb,
         node_rss_mb, node_heap_used_mb, node_heap_total_mb,
         event_loop_p50_ms, event_loop_p99_ms,
         disk_total_gb, disk_used_gb, disk_avail_gb, disk_pct,
         active_ws, active_agents, sandbox_running, sandbox_queued,
         pg_active_conns, pg_total_conns, pg_db_size_mb
       ) VALUES (
         $1,$2,$3,$4,$5,
         $6,$7,$8,$9,$10,
         $11,$12,$13,
         $14,$15,
         $16,$17,$18,$19,
         $20,$21,$22,$23,
         $24,$25,$26
       )`,
      [
        p.sampledAt,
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
    return p
  }

  private async readPgRuntimeStats(): Promise<{
    activeConns: number
    totalConns: number
    dbSizeMb: number
  }> {
    try {
      const { rows } = await this.pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE state = 'active')::int AS active_conns,
          COUNT(*)::int AS total_conns,
          ROUND((pg_database_size(current_database())::numeric / (1024 * 1024)), 2)::float8 AS db_size_mb
        FROM pg_stat_activity
        WHERE datname = current_database()
      `)
      const r = rows[0] ?? {}
      return {
        activeConns: Number(r.active_conns ?? 0),
        totalConns: Number(r.total_conns ?? 0),
        dbSizeMb: round2(Number(r.db_size_mb ?? 0)),
      }
    } catch {
      return { activeConns: 0, totalConns: 0, dbSizeMb: 0 }
    }
  }

  private async readTableCounts(): Promise<ServerMetricsReport['tables']> {
    try {
      const { rows } = await this.pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users) AS users_cnt,
          (SELECT COUNT(*)::int FROM session_meta) AS sessions_cnt,
          (SELECT COUNT(*)::bigint FROM session_events) AS events_cnt,
          (SELECT COUNT(*)::bigint FROM usage_logs) AS usage_cnt,
          (SELECT COUNT(*)::bigint FROM audit_logs) AS audit_cnt,
          (SELECT COUNT(*)::int FROM audit_logs WHERE created_at >= NOW() - INTERVAL '5 minutes') AS audit_5m,
          (SELECT COUNT(*)::int FROM provider_keys) AS keys_cnt,
          (SELECT COUNT(*)::bigint FROM server_metrics_samples) AS samples_cnt
      `)
      const r = rows[0] ?? {}
      return {
        users: Number(r.users_cnt ?? 0),
        sessions: Number(r.sessions_cnt ?? 0),
        sessionEvents: Number(r.events_cnt ?? 0),
        usageLogs: Number(r.usage_cnt ?? 0),
        auditLogs: Number(r.audit_cnt ?? 0),
        auditLast5m: Number(r.audit_5m ?? 0),
        providerKeys: Number(r.keys_cnt ?? 0),
        metricsSamples: Number(r.samples_cnt ?? 0),
      }
    } catch {
      return {
        users: 0,
        sessions: 0,
        sessionEvents: 0,
        usageLogs: 0,
        auditLogs: 0,
        auditLast5m: 0,
        providerKeys: 0,
        metricsSamples: 0,
      }
    }
  }

  async getReport(range: MetricsTimeRange = '6h'): Promise<ServerMetricsReport> {
    const hours = RANGE_HOURS[range] ?? 6
    const [current, tables, histRes] = await Promise.all([
      this.collectPoint(false),
      this.readTableCounts(),
      this.pool.query(
        `SELECT
           sampled_at, host_cpu_pct, load_1m, load_5m, load_15m,
           mem_total_mb, mem_used_mb, mem_available_mb, mem_pct, swap_used_mb,
           node_rss_mb, node_heap_used_mb, node_heap_total_mb,
           event_loop_p50_ms, event_loop_p99_ms,
           disk_total_gb, disk_used_gb, disk_avail_gb, disk_pct,
           active_ws, active_agents, sandbox_running, sandbox_queued,
           pg_active_conns, pg_total_conns, pg_db_size_mb
         FROM server_metrics_samples
         WHERE sampled_at >= NOW() - ($1::int || ' hours')::interval
         ORDER BY sampled_at ASC`,
        [hours],
      ),
    ])

    const allPoints: ServerMetricsPoint[] = histRes.rows.map((r) => ({
      sampledAt: new Date(r.sampled_at as string | Date).toISOString(),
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

    // Always append live current sample if history is empty or older than 15s
    const lastHist = allPoints[allPoints.length - 1]
    if (!lastHist || Date.now() - Date.parse(lastHist.sampledAt) > 15_000) {
      allPoints.push(current)
    }

    // Compute exact window summary over all raw points BEFORE downsampling
    const n = allPoints.length || 1
    let cpuSum = 0
    let cpuPeak = 0
    let memSum = 0
    let memPeak = 0
    let rssPeak = 0
    let loopP99Peak = 0
    let agentsPeak = 0
    let wsPeak = 0
    for (const p of allPoints) {
      cpuSum += p.hostCpuPct
      if (p.hostCpuPct > cpuPeak) cpuPeak = p.hostCpuPct
      memSum += p.memPct
      if (p.memPct > memPeak) memPeak = p.memPct
      if (p.nodeRssMb > rssPeak) rssPeak = p.nodeRssMb
      if (p.eventLoopP99Ms > loopP99Peak) loopP99Peak = p.eventLoopP99Ms
      if (p.activeAgents > agentsPeak) agentsPeak = p.activeAgents
      if (p.activeWs > wsPeak) wsPeak = p.activeWs
    }

    // Downsample to <= 240 points preserving peaks for clean SVG rendering
    const MAX_POINTS = 240
    let history = allPoints
    if (allPoints.length > MAX_POINTS) {
      const step = allPoints.length / MAX_POINTS
      const reduced: ServerMetricsPoint[] = []
      for (let i = 0; i < MAX_POINTS; i++) {
        const start = Math.floor(i * step)
        const end = Math.min(allPoints.length, Math.floor((i + 1) * step))
        const slice = allPoints.slice(start, Math.max(start + 1, end))
        const last = slice[slice.length - 1]!
        reduced.push({
          ...last,
          hostCpuPct: round1(Math.max(...slice.map((x) => x.hostCpuPct))),
          memPct: round1(Math.max(...slice.map((x) => x.memPct))),
          nodeRssMb: round1(Math.max(...slice.map((x) => x.nodeRssMb))),
          eventLoopP99Ms: round2(Math.max(...slice.map((x) => x.eventLoopP99Ms))),
          activeAgents: Math.max(...slice.map((x) => x.activeAgents)),
          activeWs: Math.max(...slice.map((x) => x.activeWs)),
          sandboxRunning: Math.max(...slice.map((x) => x.sandboxRunning)),
        })
      }
      history = reduced
    }

    const alerts: TelemetryAlert[] = []
    if (current.hostCpuPct >= 85) {
      alerts.push({
        severity: 'critical',
        code: 'HIGH_CPU',
        title: `CPU 负载过高 (${current.hostCpuPct}%)`,
        detail: `1 分钟负载 ${current.load1m}（总核心 ${os.cpus().length}），建议降低沙箱并发上限或升级机器规格。`,
      })
    } else if (current.hostCpuPct >= 70) {
      alerts.push({
        severity: 'warn',
        code: 'ELEVATED_CPU',
        title: `CPU 使用率偏高 (${current.hostCpuPct}%)`,
        detail: `当前负载 ${current.load1m} / ${current.load5m} / ${current.load15m}。`,
      })
    }
    if (current.memPct >= 85) {
      alerts.push({
        severity: 'critical',
        code: 'HIGH_MEM',
        title: `整机内存告急 (${current.memPct}%)`,
        detail: `已用 ${current.memUsedMb} MB / ${current.memTotalMb} MB（Node RSS ${current.nodeRssMb} MB），存在 OOM 风险。`,
      })
    } else if (current.memPct >= 75) {
      alerts.push({
        severity: 'warn',
        code: 'ELEVATED_MEM',
        title: `整机内存水位偏高 (${current.memPct}%)`,
        detail: `可用内存仅剩 ${current.memAvailableMb} MB（Node RSS ${current.nodeRssMb} MB）。`,
      })
    }
    if (current.diskPct >= 85) {
      alerts.push({
        severity: 'critical',
        code: 'HIGH_DISK',
        title: `磁盘空间不足 (${current.diskPct}%)`,
        detail: `数据盘剩余 ${current.diskAvailGb} GB / ${current.diskTotalGb} GB，请清理用户工作区或扩容磁盘。`,
      })
    }
    if (current.eventLoopP99Ms >= 150) {
      alerts.push({
        severity: 'warn',
        code: 'EVENT_LOOP_LAG',
        title: `Node.js 事件循环卡顿 (p99 ${current.eventLoopP99Ms}ms)`,
        detail: `主线程存在同步阻塞或高并发压力，可能影响 WebSocket 流式推送手感。`,
      })
    }
    if (tables.auditLast5m >= 250) {
      alerts.push({
        severity: 'warn',
        code: 'AUDIT_STORM',
        title: `近 5 分钟审计日志写入异常高频 (${tables.auditLast5m} 条)`,
        detail: `请检查「审计日志」Tab 是否存在客户端异常轮询或恶意爆破。`,
      })
    }

    const cpus = os.cpus()
    return {
      range,
      host: {
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        arch: os.arch(),
        cpuModel: cpus[0]?.model ?? 'unknown',
        cpuCores: cpus.length,
        hostUptimeSec: Math.round(os.uptime()),
        processUptimeSec: Math.round(process.uptime()),
        nodeVersion: process.version,
        dshHome: this.opts.dshHome,
        usersRoot: this.opts.usersRoot,
      },
      current,
      tables,
      alerts,
      summary: {
        sampleCount: allPoints.length,
        cpuAvg: round1(cpuSum / n),
        cpuPeak: round1(cpuPeak),
        memAvgPct: round1(memSum / n),
        memPeakPct: round1(memPeak),
        rssPeakMb: round1(rssPeak),
        loopP99PeakMs: round2(loopP99Peak),
        agentsPeak,
        wsPeak,
      },
      history,
    }
  }
}
