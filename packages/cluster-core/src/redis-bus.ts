import { Redis } from 'ioredis'
import type { ClusterNodeRole, ClusterNodeStatus, NodeTier, TenancyMode } from '@dsh-server/storage-pg'
import { logWarn } from './logger.js'
import { readNodeSandboxProfile, type SandboxExecClass, type SandboxProfile } from './sandbox-profile.js'

export interface LiveNodeHeartbeat {
  nodeId: string
  nodeRole: ClusterNodeRole
  tenancyMode: TenancyMode
  tier: NodeTier
  sandboxProfile?: SandboxProfile
  endpointUrl: string
  hostname: string
  status: ClusterNodeStatus
  cpuCores: number
  cpuPct: number
  containerCpuPct?: number
  containerCpuCores?: number
  containerCpuLimitCores?: number
  load1m: number
  memTotalMb: number
  memUsedMb: number
  memPct: number
  containerMemLimitMb?: number
  containerMemUsedMb?: number
  nodeRssMb: number
  eventLoopP99Ms: number
  activeUsers: number
  activeWs: number
  activeAgents: number
  activeSandboxes: number
  sandboxQueued: number
  version: string
  startedAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export interface StickyUserRoute {
  userId: string
  username?: string
  nodeId: string
  endpointUrl: string
  tier: NodeTier
  boundAt: string
  lastSeenAt: string
}

export interface LiveSandboxExecRecord {
  execId: string
  sandboxNodeId: string
  sandboxEndpoint: string
  sandboxProfile?: SandboxProfile
  execClass?: 'fast' | 'batch' | 'background'
  userId: string
  username?: string
  sessionId?: string
  cwd: string
  mode: 'read-only' | 'workspace-write'
  command: string
  pid?: number
  status: 'queued' | 'running' | 'completed' | 'exited_nonzero' | 'killed' | 'failed'
  startedAt: string
  updatedAt: string
  durationMs?: number
  exitCode?: number | null
  errorMessage?: string
}

export interface PickSandboxCandidatesOptions {
  profile?: SandboxProfile
  execClass?: SandboxExecClass
  excludeNodeId?: string
  allowLightFallbackToHeavy?: boolean
  maxCandidates?: number
}

export interface SandboxPoolTierSummary {
  profile: SandboxProfile
  onlineNodes: number
  running: number
  capacity: number
  queued: number
  maxQueued: number
  queueWaitP95Ms: number
  totalAdmitted: number
  totalQueued: number
  totalTimedOut: number
  totalRejectedFull: number
  /** HTTP 429 rejections from Gate 2/3 container working-set pressure guards (memory/pids/CPU PSI). */
  totalRejectedPressure: number
  totalCompleted: number
  totalExitedNonZero: number
  totalInfraFailed: number
  /** Genuine execution/container/bwrap/OOM failures strictly excluding queue timeouts & 429 rejections (INV-S4). */
  totalExecInfraFailed: number
}

export interface SandboxExecClassSummary {
  execClass: 'fast' | 'batch' | 'background'
  running: number
  capacity: number
  queued: number
  maxQueued: number
  queueWaitP95Ms: number
  totalAdmitted: number
  totalTimedOut: number
  totalRejectedFull: number
}

export interface SandboxPoolsSummary {
  light: SandboxPoolTierSummary
  heavy: SandboxPoolTierSummary
  unified: SandboxPoolTierSummary
  execClasses: {
    fast: SandboxExecClassSummary
    batch: SandboxExecClassSummary
    background: SandboxExecClassSummary
  }
  totalNodes: number
  totalRunning: number
  totalCapacity: number
  totalQueued: number
  totalMaxQueued: number
  totalTimedOut: number
  totalRejectedFull: number
  totalRejectedPressure: number
  totalCompleted: number
  totalExitedNonZero: number
  totalInfraFailed: number
  totalExecInfraFailed: number
}

export function summarizeSandboxPools(nodes: readonly LiveNodeHeartbeat[]): SandboxPoolsSummary {
  const emptyTier = (profile: SandboxProfile): SandboxPoolTierSummary => ({
    profile,
    onlineNodes: 0,
    running: 0,
    capacity: 0,
    queued: 0,
    maxQueued: 0,
    queueWaitP95Ms: 0,
    totalAdmitted: 0,
    totalQueued: 0,
    totalTimedOut: 0,
    totalRejectedFull: 0,
    totalRejectedPressure: 0,
    totalCompleted: 0,
    totalExitedNonZero: 0,
    totalInfraFailed: 0,
    totalExecInfraFailed: 0,
  })
  const emptyExecClass = (execClass: 'fast' | 'batch' | 'background'): SandboxExecClassSummary => ({
    execClass,
    running: 0,
    capacity: 0,
    queued: 0,
    maxQueued: 0,
    queueWaitP95Ms: 0,
    totalAdmitted: 0,
    totalTimedOut: 0,
    totalRejectedFull: 0,
  })
  const light = emptyTier('light')
  const heavy = emptyTier('heavy')
  const unified = emptyTier('unified')
  const execClasses = {
    fast: emptyExecClass('fast'),
    batch: emptyExecClass('batch'),
    background: emptyExecClass('background'),
  }

  const numOr0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

  for (const n of nodes) {
    if (n.nodeRole !== 'sandbox' || n.status !== 'online') continue
    const prof = readNodeSandboxProfile(n)
    const bucket = prof === 'light' ? light : prof === 'unified' ? unified : heavy
    const meta = n.metadata as
      | {
          limits?: { maxConcurrentGlobal?: unknown; maxQueuedGlobal?: unknown }
          maxConcurrentGlobal?: unknown
          maxQueuedGlobal?: unknown
          queueWaitP95Ms?: unknown
          totalAdmitted?: unknown
          totalQueued?: unknown
          totalTimedOut?: unknown
          totalRejectedFull?: unknown
          totalCompleted?: unknown
          totalExitedNonZero?: unknown
          totalInfraFailed?: unknown
          totalExecInfraFailed?: unknown
          poolPressure?: { rejectedPressure?: unknown }
          execClasses?: Record<
            string,
            {
              running?: unknown
              capacity?: unknown
              queued?: unknown
              maxQueued?: unknown
              queueWaitP95Ms?: unknown
              totalAdmitted?: unknown
              totalTimedOut?: unknown
              totalRejectedFull?: unknown
            }
          >
        }
      | undefined
    const rawCap =
      typeof meta?.limits?.maxConcurrentGlobal === 'number'
        ? meta.limits.maxConcurrentGlobal
        : typeof meta?.maxConcurrentGlobal === 'number'
          ? meta.maxConcurrentGlobal
          : NaN
    let cap = Number.isFinite(rawCap) && rawCap >= 1 ? rawCap : prof === 'light' ? 16 : prof === 'unified' ? 8 : 6
    const rawMaxQ =
      typeof meta?.limits?.maxQueuedGlobal === 'number'
        ? meta.limits.maxQueuedGlobal
        : typeof meta?.maxQueuedGlobal === 'number'
          ? meta.maxQueuedGlobal
          : NaN
    let maxQ = Number.isFinite(rawMaxQ) && rawMaxQ >= 0 ? rawMaxQ : prof === 'light' ? 64 : 48

    let hasUnifiedClassBreakdown = false
    if (meta?.execClasses && typeof meta.execClasses === 'object') {
      let sumClassCap = 0
      let sumClassMaxQ = 0
      for (const cls of ['fast', 'batch', 'background'] as const) {
        const src = meta.execClasses[cls]
        if (!src || typeof src !== 'object') continue
        hasUnifiedClassBreakdown = true
        const dst = execClasses[cls]
        dst.running += numOr0(src.running)
        dst.capacity += numOr0(src.capacity)
        dst.queued += numOr0(src.queued)
        dst.maxQueued += numOr0(src.maxQueued)
        dst.queueWaitP95Ms = Math.max(dst.queueWaitP95Ms, numOr0(src.queueWaitP95Ms))
        dst.totalAdmitted += numOr0(src.totalAdmitted)
        dst.totalTimedOut += numOr0(src.totalTimedOut)
        dst.totalRejectedFull += numOr0(src.totalRejectedFull)
        sumClassCap += numOr0(src.capacity)
        sumClassMaxQ += numOr0(src.maxQueued)
      }
      if (hasUnifiedClassBreakdown && prof === 'unified') {
        if (sumClassCap > 0) cap = sumClassCap
        if (sumClassMaxQ > 0) maxQ = sumClassMaxQ
      }
    }

    const w95 = numOr0(meta?.queueWaitP95Ms)
    const admitted = numOr0(meta?.totalAdmitted)
    const queuedTotal = numOr0(meta?.totalQueued)
    const timedOut = numOr0(meta?.totalTimedOut)
    const rejFull = numOr0(meta?.totalRejectedFull)
    const rejPressure = numOr0(meta?.poolPressure?.rejectedPressure)
    const completed = numOr0(meta?.totalCompleted)
    const exitedNonZero = numOr0(meta?.totalExitedNonZero)
    const infraFailed = numOr0(meta?.totalInfraFailed)
    const execInfraFailed =
      typeof meta?.totalExecInfraFailed === 'number' && Number.isFinite(meta.totalExecInfraFailed)
        ? meta.totalExecInfraFailed
        : Math.max(0, infraFailed - timedOut)

    bucket.onlineNodes += 1
    bucket.running += Math.max(0, Number(n.activeSandboxes) || 0)
    bucket.capacity += Math.max(1, Math.floor(cap))
    bucket.queued += Math.max(0, Number(n.sandboxQueued) || 0)
    bucket.maxQueued += Math.max(0, Math.floor(maxQ))
    bucket.queueWaitP95Ms = Math.max(bucket.queueWaitP95Ms, w95)
    bucket.totalAdmitted += admitted
    bucket.totalQueued += queuedTotal
    bucket.totalTimedOut += timedOut
    bucket.totalRejectedFull += rejFull
    bucket.totalRejectedPressure += rejPressure
    bucket.totalCompleted += completed
    bucket.totalExitedNonZero += exitedNonZero
    bucket.totalInfraFailed += infraFailed
    bucket.totalExecInfraFailed += execInfraFailed
  }

  return {
    light,
    heavy,
    unified,
    execClasses,
    totalNodes: light.onlineNodes + heavy.onlineNodes + unified.onlineNodes,
    totalRunning: light.running + heavy.running + unified.running,
    totalCapacity: light.capacity + heavy.capacity + unified.capacity,
    totalQueued: light.queued + heavy.queued + unified.queued,
    totalMaxQueued: light.maxQueued + heavy.maxQueued + unified.maxQueued,
    totalTimedOut: light.totalTimedOut + heavy.totalTimedOut + unified.totalTimedOut,
    totalRejectedFull: light.totalRejectedFull + heavy.totalRejectedFull + unified.totalRejectedFull,
    totalRejectedPressure:
      light.totalRejectedPressure + heavy.totalRejectedPressure + unified.totalRejectedPressure,
    totalCompleted: light.totalCompleted + heavy.totalCompleted + unified.totalCompleted,
    totalExitedNonZero: light.totalExitedNonZero + heavy.totalExitedNonZero + unified.totalExitedNonZero,
    totalInfraFailed: light.totalInfraFailed + heavy.totalInfraFailed + unified.totalInfraFailed,
    totalExecInfraFailed: light.totalExecInfraFailed + heavy.totalExecInfraFailed + unified.totalExecInfraFailed,
  }
}

export type ClusterControlEvent =
  | { type: 'kick_user'; userId: string; reason?: string; ts: number }
  | { type: 'reroute_user'; userId: string; targetNodeId?: string; reason?: string; ts: number }
  | { type: 'drain_node'; nodeId: string; ts: number }
  | { type: 'resume_node'; nodeId: string; ts: number }
  | { type: 'kill_sandbox'; execId: string; sandboxNodeId?: string; ts: number }
  | { type: 'revoke_token'; tokenHash?: string; userId?: string; ts: number }
  | {
      type: 'set_sandbox_limits'
      sandboxNodeId?: string
      sandboxProfile?: SandboxProfile
      maxConcurrentGlobal?: number
      maxConcurrentPerUser?: number
      reason?: string
      ts: number
    }
  | {
      type: 'set_worker_boot_limit'
      nodeId?: string
      maxConcurrentBoots: number
      reason?: string
      ts: number
    }
  | {
      type: 'soft_rebalance_idle'
      sourceNodeId: string
      maxUsers: number
      reason?: string
      ts: number
    }
  | { type: 'invalidate_user'; userId: string; reason?: string; ts: number }
  | {
      type: 'invalidate_provider_key'
      scope: 'user' | 'platform'
      userId?: string
      provider?: string
      ts: number
    }
  | { type: 'node_removed'; nodeId: string; ts: number }

export type ClusterControlEventInput =
  | { type: 'kick_user'; userId: string; reason?: string }
  | { type: 'reroute_user'; userId: string; targetNodeId?: string; reason?: string }
  | { type: 'drain_node'; nodeId: string }
  | { type: 'resume_node'; nodeId: string }
  | { type: 'kill_sandbox'; execId: string; sandboxNodeId?: string }
  | { type: 'revoke_token'; tokenHash?: string; userId?: string }
  | {
      type: 'set_sandbox_limits'
      sandboxNodeId?: string
      sandboxProfile?: SandboxProfile
      maxConcurrentGlobal?: number
      maxConcurrentPerUser?: number
      reason?: string
    }
  | {
      type: 'set_worker_boot_limit'
      nodeId?: string
      maxConcurrentBoots: number
      reason?: string
    }
  | {
      type: 'soft_rebalance_idle'
      sourceNodeId: string
      maxUsers: number
      reason?: string
    }
  | { type: 'invalidate_user'; userId: string; reason?: string }
  | {
      type: 'invalidate_provider_key'
      scope: 'user' | 'platform'
      userId?: string
      provider?: string
    }
  | { type: 'node_removed'; nodeId: string }

const CONTROL_CHANNEL = 'dsh:control:events'
const NODES_INDEX_KEY = 'dsh:nodes:index'
const NODE_KEY_PREFIX = 'dsh:node:'
const ROUTE_KEY_PREFIX = 'dsh:route:user:'
const ROUTE_INDEX_KEY = 'dsh:routes:users'
const SANDBOX_EXEC_PREFIX = 'dsh:sandbox:exec:'
const SANDBOX_EXEC_INDEX = 'dsh:sandbox:execs'

// Atomic CAS: only set route if missing OR currently pointing to an expected old nodeId
const CAS_ROUTE_LUA = `
local key = KEYS[1]
local indexKey = KEYS[2]
local userId = ARGV[1]
local expectedOldNode = ARGV[2]
local newJson = ARGV[3]
local ttlSec = tonumber(ARGV[4])

local cur = redis.call('GET', key)
if not cur then
  redis.call('SET', key, newJson, 'EX', ttlSec)
  redis.call('SADD', indexKey, userId)
  return {1, newJson}
end
if expectedOldNode ~= '' then
  local ok, decoded = pcall(cjson.decode, cur)
  if ok and decoded and decoded.nodeId == expectedOldNode then
    redis.call('SET', key, newJson, 'EX', ttlSec)
    redis.call('SADD', indexKey, userId)
    return {1, newJson}
  end
end
return {0, cur}
`

export class RedisClusterBus {
  readonly redis: Redis
  private sub: Redis | null = null
  private readonly handlers = new Set<(ev: ClusterControlEvent) => void>()
  private closed = false

  private readonly nodeCacheTtlMs: number
  private readonly routeCacheTtlMs: number
  private allNodesCache: { nodes: LiveNodeHeartbeat[]; fetchedAt: number } | null = null
  private allNodesInflight: Promise<LiveNodeHeartbeat[]> | null = null
  private nodesCacheGen = 0
  private routeCacheGlobalGen = 0
  private readonly routeCacheUserGen = new Map<string, number>()
  private readonly stickyRouteCache = new Map<
    string,
    { route: StickyUserRoute; cachedAt: number; lastRedisRefreshAt: number }
  >()
  /** Short-lived local suspect window for workers that just refused TCP (`ECONNREFUSED`), compressing crash failover < 100ms (INV-H4). */
  private readonly suspectNodesUntil = new Map<string, number>()

  constructor(private readonly redisUrl: string) {
    const rawNodeTtl = Number(process.env.DSH_REDIS_NODE_CACHE_MS ?? 1_000)
    this.nodeCacheTtlMs = Number.isFinite(rawNodeTtl) ? Math.max(0, Math.min(10_000, Math.floor(rawNodeTtl))) : 1_000
    const rawRouteTtl = Number(process.env.DSH_REDIS_ROUTE_CACHE_MS ?? 2_000)
    this.routeCacheTtlMs = Number.isFinite(rawRouteTtl) ? Math.max(0, Math.min(15_000, Math.floor(rawRouteTtl))) : 2_000

    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
      retryStrategy: (times) => Math.min(times * 200, 3000),
    })
    this.redis.on('error', () => {
      // Errors are surfaced via ping / operations; avoid unhandled EventEmitter crashes
    })
  }

  markNodeSuspect(nodeId: string, ttlMs = 5_000): void {
    if (!nodeId) return
    const boundedTtl = Math.max(500, Math.min(30_000, Math.floor(ttlMs)))
    if (this.suspectNodesUntil) {
      this.suspectNodesUntil.set(nodeId, Date.now() + boundedTtl)
    }
    // Drop any cached sticky routes pointing to the newly-suspect node so other concurrent requests fail over immediately.
    if (this.stickyRouteCache) {
      for (const [uid, entry] of this.stickyRouteCache.entries()) {
        if (entry.route.nodeId === nodeId) {
          this.stickyRouteCache.delete(uid)
        }
      }
    }
  }

  clearNodeSuspect(nodeId: string): void {
    this.suspectNodesUntil?.delete(nodeId)
  }

  isNodeSuspect(nodeId: string, now = Date.now()): boolean {
    const until = this.suspectNodesUntil?.get(nodeId)
    if (until === undefined) return false
    if (now >= until) {
      this.suspectNodesUntil?.delete(nodeId)
      return false
    }
    return true
  }

  /**
   * Best-effort short Redis NX lock (`SET dsh:lock:<name> <owner> PX <ttlMs> NX`) for multi-CP
   * coordination (e.g. preventing duplicate remote-node metrics writes).
   */
  async tryAcquireShortLock(lockName: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const boundedTtl = Math.max(1_000, Math.min(120_000, Math.floor(ttlMs)))
    try {
      const res = await this.redis.set(`dsh:lock:${lockName}`, ownerId, 'PX', boundedTtl, 'NX')
      return res === 'OK'
    } catch (err) {
      logWarn('redis-bus', `tryAcquireShortLock(${lockName}) failed`, err)
      return false
    }
  }

  invalidateNodeCache(): void {
    this.nodesCacheGen++
    this.allNodesCache = null
    this.allNodesInflight = null
  }

  invalidateStickyRouteCache(userId?: string): void {
    if (userId) {
      this.stickyRouteCache.delete(userId)
      this.routeCacheUserGen.set(userId, (this.routeCacheUserGen.get(userId) ?? 0) + 1)
      if (this.routeCacheUserGen.size > 4096) {
        const oldest = this.routeCacheUserGen.keys().next().value
        if (oldest !== undefined) this.routeCacheUserGen.delete(oldest)
      }
    } else {
      this.routeCacheGlobalGen++
      this.stickyRouteCache.clear()
      this.routeCacheUserGen.clear()
    }
  }

  private setStickyRouteCache(userId: string, route: StickyUserRoute, lastRedisRefreshAt: number): void {
    if (this.routeCacheTtlMs <= 0) return
    if (this.stickyRouteCache.has(userId)) this.stickyRouteCache.delete(userId)
    while (this.stickyRouteCache.size >= 4096) {
      const oldest = this.stickyRouteCache.keys().next().value
      if (oldest === undefined) break
      this.stickyRouteCache.delete(oldest)
    }
    this.stickyRouteCache.set(userId, { route, cachedAt: Date.now(), lastRedisRefreshAt })
  }

  async pingMs(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = Date.now()
    try {
      const pong = await this.redis.ping()
      return { ok: pong === 'PONG', latencyMs: Date.now() - started }
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async publishHeartbeat(hb: LiveNodeHeartbeat, ttlSec = 25): Promise<void> {
    const key = `${NODE_KEY_PREFIX}${hb.nodeId}`
    const pipe = this.redis.pipeline()
    pipe.set(key, JSON.stringify(hb), 'EX', ttlSec)
    pipe.sadd(NODES_INDEX_KEY, hb.nodeId)
    await pipe.exec()
    this.invalidateNodeCache()
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.redis.del(`${NODE_KEY_PREFIX}${nodeId}`)
    this.invalidateNodeCache()
    this.invalidateStickyRouteCache()
    await this.publishControl({ type: 'node_removed', nodeId }).catch(() => {})
  }

  private async fetchAllLiveNodesUncached(): Promise<LiveNodeHeartbeat[]> {
    const ids = await this.redis.smembers(NODES_INDEX_KEY)
    if (ids.length === 0) return []
    const keys = ids.map((id) => `${NODE_KEY_PREFIX}${id}`)
    const values = await this.redis.mget(...keys)
    const nodes: LiveNodeHeartbeat[] = []
    for (const raw of values) {
      if (!raw) continue
      try {
        nodes.push(JSON.parse(raw) as LiveNodeHeartbeat)
      } catch {
        // ignore corrupt entries
      }
    }
    nodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    return nodes
  }

  async listLiveNodes(role?: ClusterNodeRole, opts?: { bypassCache?: boolean }): Promise<LiveNodeHeartbeat[]> {
    const now = Date.now()
    let all: LiveNodeHeartbeat[]
    if (
      !opts?.bypassCache &&
      this.nodeCacheTtlMs > 0 &&
      this.allNodesCache &&
      now - this.allNodesCache.fetchedAt < this.nodeCacheTtlMs
    ) {
      all = this.allNodesCache.nodes
    } else if (!opts?.bypassCache && this.allNodesInflight) {
      all = await this.allNodesInflight
    } else {
      const startGen = this.nodesCacheGen
      const p = this.fetchAllLiveNodesUncached()
        .then((nodes) => {
          if (this.nodesCacheGen === startGen) {
            this.allNodesCache = { nodes, fetchedAt: Date.now() }
          }
          return nodes
        })
        .finally(() => {
          if (this.allNodesInflight === p) this.allNodesInflight = null
        })
      if (!opts?.bypassCache) this.allNodesInflight = p
      all = await p
    }
    return role ? all.filter((n) => n.nodeRole === role) : [...all]
  }

  async getNode(nodeId: string): Promise<LiveNodeHeartbeat | null> {
    const raw = await this.redis.get(`${NODE_KEY_PREFIX}${nodeId}`)
    if (!raw) return null
    try {
      return JSON.parse(raw) as LiveNodeHeartbeat
    } catch {
      return null
    }
  }

  /**
   * Pick the least-loaded healthy shared worker (or sandbox) node.
   * When multiple nodes have equivalent load (e.g. fresh/idle pool), spreads evenly
   * across candidates using `tieBreakKey` (or round-robin counter) instead of piling
   * all users onto `worker-1`.
   */
  private rrCounter = 0
  private readonly recentAssignments = new Map<string, number[]>()
  private boundCountsCache: { counts: Map<string, number>; cachedAt: number } | null = null
  private boundCountsInflight: Promise<Map<string, number>> | null = null
  private readonly boundCountsTtlMs = 2_000

  private countRecentAssignments(nodeId: string, now: number, windowMs = 6_000): number {
    const list = this.recentAssignments.get(nodeId)
    if (!list || list.length === 0) return 0
    const cutoff = now - windowMs
    const fresh = list.filter((ts) => ts >= cutoff)
    if (fresh.length === 0) this.recentAssignments.delete(nodeId)
    else this.recentAssignments.set(nodeId, fresh)
    return fresh.length
  }

  private recordAssignment(nodeId: string): void {
    const now = Date.now()
    const list = this.recentAssignments.get(nodeId) ?? []
    list.push(now)
    this.recentAssignments.set(nodeId, list)
    if (this.boundCountsCache) {
      this.boundCountsCache.counts.set(nodeId, (this.boundCountsCache.counts.get(nodeId) ?? 0) + 1)
    }
  }

  private rollbackAssignment(nodeId: string): void {
    const list = this.recentAssignments.get(nodeId)
    if (list && list.length > 0) {
      list.pop()
      if (list.length === 0) this.recentAssignments.delete(nodeId)
    }
    if (this.boundCountsCache) {
      const cur = this.boundCountsCache.counts.get(nodeId) ?? 0
      if (cur <= 1) this.boundCountsCache.counts.delete(nodeId)
      else this.boundCountsCache.counts.set(nodeId, cur - 1)
    }
  }

  private async getBoundUserCountsByWorker(): Promise<Map<string, number>> {
    const now = Date.now()
    if (this.boundCountsCache && now - this.boundCountsCache.cachedAt < this.boundCountsTtlMs) {
      return this.boundCountsCache.counts
    }
    if (!this.boundCountsInflight) {
      this.boundCountsInflight = this.listAllUserRoutes()
        .then((routes) => {
          const counts = new Map<string, number>()
          for (const r of routes) {
            counts.set(r.nodeId, (counts.get(r.nodeId) ?? 0) + 1)
          }
          this.boundCountsCache = { counts, cachedAt: Date.now() }
          return counts
        })
        .catch(() => this.boundCountsCache?.counts ?? new Map<string, number>())
        .finally(() => {
          this.boundCountsInflight = null
        })
    }
    return this.boundCountsInflight
  }

  pickLeastLoadedNode(
    nodes: readonly LiveNodeHeartbeat[],
    excludeNodeId?: string,
    tieBreakKey?: string,
    boundUsersByNode?: ReadonlyMap<string, number>,
  ): LiveNodeHeartbeat | null {
    const now = Date.now()
    const allEligible = nodes
      .filter((n) => n.status === 'online' && n.tier === 'shared' && (!excludeNodeId || n.nodeId !== excludeNodeId))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    if (allEligible.length === 0) return null
    // Prefer non-suspect nodes; only fall back to suspect nodes if every remaining candidate is suspect (INV-H4).
    const nonSuspect = allEligible.filter((n) => !this.isNodeSuspect(n.nodeId, now))
    const candidates = nonSuspect.length > 0 ? nonSuspect : allEligible

    const scoreOf = (n: LiveNodeHeartbeat): number => {
      if (n.nodeRole === 'sandbox') {
        const meta = n.metadata as
          | { limits?: { maxConcurrentGlobal?: unknown }; maxConcurrentGlobal?: unknown }
          | undefined
        const rawCap =
          typeof meta?.limits?.maxConcurrentGlobal === 'number'
            ? meta.limits.maxConcurrentGlobal
            : typeof meta?.maxConcurrentGlobal === 'number'
              ? meta.maxConcurrentGlobal
              : 0
        const maxSlots = rawCap >= 1 ? rawCap : Math.max(1, n.activeSandboxes + 4)
        const recent = this.countRecentAssignments(n.nodeId, now, 6_000)
        const effectiveRunning = n.activeSandboxes + recent
        const utilPct = Math.round((effectiveRunning / maxSlots) * 100)
        return (
          n.sandboxQueued * 60 +
          utilPct +
          effectiveRunning * 6 +
          Math.floor(n.cpuPct / 15) * 5
        )
      }
      // Worker selection (INV-T2 + INV-H3):
      // - Use `max(activeUsers, boundUsers)` without double-counting 30s recent window.
      // - Ignore minor healthy EL jitter (<=80ms) while applying protective cliffs on degraded EL/CPU.
      // - Incorporate Worker container working-set memory ratio (`containerMemUsedMb / containerMemLimitMb`)
      //   with progressive avoidance at >=75% and a steep anti-OOM cliff at >=85% so new users route
      //   to Workers with headroom instead of pushing hot Workers into OOM kills!
      const boundUsers = boundUsersByNode?.get(n.nodeId) ?? 0
      const effectiveUsers = boundUsersByNode
        ? Math.max(n.activeUsers, boundUsers)
        : n.activeUsers + this.countRecentAssignments(n.nodeId, now, 6_000)
      const elPenalty =
        n.eventLoopP99Ms >= 150
          ? 400 + Math.min(400, Math.floor((n.eventLoopP99Ms - 150) * 2))
          : n.eventLoopP99Ms > 80
            ? Math.floor((n.eventLoopP99Ms - 80) / 10) * 10
            : 0
      const cpuPenalty = (n.cpuPct >= 90 ? 300 : 0) + Math.floor(n.cpuPct / 20) * 3
      const containerMemPct =
        typeof n.containerMemLimitMb === 'number' && n.containerMemLimitMb > 0
          ? ((n.containerMemUsedMb ?? n.nodeRssMb) / n.containerMemLimitMb) * 100
          : 0
      const containerMemPenalty =
        containerMemPct >= 85
          ? 500 + Math.round((containerMemPct - 85) * 25)
          : containerMemPct >= 75
            ? 80 + Math.round((containerMemPct - 75) * 22)
            : 0
      return (
        effectiveUsers * 20 +
        n.activeAgents * 12 +
        elPenalty +
        cpuPenalty +
        containerMemPenalty
      )
    }

    let minScore = Infinity
    for (const c of candidates) {
      const s = scoreOf(c)
      if (s < minScore) minScore = s
    }
    const tieBand = candidates[0]?.nodeRole === 'sandbox' ? 5 : 2
    const tied = candidates.filter((c) => scoreOf(c) - minScore <= tieBand)
    if (tied.length === 1) return tied[0] ?? null

    if (tieBreakKey) {
      let hash = 2166136261
      for (let i = 0; i < tieBreakKey.length; i++) {
        hash ^= tieBreakKey.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
      }
      return tied[Math.abs(hash) % tied.length] ?? tied[0] ?? null
    }
    const idx = this.rrCounter++ % tied.length
    return tied[idx] ?? tied[0] ?? null
  }

  async getUserRoute(userId: string): Promise<StickyUserRoute | null> {
    const raw = await this.redis.get(`${ROUTE_KEY_PREFIX}${userId}`)
    if (!raw) return null
    try {
      return JSON.parse(raw) as StickyUserRoute
    } catch {
      return null
    }
  }

  /**
   * Resolve or atomically assign a sticky Worker node for `userId`.
   * - If the existing route points to a live, online, non-suspect Worker, refreshes TTL and returns it.
   * - If missing, dead, draining, excluded, or locally suspect (`ECONNREFUSED`), atomically CAS-switches
   *   to the least-loaded online Worker so concurrent tabs/WS never split across nodes.
   */
  async resolveOrAssignWorker(
    userId: string,
    opts?: {
      username?: string
      excludeNodeId?: string
      ttlSec?: number
    },
  ): Promise<{ route: StickyUserRoute; failoverFrom?: string } | null> {
    const ttlSec = opts?.ttlSec ?? 3600
    const startRouteGlobalGen = this.routeCacheGlobalGen
    const startRouteUserGen = this.routeCacheUserGen.get(userId) ?? 0
    const isRouteGenCurrent = (): boolean =>
      this.routeCacheGlobalGen === startRouteGlobalGen &&
      (this.routeCacheUserGen.get(userId) ?? 0) === startRouteUserGen

    const workers = await this.listLiveNodes('worker', opts?.excludeNodeId ? { bypassCache: true } : undefined)
    const byId = new Map(workers.map((w) => [w.nodeId, w]))
    const nowMs = Date.now()
    const refreshIntervalMs = Math.min(300_000, Math.max(1_000, Math.floor((ttlSec * 1000) / 3)))

    // Hot path: serve active sticky route from short 2s local cache with ZERO Redis round trips
    // as long as the pinned Worker is still `online`, not excluded, and not locally suspect.
    const cachedEntry = this.stickyRouteCache.get(userId)
    if (
      !opts?.excludeNodeId &&
      isRouteGenCurrent() &&
      cachedEntry &&
      this.routeCacheTtlMs > 0 &&
      nowMs - cachedEntry.cachedAt < this.routeCacheTtlMs
    ) {
      const node = byId.get(cachedEntry.route.nodeId)
      if (node && node.status === 'online' && !this.isNodeSuspect(node.nodeId, nowMs)) {
        const route: StickyUserRoute = {
          ...cachedEntry.route,
          username: opts?.username ?? cachedEntry.route.username,
          endpointUrl: node.endpointUrl,
        }
        return { route }
      }
      this.stickyRouteCache.delete(userId)
    }

    const existing = await this.getUserRoute(userId)
    let expectedOldNode = ''
    if (existing) {
      const node = byId.get(existing.nodeId)
      const isExcluded = Boolean(opts?.excludeNodeId && existing.nodeId === opts.excludeNodeId)
      const isSuspect = this.isNodeSuspect(existing.nodeId, nowMs)
      if (node && node.status === 'online' && !isExcluded && !isSuspect) {
        const refreshed: StickyUserRoute = {
          ...existing,
          username: opts?.username ?? existing.username,
          endpointUrl: node.endpointUrl,
          lastSeenAt: new Date(nowMs).toISOString(),
        }
        const prevRefreshAt = cachedEntry?.route.nodeId === existing.nodeId ? cachedEntry.lastRedisRefreshAt : 0
        let nextRefreshAt = prevRefreshAt
        if (isRouteGenCurrent() && nowMs - prevRefreshAt >= refreshIntervalMs) {
          await this.redis.set(`${ROUTE_KEY_PREFIX}${userId}`, JSON.stringify(refreshed), 'EX', ttlSec)
          nextRefreshAt = nowMs
        }
        if (isRouteGenCurrent()) {
          this.setStickyRouteCache(userId, refreshed, nextRefreshAt)
        }
        return { route: refreshed }
      }
      expectedOldNode = existing.nodeId
      this.stickyRouteCache.delete(userId)
    }

    const boundUsersByNode = await this.getBoundUserCountsByWorker()
    const chosen = this.pickLeastLoadedNode(workers, opts?.excludeNodeId, userId, boundUsersByNode)
    if (!chosen) return null
    this.recordAssignment(chosen.nodeId)

    const now = new Date(nowMs).toISOString()
    const desired: StickyUserRoute = {
      userId,
      username: opts?.username,
      nodeId: chosen.nodeId,
      endpointUrl: chosen.endpointUrl,
      tier: chosen.tier,
      boundAt: now,
      lastSeenAt: now,
    }

    let res: [number, string]
    try {
      res = (await this.redis.eval(
        CAS_ROUTE_LUA,
        2,
        `${ROUTE_KEY_PREFIX}${userId}`,
        ROUTE_INDEX_KEY,
        userId,
        expectedOldNode,
        JSON.stringify(desired),
        String(ttlSec),
      )) as [number, string]
    } catch (err) {
      this.rollbackAssignment(chosen.nodeId)
      throw err
    }

    if (Number(res[0]) !== 1) {
      this.rollbackAssignment(chosen.nodeId)
    } else if (expectedOldNode && expectedOldNode !== chosen.nodeId && this.boundCountsCache) {
      const prev = this.boundCountsCache.counts.get(expectedOldNode) ?? 0
      if (prev <= 1) this.boundCountsCache.counts.delete(expectedOldNode)
      else this.boundCountsCache.counts.set(expectedOldNode, prev - 1)
    }

    try {
      const winning = JSON.parse(res[1]) as StickyUserRoute
      if (isRouteGenCurrent()) {
        this.setStickyRouteCache(userId, winning, nowMs)
      }
      const failoverFrom = expectedOldNode && expectedOldNode !== winning.nodeId ? expectedOldNode : undefined
      return { route: winning, failoverFrom }
    } catch {
      if (isRouteGenCurrent()) {
        this.setStickyRouteCache(userId, desired, nowMs)
      }
      return { route: desired, failoverFrom: expectedOldNode || undefined }
    }
  }

  async deleteUserRoute(userId: string): Promise<void> {
    this.invalidateStickyRouteCache(userId)
    this.boundCountsCache = null
    const pipe = this.redis.pipeline()
    pipe.del(`${ROUTE_KEY_PREFIX}${userId}`)
    pipe.srem(ROUTE_INDEX_KEY, userId)
    await pipe.exec()
  }

  async deleteRoutesForNode(nodeId: string): Promise<string[]> {
    const routes = await this.listAllUserRoutes()
    const affected: string[] = []
    for (const r of routes) {
      if (r.nodeId === nodeId) {
        await this.deleteUserRoute(r.userId)
        affected.push(r.userId)
      }
    }
    return affected
  }

  async listAllUserRoutes(): Promise<StickyUserRoute[]> {
    const userIds = await this.redis.smembers(ROUTE_INDEX_KEY)
    if (userIds.length === 0) return []
    const keys = userIds.map((uid) => `${ROUTE_KEY_PREFIX}${uid}`)
    const values = await this.redis.mget(...keys)
    const out: StickyUserRoute[] = []
    const stale: string[] = []
    for (let i = 0; i < userIds.length; i++) {
      const raw = values[i]
      if (!raw) {
        stale.push(userIds[i]!)
        continue
      }
      try {
        out.push(JSON.parse(raw) as StickyUserRoute)
      } catch {
        stale.push(userIds[i]!)
      }
    }
    if (stale.length > 0) {
      await this.redis.srem(ROUTE_INDEX_KEY, ...stale)
    }
    return out.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
  }

  /**
   * Ranks healthy shared sandbox nodes for a requested `SandboxProfile`:
   *   - `profile === 'unified'`: prefers `unified` nodes, falling back to `heavy` if zero `unified` are online.
   *   - `profile === 'heavy'`: routes to `heavy` and `unified` nodes (NEVER routes heavy jobs to `light`!).
   *   - `profile === 'light'`: prefers `light` nodes ranked by least load; when zero `light` nodes are online
   *     (e.g. unified 7-core topology) or `allowLightFallbackToHeavy === true`, appends `unified` then `heavy`.
   *   - `profile === undefined`: ranks all online shared sandbox nodes by least load.
   */
  rankSandboxNodes(
    sandboxes: readonly LiveNodeHeartbeat[],
    opts?: PickSandboxCandidatesOptions,
  ): LiveNodeHeartbeat[] {
    const excludeNodeId = opts?.excludeNodeId
    const eligible = sandboxes.filter(
      (n) =>
        n.nodeRole === 'sandbox' &&
        n.status === 'online' &&
        n.tier === 'shared' &&
        (!excludeNodeId || n.nodeId !== excludeNodeId),
    )
    if (eligible.length === 0) return []

    const requested = opts?.profile
    const now = Date.now()
    const scoreOf = (n: LiveNodeHeartbeat): number => {
      const meta = n.metadata as
        | {
            limits?: { maxConcurrentGlobal?: unknown }
            maxConcurrentGlobal?: unknown
            execClasses?: Record<string, { running?: unknown; capacity?: unknown; queued?: unknown }>
          }
        | undefined
      const prof = readNodeSandboxProfile(n)
      let running = n.activeSandboxes
      let queued = n.sandboxQueued
      let maxSlots = 0
      if (prof === 'unified' && meta?.execClasses) {
        const laneKey =
          opts?.execClass ?? (requested === 'light' ? 'fast' : requested === 'heavy' ? 'batch' : null)
        const lane = laneKey ? meta.execClasses[laneKey] : undefined
        if (lane && typeof lane.capacity === 'number' && lane.capacity >= 1) {
          running = typeof lane.running === 'number' && Number.isFinite(lane.running) ? lane.running : running
          queued = typeof lane.queued === 'number' && Number.isFinite(lane.queued) ? lane.queued : queued
          maxSlots = lane.capacity
        } else {
          const sumCap = (['fast', 'batch', 'background'] as const).reduce((acc, k) => {
            const c = meta.execClasses?.[k]?.capacity
            return acc + (typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : 0)
          }, 0)
          if (sumCap > 0) maxSlots = sumCap
        }
      }
      if (maxSlots < 1) {
        const rawCap =
          typeof meta?.limits?.maxConcurrentGlobal === 'number'
            ? meta.limits.maxConcurrentGlobal
            : typeof meta?.maxConcurrentGlobal === 'number'
              ? meta.maxConcurrentGlobal
              : 0
        maxSlots = rawCap >= 1 ? rawCap : Math.max(1, running + 4)
      }
      const recent = this.countRecentAssignments(n.nodeId, now)
      const effectiveRunning = running + recent
      const utilPct = Math.round((effectiveRunning / maxSlots) * 100)
      const effectiveCpu =
        typeof n.containerCpuPct === 'number' && Number.isFinite(n.containerCpuPct) ? n.containerCpuPct : n.cpuPct
      return queued * 60 + utilPct + effectiveRunning * 6 + Math.floor(effectiveCpu / 15) * 5
    }

    const orderGroup = (group: LiveNodeHeartbeat[]): LiveNodeHeartbeat[] => {
      if (group.length <= 1) return group
      const scored = group
        .map((n) => ({ node: n, score: scoreOf(n) }))
        .sort((a, b) => a.score - b.score || a.node.nodeId.localeCompare(b.node.nodeId))
      const minScore = scored[0]!.score
      const tiedCount = scored.filter((s) => s.score - minScore <= 5).length
      if (tiedCount > 1) {
        const rot = this.rrCounter++ % tiedCount
        const tiedSlice = scored.slice(0, tiedCount)
        const rotated = [...tiedSlice.slice(rot), ...tiedSlice.slice(0, rot)]
        return [...rotated.map((s) => s.node), ...scored.slice(tiedCount).map((s) => s.node)]
      }
      return scored.map((s) => s.node)
    }

    let ordered: LiveNodeHeartbeat[]
    if (requested === 'unified') {
      const unifiedNodes = orderGroup(eligible.filter((n) => readNodeSandboxProfile(n) === 'unified'))
      ordered =
        unifiedNodes.length > 0
          ? unifiedNodes
          : orderGroup(eligible.filter((n) => readNodeSandboxProfile(n) === 'heavy'))
    } else if (requested === 'heavy') {
      ordered = orderGroup(
        eligible.filter((n) => {
          const p = readNodeSandboxProfile(n)
          return p === 'heavy' || p === 'unified'
        }),
      )
    } else if (requested === 'light') {
      const lightNodes = orderGroup(eligible.filter((n) => readNodeSandboxProfile(n) === 'light'))
      // INV-S3 + INV-U4: Dedicated `light` nodes stay strictly isolated when present;
      // in unified topology (0 `light` nodes) or explicit spillover, route to `unified` first then `heavy`.
      const shouldAppendFallback = lightNodes.length === 0 || opts?.allowLightFallbackToHeavy === true
      const unifiedFallback = shouldAppendFallback
        ? orderGroup(eligible.filter((n) => readNodeSandboxProfile(n) === 'unified'))
        : []
      const heavyFallback = shouldAppendFallback
        ? orderGroup(eligible.filter((n) => readNodeSandboxProfile(n) === 'heavy'))
        : []
      ordered = [...lightNodes, ...unifiedFallback, ...heavyFallback]
    } else {
      ordered = orderGroup(eligible)
    }

    const maxCandidates = Math.max(1, opts?.maxCandidates ?? 8)
    return ordered.slice(0, maxCandidates)
  }

  async pickSandboxCandidates(opts?: PickSandboxCandidatesOptions): Promise<LiveNodeHeartbeat[]> {
    const sandboxes = await this.listLiveNodes('sandbox')
    const ranked = this.rankSandboxNodes(sandboxes, opts)
    if (ranked[0]) this.recordAssignment(ranked[0].nodeId)
    return ranked
  }

  async pickSandboxNode(excludeNodeId?: string, profile?: SandboxProfile): Promise<LiveNodeHeartbeat | null> {
    const candidates = await this.pickSandboxCandidates({
      excludeNodeId,
      profile,
      maxCandidates: 1,
    })
    return candidates[0] ?? null
  }

  async upsertSandboxExec(rec: LiveSandboxExecRecord, ttlSec = 180): Promise<void> {
    const pipe = this.redis.pipeline()
    pipe.set(`${SANDBOX_EXEC_PREFIX}${rec.execId}`, JSON.stringify(rec), 'EX', ttlSec)
    pipe.sadd(SANDBOX_EXEC_INDEX, rec.execId)
    await pipe.exec()
  }

  async listSandboxExecs(): Promise<LiveSandboxExecRecord[]> {
    const ids = await this.redis.smembers(SANDBOX_EXEC_INDEX)
    if (ids.length === 0) return []
    const values = await this.redis.mget(...ids.map((id) => `${SANDBOX_EXEC_PREFIX}${id}`))
    const out: LiveSandboxExecRecord[] = []
    const stale: string[] = []
    for (let i = 0; i < ids.length; i++) {
      const raw = values[i]
      if (!raw) {
        stale.push(ids[i]!)
        continue
      }
      try {
        out.push(JSON.parse(raw) as LiveSandboxExecRecord)
      } catch {
        stale.push(ids[i]!)
      }
    }
    if (stale.length > 0) {
      await this.redis.srem(SANDBOX_EXEC_INDEX, ...stale)
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  async publishControl(ev: ClusterControlEventInput): Promise<void> {
    const payload: ClusterControlEvent = { ...ev, ts: Date.now() } as ClusterControlEvent
    await this.redis.publish(CONTROL_CHANNEL, JSON.stringify(payload))
  }

  onControl(handler: (ev: ClusterControlEvent) => void): () => void {
    this.handlers.add(handler)
    if (!this.sub && !this.closed) {
      this.sub = new Redis(this.redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: true,
        retryStrategy: (times) => Math.min(times * 200, 3000),
      })
      this.sub.on('error', (err) => {
        if (!this.closed) logWarn('redis-bus', 'Pub/Sub connection error', err)
      })
      this.sub.on('message', (_ch, msg) => {
        try {
          const parsed = JSON.parse(msg) as ClusterControlEvent
          if (parsed.type === 'kick_user' || parsed.type === 'reroute_user') {
            this.invalidateStickyRouteCache(parsed.userId)
          } else if (parsed.type === 'drain_node' || parsed.type === 'resume_node' || parsed.type === 'node_removed') {
            this.invalidateNodeCache()
            if (parsed.type === 'resume_node') {
              this.clearNodeSuspect(parsed.nodeId)
            } else if (parsed.type === 'drain_node' || parsed.type === 'node_removed') {
              this.invalidateStickyRouteCache()
            }
          }
          for (const h of this.handlers) {
            try {
              h(parsed)
            } catch (err) {
              logWarn('redis-bus', `Control event handler threw for type=${parsed.type}`, err)
            }
          }
        } catch (err) {
          logWarn('redis-bus', 'Received malformed control event payload', err)
        }
      })
      void this.sub.subscribe(CONTROL_CHANNEL).catch((err) => {
        if (!this.closed) logWarn('redis-bus', `Failed subscribing to ${CONTROL_CHANNEL}`, err)
      })
    }
    return () => {
      this.handlers.delete(handler)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.handlers.clear()
    const tasks: Promise<unknown>[] = [this.redis.quit().catch(() => this.redis.disconnect())]
    if (this.sub) {
      const sub = this.sub
      this.sub = null
      tasks.push(sub.quit().catch(() => sub.disconnect()))
    }
    await Promise.allSettled(tasks)
  }
}
