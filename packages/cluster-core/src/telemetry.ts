import fs from 'node:fs/promises'
import os from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type pg from 'pg'
import {
  PgClusterRepository,
  type ClusterNodeRole,
  type ClusterNodeStatus,
  type NodeMetricsSampleInput,
  type NodeTier,
  type TenancyMode,
} from '@dsh-server/storage-pg'
import { logWarn } from './logger.js'
import type { LiveNodeHeartbeat, RedisClusterBus } from './redis-bus.js'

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

/** Parse Linux cgroup v2 `/sys/fs/cgroup/cpu.stat` `usage_usec` counter. */
export function parseCgroupV2CpuStatUsageUsec(raw: string): number | null {
  const m = /^usage_usec\s+(\d+)/m.exec(raw)
  if (!m) return null
  const v = Number(m[1])
  return Number.isFinite(v) && v >= 0 ? v : null
}

/** Count logical CPUs listed in a Linux cpuset range spec (e.g. `0,4` -> 2, `1-3,5-7` -> 6). */
export function countCpusetSpec(spec: string): number | null {
  const trimmed = spec.trim()
  if (!trimmed) return null
  const seen = new Set<number>()
  for (const part of trimmed.split(',')) {
    const seg = part.trim()
    if (!seg) continue
    const range = /^(\d+)-(\d+)$/.exec(seg)
    if (range) {
      const a = Number(range[1])
      const b = Number(range[2])
      if (!Number.isInteger(a) || !Number.isInteger(b) || b < a || b - a > 1024) return null
      for (let i = a; i <= b; i++) seen.add(i)
    } else if (/^\d+$/.test(seg)) {
      seen.add(Number(seg))
    } else {
      return null
    }
  }
  return seen.size > 0 ? seen.size : null
}

/**
 * Compute effective CPU core allowance for a Linux cgroup v2 container from `cpu.max` + `cpuset.cpus.effective`.
 * Example: `cpu.max = "120000 100000"` + `cpuset = "0,4"` -> `min(1.2, 2) = 1.2`.
 */
export function parseCgroupV2EffectiveCpus(
  cpuMaxRaw: string | null,
  cpusetRaw: string | null,
  fallbackCores: number,
): number {
  const hostFallback = Number.isFinite(fallbackCores) && fallbackCores > 0 ? fallbackCores : 1
  let effective = hostFallback

  if (cpusetRaw) {
    const cpusetCount = countCpusetSpec(cpusetRaw)
    if (cpusetCount && cpusetCount > 0) {
      effective = Math.min(effective, cpusetCount)
    }
  }

  if (cpuMaxRaw) {
    const parts = cpuMaxRaw.trim().split(/\s+/)
    if (parts.length >= 2 && parts[0] !== 'max') {
      const quota = Number(parts[0])
      const period = Number(parts[1])
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        effective = Math.min(effective, quota / period)
      }
    }
  }

  return Math.max(0.05, round2(effective))
}

/** Parse unified cgroup v2 relative path (`0::<relPath>`) from `/proc/self/cgroup`. */
export function parseProcSelfCgroupV2Path(raw: string): string | null {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('0::')) continue
    const rel = trimmed.slice(3).trim()
    if (!rel || !rel.startsWith('/')) return '/'
    // Reject path traversal segments
    if (rel.split('/').some((seg) => seg === '..')) return null
    return rel
  }
  return null
}

/**
 * Determine whether the current process is inside a dedicated container cgroup (private or host cgroupns)
 * and return the exact cgroup v2 directory to read (`cpu.stat`, `cpu.max`, `cpuset.cpus.effective`).
 * Returns `null` on bare-metal/VM non-container Linux hosts so `ClusterNodeReporter` falls back to
 * `process.cpuUsage()` instead of leaking the shared host root cgroup CPU (P1-5).
 */
async function resolveContainerCgroupV2Dir(): Promise<string | null> {
  const [procCgroup, hasDockerEnv, hasContainerEnv] = await Promise.all([
    fs.readFile('/proc/self/cgroup', 'utf8').catch(() => null),
    fs
      .access('/.dockerenv')
      .then(() => true)
      .catch(() => false),
    fs
      .access('/run/.containerenv')
      .then(() => true)
      .catch(() => false),
  ])
  if (!procCgroup) return null
  const rel = parseProcSelfCgroupV2Path(procCgroup)
  if (!rel) return null

  const looksLikeContainerCgroup =
    hasDockerEnv ||
    hasContainerEnv ||
    /(?:^|\/)(?:docker[-/]|containerd|kubepods|libpod|crio|dsh-protected\.slice|dsh-elastic\.slice)/.test(rel)
  if (!looksLikeContainerCgroup) return null

  // Under Docker `cgroupns=private`, rel is `/` (or `/daemon` after `CgroupV2ExecManager` moves
  // the daemon PID into a leaf sub-cgroup so `exec/*` children can enable `subtree_control`).
  // In both cases `/sys/fs/cgroup` IS the container's own cgroup root summing daemon + exec/*.
  // Under Docker `cgroupns=host`, rel is e.g. `/dsh-protected.slice/docker-<id>.scope` -> `/sys/fs/cgroup${rel}`.
  const isPrivateSubtreeDaemon =
    (hasDockerEnv || hasContainerEnv) && (rel === '/' || rel === '/daemon' || rel.startsWith('/daemon/'))
  const targetDir = isPrivateSubtreeDaemon ? '/sys/fs/cgroup' : `/sys/fs/cgroup${rel}`
  try {
    await fs.access(`${targetDir}/cpu.stat`)
    return targetDir
  } catch {
    return null
  }
}

async function readCgroupV2CpuUsageUsec(cgroupDir: string | null): Promise<number | null> {
  if (!cgroupDir) return null
  try {
    const raw = await fs.readFile(`${cgroupDir}/cpu.stat`, 'utf8')
    return parseCgroupV2CpuStatUsageUsec(raw)
  } catch {
    return null
  }
}

async function readCgroupV2EffectiveCpus(cgroupDir: string | null, fallbackCores: number): Promise<number> {
  if (!cgroupDir) return Number.isFinite(fallbackCores) && fallbackCores > 0 ? fallbackCores : 1
  const [cpuMaxRaw, cpusetEffRaw, cpusetRaw] = await Promise.all([
    fs.readFile(`${cgroupDir}/cpu.max`, 'utf8').catch(() => null),
    fs.readFile(`${cgroupDir}/cpuset.cpus.effective`, 'utf8').catch(() => null),
    fs.readFile(`${cgroupDir}/cpuset.cpus`, 'utf8').catch(() => null),
  ])
  return parseCgroupV2EffectiveCpus(cpuMaxRaw, cpusetEffRaw?.trim() ? cpusetEffRaw : cpusetRaw, fallbackCores)
}

async function readCgroupV2MemoryLimitMb(cgroupDir: string | null, hostTotalMb: number): Promise<number | undefined> {
  if (!cgroupDir) return undefined
  try {
    const raw = (await fs.readFile(`${cgroupDir}/memory.max`, 'utf8')).trim()
    if (!raw || raw === 'max') return undefined
    const bytes = Number(raw)
    if (!Number.isFinite(bytes) || bytes <= 0) return undefined
    const mb = round1(bytes / (1024 * 1024))
    // Ignore absurdly large kernel defaults exceeding host RAM
    if (hostTotalMb > 0 && mb > hostTotalMb * 1.05) return undefined
    return mb
  } catch {
    return undefined
  }
}

/**
 * Compute cgroup v2 working-set memory bytes matching `docker stats` / Kubernetes cAdvisor:
 * `max(0, memory.current - inactive_file)` so reclaimable kernel page cache (e.g. NFS reads)
 * does not falsely inflate container RAM % toward 100%.
 */
export function parseCgroupV2WorkingSetBytes(currentRaw: string, statRaw: string | null): number | undefined {
  const trimmed = currentRaw.trim()
  if (!trimmed) return undefined
  const current = Number(trimmed)
  if (!Number.isFinite(current) || current < 0) return undefined
  let inactiveFile = 0
  if (statRaw) {
    const m = /^inactive_file\s+(\d+)/m.exec(statRaw)
    if (m) {
      const parsed = Number(m[1])
      if (Number.isFinite(parsed) && parsed > 0) inactiveFile = parsed
    }
  }
  return Math.max(0, current - inactiveFile)
}

/** Read cgroup v2 container working-set memory (`memory.current - inactive_file`), including all child `bwrap` processes. */
async function readCgroupV2MemoryCurrentMb(cgroupDir: string | null): Promise<number | undefined> {
  if (!cgroupDir) return undefined
  try {
    const [currentRaw, statRaw] = await Promise.all([
      fs.readFile(`${cgroupDir}/memory.current`, 'utf8'),
      fs.readFile(`${cgroupDir}/memory.stat`, 'utf8').catch(() => null),
    ])
    const bytes = parseCgroupV2WorkingSetBytes(currentRaw, statRaw)
    if (bytes === undefined) return undefined
    return round1(bytes / (1024 * 1024))
  } catch {
    return undefined
  }
}

let cachedCgroupDirPromise: Promise<string | null> | null = null

function getCachedContainerCgroupV2Dir(): Promise<string | null> {
  if (!cachedCgroupDirPromise) {
    cachedCgroupDirPromise = resolveContainerCgroupV2Dir()
  }
  return cachedCgroupDirPromise
}

/** Detect this container's cgroup v2 memory limit in MiB (returns undefined outside a memory-limited container). */
export async function detectContainerMemoryLimitMb(): Promise<number | undefined> {
  const dir = await getCachedContainerCgroupV2Dir()
  const hostTotalMb = Math.round((os.totalmem() / (1024 * 1024)) * 10) / 10
  return readCgroupV2MemoryLimitMb(dir, hostTotalMb)
}

/** Read this container's live cgroup v2 working-set memory (`memory.current - inactive_file`) in MiB. */
export async function detectContainerMemoryWorkingSetMb(): Promise<number | undefined> {
  const dir = await getCachedContainerCgroupV2Dir()
  return readCgroupV2MemoryCurrentMb(dir)
}

async function readProcStatTicks(): Promise<CpuTicks | null> {
  try {
    const raw = await fs.readFile('/proc/stat', 'utf8')
    const line = raw.split('\n')[0] ?? ''
    if (!line.startsWith('cpu ')) return null
    const nums = line
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((s) => Number(s) || 0)
    const idle = (nums[3] ?? 0) + (nums[4] ?? 0)
    const total = nums.reduce((acc, v) => acc + v, 0)
    return { idle, total }
  } catch {
    return null
  }
}

async function readMemInfo(): Promise<{ totalMb: number; usedMb: number; availMb: number; pct: number; swapUsedMb: number }> {
  try {
    const raw = await fs.readFile('/proc/meminfo', 'utf8')
    const kv: Record<string, number> = {}
    for (const line of raw.split('\n')) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line)
      if (m) kv[m[1]!] = Number(m[2])
    }
    const totalKb = kv.MemTotal ?? Math.round(os.totalmem() / 1024)
    const availKb = kv.MemAvailable ?? kv.MemFree ?? Math.round(os.freemem() / 1024)
    const usedKb = Math.max(0, totalKb - availKb)
    const swapUsedKb = Math.max(0, (kv.SwapTotal ?? 0) - (kv.SwapFree ?? 0))
    return {
      totalMb: round1(totalKb / 1024),
      usedMb: round1(usedKb / 1024),
      availMb: round1(availKb / 1024),
      pct: totalKb > 0 ? round1((usedKb / totalKb) * 100) : 0,
      swapUsedMb: round1(swapUsedKb / 1024),
    }
  } catch {
    const totalMb = round1(os.totalmem() / (1024 * 1024))
    const availMb = round1(os.freemem() / (1024 * 1024))
    const usedMb = round1(Math.max(0, totalMb - availMb))
    return { totalMb, usedMb, availMb, pct: totalMb > 0 ? round1((usedMb / totalMb) * 100) : 0, swapUsedMb: 0 }
  }
}

async function readDisk(targetPath: string): Promise<{ totalGb: number; usedGb: number; availGb: number; pct: number }> {
  try {
    const st = await fs.statfs(targetPath)
    const bsize = Number(st.bsize || 4096)
    const total = Number(st.blocks) * bsize
    const avail = Number(st.bavail) * bsize
    const free = Number(st.bfree) * bsize
    const used = Math.max(0, total - free)
    const gb = 1024 * 1024 * 1024
    return {
      totalGb: round2(total / gb),
      usedGb: round2(used / gb),
      availGb: round2(avail / gb),
      pct: total > 0 ? round1((used / total) * 100) : 0,
    }
  } catch {
    return { totalGb: 0, usedGb: 0, availGb: 0, pct: 0 }
  }
}

export interface NodeLiveCounts {
  activeUsers?: number
  activeWs?: number
  activeAgents?: number
  activeSandboxes?: number
  sandboxQueued?: number
  metadata?: Record<string, unknown>
}

export interface ClusterNodeReporterOptions {
  nodeId: string
  nodeRole: ClusterNodeRole
  endpointUrl: string
  tenancyMode?: TenancyMode
  tier?: NodeTier
  version?: string
  dataDir?: string
  bus?: RedisClusterBus | null
  pool?: pg.Pool | null
  getLiveCounts: () => NodeLiveCounts
  getStatus?: () => ClusterNodeStatus
  heartbeatIntervalMs?: number
  metricsIntervalMs?: number
  /** Optional callback run after each periodic/manual metrics sample (e.g. Control Plane persisting Redis-only remote nodes). */
  onMetricsSampled?: (info: { manual: boolean }) => Promise<void> | void
}

/**
 * Unified telemetry & heartbeat reporter mounted by EVERY node in the cluster
 * (`gateway`, `worker-1`, `worker-2`, `sandbox-1`, `control-plane`).
 *
 * - Publishes live node heartbeats to Redis every 5s (fast failover detection)
 * - Syncs `cluster_nodes` and inserts 7-day time-series points into PostgreSQL
 *   `server_metrics_samples` tagged with `(node_id, node_role)` every 30s.
 */
export class ClusterNodeReporter {
  private readonly hist = monitorEventLoopDelay({ resolution: 20 })
  private readonly startedAt = new Date().toISOString()
  private readonly clusterRepo: PgClusterRepository | null
  private prevTicks: CpuTicks | null = null
  private lastCpuPct = 0
  private prevContainerUsageUsec: number | null = null
  private prevProcCpuUsage: NodeJS.CpuUsage | null = null
  private prevContainerWallNs: bigint | null = null
  private lastContainerCpuPct = 0
  private lastContainerCpuCores = 0
  private lastContainerCpuLimitCores: number | undefined = undefined
  private hbTimer: NodeJS.Timeout | null = null
  private metricsTimer: NodeJS.Timeout | null = null
  private latestSample: NodeMetricsSampleInput | null = null

  constructor(private readonly opts: ClusterNodeReporterOptions) {
    this.clusterRepo = opts.pool ? new PgClusterRepository(opts.pool) : null
    this.hist.enable()
  }

  get currentSample(): NodeMetricsSampleInput | null {
    return this.latestSample
  }

  private resolvedCgroupDir: string | null | undefined = undefined

  private async sampleContainerCpu(fallbackCores: number): Promise<{ pct: number; cores: number; limitCores?: number }> {
    const nowNs = process.hrtime.bigint()
    if (this.resolvedCgroupDir === undefined) {
      this.resolvedCgroupDir = await resolveContainerCgroupV2Dir()
    }
    const [cgUsec, effectiveCpus] = await Promise.all([
      readCgroupV2CpuUsageUsec(this.resolvedCgroupDir),
      readCgroupV2EffectiveCpus(this.resolvedCgroupDir, fallbackCores),
    ])
    if (this.resolvedCgroupDir) {
      this.lastContainerCpuLimitCores = effectiveCpus
    }

    if (cgUsec !== null) {
      if (this.prevContainerUsageUsec !== null && this.prevContainerWallNs !== null) {
        const wallUsec = Number(nowNs - this.prevContainerWallNs) / 1_000
        if (wallUsec >= 500_000) {
          const deltaUsec = Math.max(0, cgUsec - this.prevContainerUsageUsec)
          const coresUsed = round2(deltaUsec / wallUsec)
          const pct = round1(Math.max(0, Math.min(100, (deltaUsec / (wallUsec * effectiveCpus)) * 100)))
          this.lastContainerCpuCores = coresUsed
          this.lastContainerCpuPct = pct
          this.prevContainerUsageUsec = cgUsec
          this.prevContainerWallNs = nowNs
        }
      } else {
        this.prevContainerUsageUsec = cgUsec
        this.prevContainerWallNs = nowNs
      }
      return { pct: this.lastContainerCpuPct, cores: this.lastContainerCpuCores, limitCores: this.lastContainerCpuLimitCores }
    }

    // Fallback for non-cgroup2 hosts (macOS / dev): use process.cpuUsage()
    const procNow = process.cpuUsage()
    if (this.prevProcCpuUsage !== null && this.prevContainerWallNs !== null) {
      const wallUsec = Number(nowNs - this.prevContainerWallNs) / 1_000
      if (wallUsec >= 500_000) {
        const deltaUsec = Math.max(
          0,
          procNow.user - this.prevProcCpuUsage.user + (procNow.system - this.prevProcCpuUsage.system),
        )
        const coresUsed = round2(deltaUsec / wallUsec)
        const pct = round1(Math.max(0, Math.min(100, (deltaUsec / (wallUsec * effectiveCpus)) * 100)))
        this.lastContainerCpuCores = coresUsed
        this.lastContainerCpuPct = pct
        this.prevProcCpuUsage = procNow
        this.prevContainerWallNs = nowNs
      }
    } else {
      this.prevProcCpuUsage = procNow
      this.prevContainerWallNs = nowNs
    }
    return { pct: this.lastContainerCpuPct, cores: this.lastContainerCpuCores, limitCores: this.lastContainerCpuLimitCores }
  }

  async start(): Promise<void> {
    this.prevTicks = await readProcStatTicks()
    await this.sampleContainerCpu(os.cpus().length || 1)
    await this.pushHeartbeat()
    await this.sampleAndPersistMetrics()

    const hbMs = this.opts.heartbeatIntervalMs ?? 5_000
    this.hbTimer = setInterval(() => {
      void this.pushHeartbeat().catch((err) => logWarn('telemetry', `pushHeartbeat failed on ${this.opts.nodeId}`, err))
    }, hbMs)
    this.hbTimer.unref()

    const metMs = this.opts.metricsIntervalMs ?? 30_000
    this.metricsTimer = setInterval(() => {
      void this.sampleAndPersistMetrics().catch((err) =>
        logWarn('telemetry', `sampleAndPersistMetrics failed on ${this.opts.nodeId}`, err),
      )
    }, metMs)
    this.metricsTimer.unref()
  }

  async stop(): Promise<void> {
    if (this.hbTimer) clearInterval(this.hbTimer)
    if (this.metricsTimer) clearInterval(this.metricsTimer)
    this.hbTimer = null
    this.metricsTimer = null
    this.hist.disable()

    if (this.opts.bus) {
      await this.opts.bus
        .removeNode(this.opts.nodeId)
        .catch((err) => logWarn('telemetry', `removeNode failed on stop for ${this.opts.nodeId}`, err))
    }
    if (this.clusterRepo) {
      await this.clusterRepo
        .setNodeStatus(this.opts.nodeId, 'offline')
        .catch((err) => logWarn('telemetry', `setNodeStatus(offline) failed on stop for ${this.opts.nodeId}`, err))
    }
  }

  async collectSample(resetHistogram = false): Promise<NodeMetricsSampleInput> {
    const [curTicks, mem, disk, pgStats] = await Promise.all([
      readProcStatTicks(),
      readMemInfo(),
      readDisk(this.opts.dataDir ?? process.cwd()),
      this.readPgStats(),
    ])

    let hostCpuPct = this.lastCpuPct
    if (curTicks && this.prevTicks) {
      const dTotal = curTicks.total - this.prevTicks.total
      const dIdle = curTicks.idle - this.prevTicks.idle
      if (dTotal >= 50) {
        hostCpuPct = round1(Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)))
        this.lastCpuPct = hostCpuPct
        if (resetHistogram) this.prevTicks = curTicks
      }
    } else if (curTicks) {
      this.prevTicks = curTicks
    }

    const load = os.loadavg()
    const nodeMem = process.memoryUsage()
    const p50 = round2(this.hist.percentile(50) / 1e6)
    const p99 = round2(this.hist.percentile(99) / 1e6)
    if (resetHistogram) this.hist.reset()

    const counts = this.opts.getLiveCounts()
    const sample: NodeMetricsSampleInput = {
      nodeId: this.opts.nodeId,
      nodeRole: this.opts.nodeRole,
      hostCpuPct,
      load1m: round2(load[0] ?? 0),
      load5m: round2(load[1] ?? 0),
      load15m: round2(load[2] ?? 0),
      memTotalMb: mem.totalMb,
      memUsedMb: mem.usedMb,
      memAvailableMb: mem.availMb,
      memPct: mem.pct,
      swapUsedMb: mem.swapUsedMb,
      nodeRssMb: round1(nodeMem.rss / (1024 * 1024)),
      nodeHeapUsedMb: round1(nodeMem.heapUsed / (1024 * 1024)),
      nodeHeapTotalMb: round1(nodeMem.heapTotal / (1024 * 1024)),
      eventLoopP50Ms: Number.isFinite(p50) ? p50 : 0,
      eventLoopP99Ms: Number.isFinite(p99) ? p99 : 0,
      diskTotalGb: disk.totalGb,
      diskUsedGb: disk.usedGb,
      diskAvailGb: disk.availGb,
      diskPct: disk.pct,
      activeUsers: counts.activeUsers ?? 0,
      activeWs: counts.activeWs ?? 0,
      activeAgents: counts.activeAgents ?? 0,
      sandboxRunning: counts.activeSandboxes ?? 0,
      sandboxQueued: counts.sandboxQueued ?? 0,
      pgActiveConns: pgStats.active,
      pgTotalConns: pgStats.total,
      pgDbSizeMb: pgStats.dbSizeMb,
    }
    this.latestSample = sample
    return sample
  }

  async pushHeartbeat(): Promise<LiveNodeHeartbeat> {
    const cpuCores = os.cpus().length || 1
    const [sample, containerCpu] = await Promise.all([
      this.collectSample(false),
      this.sampleContainerCpu(cpuCores),
    ])
    const [containerMemLimitMb, containerMemUsedMb] = await Promise.all([
      readCgroupV2MemoryLimitMb(this.resolvedCgroupDir ?? null, sample.memTotalMb),
      readCgroupV2MemoryCurrentMb(this.resolvedCgroupDir ?? null),
    ])
    const counts = this.opts.getLiveCounts()
    const status = this.opts.getStatus ? this.opts.getStatus() : 'online'
    const hb: LiveNodeHeartbeat = {
      nodeId: this.opts.nodeId,
      nodeRole: this.opts.nodeRole,
      tenancyMode: this.opts.tenancyMode ?? 'multi',
      tier: this.opts.tier ?? 'shared',
      ...(counts.metadata && (counts.metadata.sandboxProfile === 'light' || counts.metadata.sandboxProfile === 'heavy')
        ? { sandboxProfile: counts.metadata.sandboxProfile }
        : {}),
      endpointUrl: this.opts.endpointUrl,
      hostname: os.hostname(),
      status,
      cpuCores,
      cpuPct: sample.hostCpuPct,
      containerCpuPct: containerCpu.pct,
      containerCpuCores: containerCpu.cores,
      ...(containerCpu.limitCores !== undefined ? { containerCpuLimitCores: containerCpu.limitCores } : {}),
      load1m: sample.load1m,
      memTotalMb: sample.memTotalMb,
      memUsedMb: sample.memUsedMb,
      memPct: sample.memPct,
      ...(containerMemLimitMb !== undefined ? { containerMemLimitMb } : {}),
      ...(containerMemUsedMb !== undefined ? { containerMemUsedMb } : {}),
      nodeRssMb: sample.nodeRssMb,
      eventLoopP99Ms: sample.eventLoopP99Ms,
      activeUsers: sample.activeUsers,
      activeWs: sample.activeWs,
      activeAgents: sample.activeAgents,
      activeSandboxes: sample.sandboxRunning,
      sandboxQueued: sample.sandboxQueued,
      version: this.opts.version ?? '2.0.0',
      startedAt: this.startedAt,
      updatedAt: new Date().toISOString(),
      metadata: {
        ...(counts.metadata ?? {}),
        pgMetricsPersisted: Boolean(this.clusterRepo),
      },
    }

    const ops: Promise<unknown>[] = []
    if (this.opts.bus) {
      ops.push(this.opts.bus.publishHeartbeat(hb, 25))
    }
    if (this.clusterRepo) {
      ops.push(
        this.clusterRepo.upsertNodeHeartbeat({
          nodeId: hb.nodeId,
          nodeRole: hb.nodeRole,
          tenancyMode: hb.tenancyMode,
          tier: hb.tier,
          endpointUrl: hb.endpointUrl,
          hostname: hb.hostname,
          cpuCores: hb.cpuCores,
          memTotalMb: hb.memTotalMb,
          status: hb.status,
          activeUsers: hb.activeUsers,
          activeWs: hb.activeWs,
          activeAgents: hb.activeAgents,
          activeSandboxes: hb.activeSandboxes,
          version: hb.version,
          metadata: hb.metadata,
        }),
      )
    }
    await Promise.allSettled(ops)
    return hb
  }

  async sampleAndPersistMetrics(opts?: { manual?: boolean }): Promise<NodeMetricsSampleInput> {
    const sample = await this.collectSample(true)
    if (this.clusterRepo) {
      await this.clusterRepo.insertMetricsSample(sample)
    }
    if (this.opts.onMetricsSampled) {
      try {
        await this.opts.onMetricsSampled({ manual: Boolean(opts?.manual) })
      } catch (err) {
        logWarn('telemetry', `onMetricsSampled hook failed on node=${this.opts.nodeId}`, err)
      }
    }
    return sample
  }

  private async readPgStats(): Promise<{ active: number; total: number; dbSizeMb: number }> {
    if (!this.opts.pool) return { active: 0, total: 0, dbSizeMb: 0 }
    try {
      const { rows } = await this.opts.pool.query<{
        active_conns: number
        total_conns: number
        db_size_mb: number
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE state = 'active')::int AS active_conns,
           COUNT(*)::int AS total_conns,
           ROUND((pg_database_size(current_database())::numeric / (1024 * 1024)), 2)::float8 AS db_size_mb
         FROM pg_stat_activity
         WHERE datname = current_database()`,
      )
      return {
        active: Number(rows[0]?.active_conns ?? 0),
        total: Number(rows[0]?.total_conns ?? 0),
        dbSizeMb: Number(rows[0]?.db_size_mb ?? 0),
      }
    } catch {
      return { active: 0, total: 0, dbSizeMb: 0 }
    }
  }
}
