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
  requestCount: number
  totalTokens: number
  fetchedAt: number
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
  private totalWsConnections = 0

  public globalLimits: GlobalLimits

  constructor(
    private readonly store: DshServerStore,
    limits?: Partial<GlobalLimits>,
  ) {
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

  getTotalActiveAgents(): number {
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

  async getDailyUsageCached(userId: string): Promise<{ requestCount: number; totalTokens: number }> {
    const cached = this.dailyCache.get(userId)
    if (cached && Date.now() - cached.fetchedAt < 5_000) {
      return { requestCount: cached.requestCount, totalTokens: cached.totalTokens }
    }
    const fresh = await this.store.getDailyUsage(userId)
    this.dailyCache.set(userId, { ...fresh, fetchedAt: Date.now() })
    return fresh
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
    if (cached) {
      cached.requestCount += requests
      cached.totalTokens += tokens
    }
  }

  async admitRootSession(
    user: Pick<UserRecord, 'id' | 'role'>,
    quota: UserQuota,
    sessionId: string,
  ): Promise<AdmissionResult> {
    const existingSet = this.userRootSessions.get(user.id)
    if (existingSet?.has(sessionId)) {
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
    return { allowed: true }
  }

  releaseRootSession(userId: string, sessionId: string): void {
    const set = this.userRootSessions.get(userId)
    if (set) {
      set.delete(sessionId)
      if (set.size === 0) this.userRootSessions.delete(userId)
    }
    const trees = this.userSubagents.get(userId)
    if (trees) {
      trees.delete(sessionId)
      if (trees.size === 0) this.userSubagents.delete(userId)
    }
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
