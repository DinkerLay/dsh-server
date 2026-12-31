import { Redis } from 'ioredis'
import type { ClusterNodeRole, ClusterNodeStatus, NodeTier, TenancyMode } from '@dsh-server/storage-pg'
import { logWarn } from './logger.js'

export interface LiveNodeHeartbeat {
  nodeId: string
  nodeRole: ClusterNodeRole
  tenancyMode: TenancyMode
  tier: NodeTier
  endpointUrl: string
  hostname: string
  status: ClusterNodeStatus
  cpuCores: number
  cpuPct: number
  containerCpuPct?: number
  containerCpuCores?: number
  load1m: number
  memTotalMb: number
  memUsedMb: number
  memPct: number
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
  userId: string
  username?: string
  sessionId?: string
  cwd: string
  mode: 'read-only' | 'workspace-write'
  command: string
  pid?: number
  status: 'queued' | 'running' | 'completed' | 'killed' | 'failed'
  startedAt: string
  updatedAt: string
  durationMs?: number
  exitCode?: number | null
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

  constructor(private readonly redisUrl: string) {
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
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.redis.del(`${NODE_KEY_PREFIX}${nodeId}`)
  }

  async listLiveNodes(role?: ClusterNodeRole): Promise<LiveNodeHeartbeat[]> {
    const ids = await this.redis.smembers(NODES_INDEX_KEY)
    if (ids.length === 0) return []
    const keys = ids.map((id) => `${NODE_KEY_PREFIX}${id}`)
    const values = await this.redis.mget(...keys)
    const nodes: LiveNodeHeartbeat[] = []
    for (const raw of values) {
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as LiveNodeHeartbeat
        if (!role || parsed.nodeRole === role) {
          nodes.push(parsed)
        }
      } catch {
        // ignore corrupt entries
      }
    }
    return nodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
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

  private countRecentAssignments(nodeId: string, now: number): number {
    const list = this.recentAssignments.get(nodeId)
    if (!list || list.length === 0) return 0
    const cutoff = now - 6_000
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
  }

  pickLeastLoadedNode(
    nodes: readonly LiveNodeHeartbeat[],
    excludeNodeId?: string,
    tieBreakKey?: string,
  ): LiveNodeHeartbeat | null {
    const candidates = nodes
      .filter((n) => n.status === 'online' && n.tier === 'shared' && (!excludeNodeId || n.nodeId !== excludeNodeId))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    if (candidates.length === 0) return null

    const now = Date.now()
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
        const recent = this.countRecentAssignments(n.nodeId, now)
        const effectiveRunning = n.activeSandboxes + recent
        const utilPct = Math.round((effectiveRunning / maxSlots) * 100)
        return (
          n.sandboxQueued * 60 +
          utilPct +
          effectiveRunning * 6 +
          Math.floor(n.cpuPct / 15) * 5
        )
      }
      const elPenalty =
        n.eventLoopP99Ms > 40 ? Math.floor((n.eventLoopP99Ms - 40) / 10) * 12 : 0
      return (
        (n.activeUsers + this.countRecentAssignments(n.nodeId, now)) * 12 +
        n.activeAgents * 25 +
        elPenalty +
        Math.floor(n.cpuPct / 15) * 5
      )
    }

    let minScore = Infinity
    for (const c of candidates) {
      const s = scoreOf(c)
      if (s < minScore) minScore = s
    }
    const tied = candidates.filter((c) => scoreOf(c) - minScore <= 5)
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
   * - If the existing route points to a live, online Worker, refreshes TTL and returns it.
   * - If missing, dead, or draining (unless `allowDraining=true`), atomically CAS-switches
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
    const workers = await this.listLiveNodes('worker')
    const byId = new Map(workers.map((w) => [w.nodeId, w]))

    const existing = await this.getUserRoute(userId)
    let expectedOldNode = ''
    if (existing) {
      const node = byId.get(existing.nodeId)
      const isExcluded = opts?.excludeNodeId && existing.nodeId === opts.excludeNodeId
      if (node && node.status === 'online' && !isExcluded) {
        const refreshed: StickyUserRoute = {
          ...existing,
          username: opts?.username ?? existing.username,
          endpointUrl: node.endpointUrl,
          lastSeenAt: new Date().toISOString(),
        }
        await this.redis.set(`${ROUTE_KEY_PREFIX}${userId}`, JSON.stringify(refreshed), 'EX', ttlSec)
        return { route: refreshed }
      }
      expectedOldNode = existing.nodeId
    }

    const chosen = this.pickLeastLoadedNode(workers, opts?.excludeNodeId, userId)
    if (!chosen) return null
    this.recordAssignment(chosen.nodeId)

    const now = new Date().toISOString()
    const desired: StickyUserRoute = {
      userId,
      username: opts?.username,
      nodeId: chosen.nodeId,
      endpointUrl: chosen.endpointUrl,
      tier: chosen.tier,
      boundAt: now,
      lastSeenAt: now,
    }

    const res = (await this.redis.eval(
      CAS_ROUTE_LUA,
      2,
      `${ROUTE_KEY_PREFIX}${userId}`,
      ROUTE_INDEX_KEY,
      userId,
      expectedOldNode,
      JSON.stringify(desired),
      String(ttlSec),
    )) as [number, string]

    try {
      const winning = JSON.parse(res[1]) as StickyUserRoute
      const failoverFrom = expectedOldNode && expectedOldNode !== winning.nodeId ? expectedOldNode : undefined
      return { route: winning, failoverFrom }
    } catch {
      return { route: desired, failoverFrom: expectedOldNode || undefined }
    }
  }

  async deleteUserRoute(userId: string): Promise<void> {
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

  async pickSandboxNode(excludeNodeId?: string): Promise<LiveNodeHeartbeat | null> {
    const sandboxes = await this.listLiveNodes('sandbox')
    const chosen = this.pickLeastLoadedNode(sandboxes, excludeNodeId)
    if (chosen) this.recordAssignment(chosen.nodeId)
    return chosen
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
