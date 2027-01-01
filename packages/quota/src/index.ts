import type { DshServerStore, UserQuota, UserRecord } from '@dsh-server/storage-pg'

export interface GlobalLimits {
  maxActiveAgents: number
  maxWsConnections: number
  maxWsPerUser: number
}

export interface AdmissionResult {
  allowed: boolean
  code?:
    | 'GLOBAL_AGENT_LIMIT_REACHED'
    | 'USER_SESSION_LIMIT_REACHED'
    | 'USER_AGENT_LIMIT_REACHED'
    | 'TREE_SUBAGENT_LIMIT_REACHED'
    | 'DAILY_REQUEST_LIMIT_REACHED'
    | 'DAILY_TOKEN_LIMIT_REACHED'
    | 'GLOBAL_WS_LIMIT_REACHED'
    | 'USER_WS_LIMIT_REACHED'
  message?: string
}

export interface LiveConcurrencySnapshot {
  globalLimits: GlobalLimits
  activeRootSessions: number
  activeSubagents: number
  totalActiveAgents: number
  activeWsConnections: number
  perUser: Array<{
    userId: string
    activeRootSessions: number
    activeSubagents: number
    totalActiveAgents: number
    activeWsConnections: number
  }>
  memoryMb: {
    rss: number
    heapUsed: number
    heapTotal: number
    external: number
  }
  uptimeSec: number
}

interface DailyUsageCache {
  dayKey: string
  requestCount: number
  totalTokens: number
  fetchedAt: number
}

function currentUtcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

function resolveDailyUsageCacheTtlMs(): number {
  const raw = Number(process.env.DSH_DAILY_USAGE_CACHE_MS ?? 10_000)
  if (!Number.isFinite(raw)) return 10_000
  return Math.max(0, Math.min(60_000, Math.floor(raw)))
}

/**
 * Multi-user concurrency and quota enforcement controller.
 *
 * Closes the DSH 0.4.0 gap where `maxActiveSubagents` is scoped per root tree
 * without a cross-user global ceiling.
 */
export class QuotaConcurrencyManager {
  private readonly userRootSessions = new Map<string, Set<string>>()
  private readonly userSubagents = new Map<string, Map<string, Set<string>>>()
  private readonly userWsCounts = new Map<string, number>()
  private readonly dailyCache = new Map<string, DailyUsageCache>()
  private readonly dailyUsageInflight = new Map<string, Promise<{ requestCount: number; totalTokens: number }>>()
  private readonly dailyUsageUserGen = new Map<string, number>()
  private dailyUsageGlobalGen = 0
  private readonly dailyCacheTtlMs: number
  private totalWsConnections = 0

  public globalLimits: GlobalLimits

  constructor(
    private readonly store: DshServerStore,
    limits?: Partial<GlobalLimits>,
  ) {
    this.dailyCacheTtlMs = resolveDailyUsageCacheTtlMs()
    this.globalLimits = {
      maxActiveAgents: limits?.maxActiveAgents ?? Number(process.env.DSH_GLOBAL_MAX_ACTIVE_AGENTS ?? 48),
      maxWsConnections: limits?.maxWsConnections ?? Number(process.env.DSH_GLOBAL_MAX_WS_CONNECTIONS ?? 300),
      maxWsPerUser: limits?.maxWsPerUser ?? Number(process.env.DSH_USER_MAX_WS_CONNECTIONS ?? 10),
    }
  }

  updateGlobalLimits(patch: Partial<GlobalLimits>): GlobalLimits {
    if (patch.maxActiveAgents !== undefined && patch.maxActiveAgents >= 1) {
      this.globalLimits.maxActiveAgents = Math.floor(patch.maxActiveAgents)
    }
    if (patch.maxWsConnections !== undefined && patch.maxWsConnections >= 1) {
      this.globalLimits.maxWsConnections = Math.floor(patch.maxWsConnections)
    }
    if (patch.maxWsPerUser !== undefined && patch.maxWsPerUser >= 1) {
      this.globalLimits.maxWsPerUser = Math.floor(patch.maxWsPerUser)
    }
    return { ...this.globalLimits }
  }

  /** Auto-expire abandoned active session slots so crashed turns can never permanently lock out a user. */
  pruneStaleSessions(maxAgeMs = Number(process.env.DSH_ACTIVE_SESSION_TTL_MS ?? 15 * 60_000)): number {
    const now = Date.now()
    let pruned = 0
    for (const [userId, set] of [...this.userRootSessions.entries()]) {
      for (const sid of [...set]) {
        const startedAt = this.sessionStartTimes.get(sid) ?? 0
        const limit = sid.startsWith('pending_') ? 60_000 : maxAgeMs
        if (startedAt === 0 || now - startedAt > limit) {
          this.releaseRootSession(userId, sid)
          pruned++
        }
      }
    }
    return pruned
  }

  /** Force-release all active root sessions & subagent slots for a specific user (admin action / kick). */
  releaseAllUserSessions(userId: string): number {
    const set = this.userRootSessions.get(userId)
    if (!set) return 0
    const sids = [...set]
    for (const sid of sids) {
      this.releaseRootSession(userId, sid)
    }
    return sids.length
  }

  getTotalActiveAgents(): number {
    this.pruneStaleSessions()
    let total = 0
    for (const s of this.userRootSessions.values()) total += s.size
    for (const trees of this.userSubagents.values()) {
      for (const kids of trees.values()) total += kids.size
    }
    return total
  }

  getUserActiveCounts(userId: string): {
    rootSessions: number
    subagents: number
    totalAgents: number
    ws: number
  } {
    this.pruneStaleSessions()
    const rootSessions = this.userRootSessions.get(userId)?.size ?? 0
    let subagents = 0
    const trees = this.userSubagents.get(userId)
    if (trees) {
      for (const kids of trees.values()) subagents += kids.size
    }
    return {
      rootSessions,
      subagents,
      totalAgents: rootSessions + subagents,
      ws: this.userWsCounts.get(userId) ?? 0,
    }
  }

  invalidateDailyUsage(userId?: string): void {
    if (userId) {
      this.dailyCache.delete(userId)
      this.dailyUsageInflight.delete(userId)
      this.dailyUsageUserGen.set(userId, (this.dailyUsageUserGen.get(userId) ?? 0) + 1)
      if (this.dailyUsageUserGen.size > 4096) {
        const oldest = this.dailyUsageUserGen.keys().next().value
        if (oldest) this.dailyUsageUserGen.delete(oldest)
      }
    } else {
      this.dailyUsageGlobalGen++
      this.dailyCache.clear()
      this.dailyUsageInflight.clear()
      this.dailyUsageUserGen.clear()
    }
  }

  async getDailyUsageCached(userId: string): Promise<{ requestCount: number; totalTokens: number }> {
    const now = Date.now()
    const dayKey = currentUtcDayKey(now)
    const cached = this.dailyCache.get(userId)
    if (
      cached &&
      this.dailyCacheTtlMs > 0 &&
      cached.dayKey === dayKey &&
      now - cached.fetchedAt < this.dailyCacheTtlMs
    ) {
      return { requestCount: cached.requestCount, totalTokens: cached.totalTokens }
    }
    const inflight = this.dailyUsageInflight.get(userId)
    if (inflight) return inflight

    const startGlobalGen = this.dailyUsageGlobalGen
    const startUserGen = this.dailyUsageUserGen.get(userId) ?? 0
    const req = this.store
      .getDailyUsage(userId)
      .then((fresh) => {
        if (
          this.dailyUsageGlobalGen === startGlobalGen &&
          (this.dailyUsageUserGen.get(userId) ?? 0) === startUserGen
        ) {
          if (this.dailyCache.has(userId)) this.dailyCache.delete(userId)
          while (this.dailyCache.size >= 4096) {
            const oldest = this.dailyCache.keys().next().value
            if (oldest === undefined) break
            this.dailyCache.delete(oldest)
          }
          this.dailyCache.set(userId, {
            dayKey,
            requestCount: fresh.requestCount,
            totalTokens: fresh.totalTokens,
            fetchedAt: Date.now(),
          })
        }
        return fresh
      })
      .finally(() => {
        if (this.dailyUsageInflight.get(userId) === req) {
          this.dailyUsageInflight.delete(userId)
        }
      })
    this.dailyUsageInflight.set(userId, req)
    return req
  }

  async checkDailyBudget(userId: string, quota: UserQuota): Promise<AdmissionResult> {
    const usage = await this.getDailyUsageCached(userId)

    if (usage.requestCount >= quota.dailyRequestLimit) {
      return {
        allowed: false,
        code: 'DAILY_REQUEST_LIMIT_REACHED',
        message: `Daily request quota reached (${usage.requestCount}/${quota.dailyRequestLimit})`,
      }
    }
    if (usage.totalTokens >= quota.dailyTokenLimit) {
      return {
        allowed: false,
        code: 'DAILY_TOKEN_LIMIT_REACHED',
        message: `Daily token quota reached (${usage.totalTokens}/${quota.dailyTokenLimit})`,
      }
    }
    return { allowed: true }
  }

  bumpCachedUsage(userId: string, requests = 1, tokens = 0): void {
    const cached = this.dailyCache.get(userId)
    const dayKey = currentUtcDayKey()
    if (cached && cached.dayKey === dayKey) {
      cached.requestCount += requests
      cached.totalTokens += tokens
    } else if (cached && cached.dayKey !== dayKey) {
      this.dailyCache.delete(userId)
    }
    // If a DB read is currently in flight, advance user generation so the pre-bump
    // snapshot cannot overwrite dailyCache with stale lower totals.
    if (this.dailyUsageInflight.has(userId)) {
      this.dailyUsageUserGen.set(userId, (this.dailyUsageUserGen.get(userId) ?? 0) + 1)
      if (this.dailyUsageUserGen.size > 4096) {
        const oldest = this.dailyUsageUserGen.keys().next().value
        if (oldest) this.dailyUsageUserGen.delete(oldest)
      }
    }
  }

  async admitRootSession(
    user: Pick<UserRecord, 'id' | 'role'>,
    quota: UserQuota,
    sessionId: string,
  ): Promise<AdmissionResult> {
    this.pruneStaleSessions()
    const existingSet = this.userRootSessions.get(user.id)
    if (existingSet?.has(sessionId)) {
      this.sessionStartTimes.set(sessionId, Date.now())
      return { allowed: true }
    }

    if (user.role !== 'admin') {
      const budget = await this.checkDailyBudget(user.id, quota)
      if (!budget.allowed) return budget
    }

    const totalGlobal = this.getTotalActiveAgents()
    if (totalGlobal >= this.globalLimits.maxActiveAgents) {
      return {
        allowed: false,
        code: 'GLOBAL_AGENT_LIMIT_REACHED',
        message: `Server global active agent capacity reached (${totalGlobal}/${this.globalLimits.maxActiveAgents})`,
      }
    }

    const counts = this.getUserActiveCounts(user.id)
    if (user.role !== 'admin') {
      if (counts.rootSessions >= quota.maxActiveSessions) {
        return {
          allowed: false,
          code: 'USER_SESSION_LIMIT_REACHED',
          message: `Active session limit reached (${counts.rootSessions}/${quota.maxActiveSessions})`,
        }
      }
      if (counts.totalAgents >= quota.maxTotalActiveAgents) {
        return {
          allowed: false,
          code: 'USER_AGENT_LIMIT_REACHED',
          message: `Active agent limit reached (${counts.totalAgents}/${quota.maxTotalActiveAgents})`,
        }
      }
    }

    let set = existingSet
    if (!set) {
      set = new Set()
      this.userRootSessions.set(user.id, set)
    }
    set.add(sessionId)
    this.sessionStartTimes.set(sessionId, Date.now())
    return { allowed: true }
  }

  private readonly sessionStartTimes = new Map<string, number>()

  releaseRootSession(userId: string, sessionId: string): void {
    const set = this.userRootSessions.get(userId)
    if (set) {
      set.delete(sessionId)
      if (set.size === 0) this.userRootSessions.delete(userId)
    }
    this.sessionStartTimes.delete(sessionId)
    const trees = this.userSubagents.get(userId)
    if (trees) {
      const subSet = trees.get(sessionId)
      if (subSet) {
        for (const cid of subSet) this.sessionStartTimes.delete(cid)
      }
      trees.delete(sessionId)
      if (trees.size === 0) this.userSubagents.delete(userId)
    }
  }

  /** Refresh last-activity timestamp for an active root session so legitimate long turns (>15m) are never stale-pruned. */
  touchSessionActivity(userId: string, sessionId: string): void {
    if (this.userRootSessions.get(userId)?.has(sessionId)) {
      this.sessionStartTimes.set(sessionId, Date.now())
    }
  }

  /**
   * Authoritatively re-attach a running root session (e.g. if a slow-starting turn fired `turn/start`
   * after the 30s pending-start safety timer released the initial lease) so quota state never diverges
   * from `activeTurnSessions` (P1-2).
   */
  ensureRootSessionTracked(userId: string, sessionId: string): void {
    let set = this.userRootSessions.get(userId)
    if (!set) {
      set = new Set<string>()
      this.userRootSessions.set(userId, set)
    }
    set.add(sessionId)
    this.sessionStartTimes.set(sessionId, Date.now())
  }

  admitSubagent(
    user: Pick<UserRecord, 'id' | 'role'>,
    quota: UserQuota,
    rootSessionId: string,
    childSessionId: string,
  ): AdmissionResult {
    const existingTree = this.userSubagents.get(user.id)?.get(rootSessionId)
    if (existingTree?.has(childSessionId)) {
      return { allowed: true }
    }

    const totalGlobal = this.getTotalActiveAgents()
    if (totalGlobal >= this.globalLimits.maxActiveAgents) {
      return {
        allowed: false,
        code: 'GLOBAL_AGENT_LIMIT_REACHED',
        message: `Server global active agent capacity reached (${totalGlobal}/${this.globalLimits.maxActiveAgents})`,
      }
    }

    const counts = this.getUserActiveCounts(user.id)
    if (user.role !== 'admin') {
      const treeSize = existingTree?.size ?? 0
      if (treeSize >= quota.maxSubagentsPerTree) {
        return {
          allowed: false,
          code: 'TREE_SUBAGENT_LIMIT_REACHED',
          message: `Subagent limit per session reached (${treeSize}/${quota.maxSubagentsPerTree})`,
        }
      }
      if (counts.totalAgents >= quota.maxTotalActiveAgents) {
        return {
          allowed: false,
          code: 'USER_AGENT_LIMIT_REACHED',
          message: `Total active agent limit reached (${counts.totalAgents}/${quota.maxTotalActiveAgents})`,
        }
      }
    }

    let trees = this.userSubagents.get(user.id)
    if (!trees) {
      trees = new Map()
      this.userSubagents.set(user.id, trees)
    }
    let tree = trees.get(rootSessionId)
    if (!tree) {
      tree = new Set()
      trees.set(rootSessionId, tree)
    }
    tree.add(childSessionId)
    if (!this.sessionStartTimes.has(childSessionId)) {
      this.sessionStartTimes.set(childSessionId, Date.now())
    }
    return { allowed: true }
  }

  releaseSubagent(userId: string, rootSessionId: string, childSessionId: string): void {
    const trees = this.userSubagents.get(userId)
    const tree = trees?.get(rootSessionId)
    if (tree) {
      tree.delete(childSessionId)
      if (tree.size === 0) trees?.delete(rootSessionId)
    }
    if (trees && trees.size === 0) this.userSubagents.delete(userId)
    this.sessionStartTimes.delete(childSessionId)
  }

  /** List all currently active root sessions and in-process subagents for admin live monitoring. */
  listActiveSessions(): Array<{
    sessionId: string
    userId: string
    kind: 'root' | 'subagent'
    rootSessionId?: string
    startedAt: string
    elapsedSec: number
  }> {
    const now = Date.now()
    const out: Array<{
      sessionId: string
      userId: string
      kind: 'root' | 'subagent'
      rootSessionId?: string
      startedAt: string
      elapsedSec: number
    }> = []

    for (const [userId, roots] of this.userRootSessions) {
      for (const sid of roots) {
        const ts = this.sessionStartTimes.get(sid) ?? now
        out.push({
          sessionId: sid,
          userId,
          kind: 'root',
          startedAt: new Date(ts).toISOString(),
          elapsedSec: Math.max(0, Math.round((now - ts) / 1000)),
        })
      }
    }
    for (const [userId, trees] of this.userSubagents) {
      for (const [rootId, subs] of trees) {
        for (const cid of subs) {
          const ts = this.sessionStartTimes.get(cid) ?? now
          out.push({
            sessionId: cid,
            userId,
            kind: 'subagent',
            rootSessionId: rootId,
            startedAt: new Date(ts).toISOString(),
            elapsedSec: Math.max(0, Math.round((now - ts) / 1000)),
          })
        }
      }
    }
    return out.sort((a, b) => b.elapsedSec - a.elapsedSec)
  }

  /** Admin force-release of a stuck session or subagent slot by sessionId. */
  forceReleaseSession(sessionId: string): boolean {
    let released = false
    for (const [uid, roots] of [...this.userRootSessions.entries()]) {
      if (roots.has(sessionId)) {
        this.releaseRootSession(uid, sessionId)
        released = true
      }
    }
    for (const [uid, trees] of [...this.userSubagents.entries()]) {
      for (const [rootId, subs] of [...trees.entries()]) {
        if (subs.has(sessionId)) {
          this.releaseSubagent(uid, rootId, sessionId)
          released = true
        }
      }
    }
    return released
  }

  /** Admin force-release of all active sessions/subagents held by a kicked user. */
  forceReleaseUser(userId: string): void {
    const roots = this.userRootSessions.get(userId)
    if (roots) {
      for (const sid of [...roots]) this.releaseRootSession(userId, sid)
    }
    const trees = this.userSubagents.get(userId)
    if (trees) {
      for (const [rootId, subs] of [...trees.entries()]) {
        for (const cid of [...subs]) this.releaseSubagent(userId, rootId, cid)
      }
    }
  }

  admitWebSocket(userId: string, isAdmin: boolean): { allowed: true; release: () => void } | AdmissionResult {
    if (this.totalWsConnections >= this.globalLimits.maxWsConnections) {
      return {
        allowed: false,
        code: 'GLOBAL_WS_LIMIT_REACHED',
        message: `Global WebSocket connection limit reached (${this.totalWsConnections}/${this.globalLimits.maxWsConnections})`,
      }
    }
    const curUserWs = this.userWsCounts.get(userId) ?? 0
    if (!isAdmin && curUserWs >= this.globalLimits.maxWsPerUser) {
      return {
        allowed: false,
        code: 'USER_WS_LIMIT_REACHED',
        message: `Per-user WebSocket limit reached (${curUserWs}/${this.globalLimits.maxWsPerUser})`,
      }
    }
    this.totalWsConnections += 1
    this.userWsCounts.set(userId, curUserWs + 1)
    let released = false
    return {
      allowed: true,
      release: () => {
        if (released) return
        released = true
        this.totalWsConnections = Math.max(0, this.totalWsConnections - 1)
        const next = Math.max(0, (this.userWsCounts.get(userId) ?? 1) - 1)
        if (next === 0) this.userWsCounts.delete(userId)
        else this.userWsCounts.set(userId, next)
      },
    }
  }

  getLiveSnapshot(): LiveConcurrencySnapshot {
    const userIds = new Set<string>([
      ...this.userRootSessions.keys(),
      ...this.userSubagents.keys(),
      ...this.userWsCounts.keys(),
    ])
    let activeRootSessions = 0
    let activeSubagents = 0
    const perUser: LiveConcurrencySnapshot['perUser'] = []

    for (const uid of userIds) {
      const c = this.getUserActiveCounts(uid)
      activeRootSessions += c.rootSessions
      activeSubagents += c.subagents
      perUser.push({
        userId: uid,
        activeRootSessions: c.rootSessions,
        activeSubagents: c.subagents,
        totalActiveAgents: c.totalAgents,
        activeWsConnections: c.ws,
      })
    }

    const mem = process.memoryUsage()
    const toMb = (b: number) => Math.round((b / (1024 * 1024)) * 10) / 10
    return {
      globalLimits: { ...this.globalLimits },
      activeRootSessions,
      activeSubagents,
      totalActiveAgents: activeRootSessions + activeSubagents,
      activeWsConnections: this.totalWsConnections,
      perUser,
      memoryMb: {
        rss: toMb(mem.rss),
        heapUsed: toMb(mem.heapUsed),
        heapTotal: toMb(mem.heapTotal),
        external: toMb(mem.external),
      },
      uptimeSec: Math.round(process.uptime()),
    }
  }
}

export interface SandboxQueueLimits {
  maxConcurrentGlobal: number
  maxConcurrentPerUser: number
  maxQueuedGlobal: number
  queueTimeoutMs: number
}

interface QueuedSandboxWaiter {
  userId: string
  isAdmin: boolean
  resolve: (release: () => void) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface SandboxQueueSnapshot {
  limits: SandboxQueueLimits
  running: number
  queued: number
  queuedUsers: number
  totalAdmitted: number
  totalQueued: number
  totalTimedOut: number
  totalRejectedFull: number
  perUserRunning: Record<string, number>
  perUserQueued: Record<string, number>
}

/**
 * Per-user Round-Robin (RR) fair concurrency semaphore & bounded queue for
 * sandbox command execution.
 *
 * Design invariants (INV-3):
 *   - Enforces `maxConcurrentGlobal` and `maxConcurrentPerUser` cleanly.
 *   - Drains queued tasks in strict per-user Round-Robin order so one bursty user
 *     submitting dozens of commands cannot starve sibling users waiting for a slot.
 *   - Exposes `canStart()` and `canEnqueue()` for pre-upgrade `503/429` fast-probe
 *     spillover across multiple sandbox runner nodes.
 */
export class SandboxExecutionQueue {
  private limits: SandboxQueueLimits
  private runningGlobal = 0
  private queuedGlobal = 0
  private totalAdmitted = 0
  private totalQueued = 0
  private totalTimedOut = 0
  private totalRejectedFull = 0
  private readonly runningPerUser = new Map<string, number>()
  private readonly waitersByUser = new Map<string, QueuedSandboxWaiter[]>()
  private readonly userRing: string[] = []

  constructor(limits: Partial<SandboxQueueLimits> = {}) {
    const rawGlobal = limits.maxConcurrentGlobal ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_EXEC ?? 16)
    const rawPerUser = limits.maxConcurrentPerUser ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_PER_USER ?? 4)
    const rawQueued = limits.maxQueuedGlobal ?? Number(process.env.DSH_SANDBOX_MAX_QUEUED ?? 128)
    const rawTimeout = limits.queueTimeoutMs ?? Number(process.env.DSH_SANDBOX_QUEUE_TIMEOUT_MS ?? 60_000)

    this.limits = {
      maxConcurrentGlobal: Number.isFinite(rawGlobal) && rawGlobal >= 1 ? Math.floor(rawGlobal) : 16,
      maxConcurrentPerUser: Number.isFinite(rawPerUser) && rawPerUser >= 1 ? Math.floor(rawPerUser) : 4,
      maxQueuedGlobal: Number.isFinite(rawQueued) && rawQueued >= 0 ? Math.floor(rawQueued) : 128,
      queueTimeoutMs: Number.isFinite(rawTimeout) && rawTimeout >= 100 ? Math.floor(rawTimeout) : 60_000,
    }
  }

  /** True when a command for `userId` can start immediately without waiting in queue. */
  canStart(userId: string, isAdmin = false): boolean {
    if (this.runningGlobal >= this.limits.maxConcurrentGlobal) return false
    if (!isAdmin && (this.runningPerUser.get(userId) ?? 0) >= this.limits.maxConcurrentPerUser) {
      return false
    }
    return true
  }

  /** True when this queue can accept at least one more waiting task (or start immediately). */
  canEnqueue(): boolean {
    return this.queuedGlobal < this.limits.maxQueuedGlobal
  }

  /** Record a pre-upgrade `429 full` rejection performed before `acquire()` was entered. */
  recordRejectedFull(): void {
    this.totalRejectedFull += 1
  }

  private removeWaiter(waiter: QueuedSandboxWaiter): boolean {
    const list = this.waitersByUser.get(waiter.userId)
    if (!list) return false
    const idx = list.indexOf(waiter)
    if (idx === -1) return false
    list.splice(idx, 1)
    this.queuedGlobal = Math.max(0, this.queuedGlobal - 1)
    if (list.length === 0) {
      this.waitersByUser.delete(waiter.userId)
      const ringIdx = this.userRing.indexOf(waiter.userId)
      if (ringIdx !== -1) this.userRing.splice(ringIdx, 1)
    }
    return true
  }

  private enqueueWaiter(waiter: QueuedSandboxWaiter): void {
    let list = this.waitersByUser.get(waiter.userId)
    if (!list) {
      list = []
      this.waitersByUser.set(waiter.userId, list)
      this.userRing.push(waiter.userId)
    }
    list.push(waiter)
    this.queuedGlobal += 1
    this.totalQueued += 1
  }

  private grantSlot(userId: string): () => void {
    this.runningGlobal += 1
    this.totalAdmitted += 1
    this.runningPerUser.set(userId, (this.runningPerUser.get(userId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.runningGlobal = Math.max(0, this.runningGlobal - 1)
      const next = Math.max(0, (this.runningPerUser.get(userId) ?? 1) - 1)
      if (next === 0) this.runningPerUser.delete(userId)
      else this.runningPerUser.set(userId, next)
      this.drain()
    }
  }

  /**
   * Strict Per-User Round-Robin drain: scans users in ring order, grants at most
   * one waiter per rotation turn before moving that user to the back of the ring,
   * guaranteeing fair progress across tenants when slots open up.
   */
  private drain(): void {
    let madeProgress = true
    while (madeProgress && this.runningGlobal < this.limits.maxConcurrentGlobal && this.userRing.length > 0) {
      madeProgress = false
      const usersToScan = this.userRing.length
      for (let step = 0; step < usersToScan && this.runningGlobal < this.limits.maxConcurrentGlobal; step++) {
        const uid = this.userRing.shift()
        if (uid === undefined) break
        const list = this.waitersByUser.get(uid)
        if (!list || list.length === 0) {
          this.waitersByUser.delete(uid)
          continue
        }
        const head = list[0]!
        if (this.canStart(head.userId, head.isAdmin)) {
          list.shift()
          this.queuedGlobal = Math.max(0, this.queuedGlobal - 1)
          clearTimeout(head.timer)
          if (list.length === 0) {
            this.waitersByUser.delete(uid)
          } else {
            // Move user to tail of ring so sibling users get the next freed slot
            this.userRing.push(uid)
          }
          madeProgress = true
          head.resolve(this.grantSlot(head.userId))
        } else {
          // Still at per-user cap; preserve position at tail of ring
          this.userRing.push(uid)
        }
      }
    }
  }

  async acquire(userId: string, isAdmin = false, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw Object.assign(new Error('Sandbox execution aborted before queue admission'), {
        code: 'SANDBOX_QUEUE_ABORTED',
        statusCode: 499,
      })
    }
    // Preserve fairness: if this user already has queued waiters ahead of them, enqueue behind them
    const userHasBacklog = (this.waitersByUser.get(userId)?.length ?? 0) > 0
    if (!userHasBacklog && this.canStart(userId, isAdmin)) {
      return this.grantSlot(userId)
    }
    if (!this.canEnqueue()) {
      this.totalRejectedFull += 1
      throw Object.assign(
        new Error(`Sandbox execution queue full (${this.queuedGlobal}/${this.limits.maxQueuedGlobal})`),
        { code: 'SANDBOX_QUEUE_FULL', statusCode: 429 },
      )
    }
    return new Promise<() => void>((resolve, reject) => {
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
      }
      const waiter: QueuedSandboxWaiter = {
        userId,
        isAdmin,
        resolve: (release) => {
          cleanup()
          if (signal?.aborted) {
            release()
            reject(
              Object.assign(new Error('Sandbox execution aborted while queued'), {
                code: 'SANDBOX_QUEUE_ABORTED',
                statusCode: 499,
              }),
            )
            return
          }
          resolve(release)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
        timer: setTimeout(() => {
          if (this.removeWaiter(waiter)) {
            this.totalTimedOut += 1
          }
          cleanup()
          reject(
            Object.assign(
              new Error(`Sandbox execution queued timeout after ${this.limits.queueTimeoutMs}ms`),
              { code: 'SANDBOX_QUEUE_TIMEOUT', statusCode: 429 },
            ),
          )
        }, this.limits.queueTimeoutMs),
      }
      const onAbort = () => {
        this.removeWaiter(waiter)
        clearTimeout(waiter.timer)
        cleanup()
        reject(
          Object.assign(new Error('Sandbox execution aborted while queued'), {
            code: 'SANDBOX_QUEUE_ABORTED',
            statusCode: 499,
          }),
        )
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.enqueueWaiter(waiter)
    })
  }

  updateLimits(
    patch: Partial<
      Pick<SandboxQueueLimits, 'maxConcurrentGlobal' | 'maxConcurrentPerUser' | 'maxQueuedGlobal' | 'queueTimeoutMs'>
    >,
  ): SandboxQueueLimits {
    if (
      patch.maxConcurrentGlobal !== undefined &&
      Number.isFinite(patch.maxConcurrentGlobal) &&
      patch.maxConcurrentGlobal >= 1
    ) {
      this.limits.maxConcurrentGlobal = Math.min(64, Math.floor(patch.maxConcurrentGlobal))
    }
    if (
      patch.maxConcurrentPerUser !== undefined &&
      Number.isFinite(patch.maxConcurrentPerUser) &&
      patch.maxConcurrentPerUser >= 1
    ) {
      this.limits.maxConcurrentPerUser = Math.min(32, Math.floor(patch.maxConcurrentPerUser))
    }
    if (
      patch.maxQueuedGlobal !== undefined &&
      Number.isFinite(patch.maxQueuedGlobal) &&
      patch.maxQueuedGlobal >= 0
    ) {
      this.limits.maxQueuedGlobal = Math.min(1024, Math.floor(patch.maxQueuedGlobal))
    }
    if (
      patch.queueTimeoutMs !== undefined &&
      Number.isFinite(patch.queueTimeoutMs) &&
      patch.queueTimeoutMs >= 100
    ) {
      this.limits.queueTimeoutMs = Math.min(300_000, Math.floor(patch.queueTimeoutMs))
    }
    this.drain()
    return { ...this.limits }
  }

  getSnapshot(): SandboxQueueSnapshot {
    const perUserQueued: Record<string, number> = {}
    for (const [uid, list] of this.waitersByUser.entries()) {
      if (list.length > 0) perUserQueued[uid] = list.length
    }
    return {
      limits: { ...this.limits },
      running: this.runningGlobal,
      queued: this.queuedGlobal,
      queuedUsers: this.waitersByUser.size,
      totalAdmitted: this.totalAdmitted,
      totalQueued: this.totalQueued,
      totalTimedOut: this.totalTimedOut,
      totalRejectedFull: this.totalRejectedFull,
      perUserRunning: Object.fromEntries(this.runningPerUser.entries()),
      perUserQueued,
    }
  }
}
