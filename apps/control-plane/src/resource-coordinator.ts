import {
  buildServiceAuthHeaders,
  logWarn,
  type LiveNodeHeartbeat,
  type RedisClusterBus,
} from '@dsh-server/cluster-core'
import type { DshServerStore } from '@dsh-server/storage-pg'
import type { AutoscaledContainerInfo, ElasticNodeScaler, ScalerAvailability } from './docker-scaler.js'

export type ResourceRegime = 'balanced' | 'sandbox_pressure' | 'worker_pressure' | 'contention'

export interface AutoscalerConfig {
  enabled: boolean
  tickIntervalMs: number
  minWorkers: number
  maxWorkers: number
  sandboxMinSlots: number
  sandboxBaseSlots: number
  sandboxMaxSlots: number
  sandboxPerUserMin: number
  sandboxPerUserMax: number
  workerScaleUpElP99Ms: number
  workerScaleUpAgentsPerWorker: number
  workerScaleUpUsersPerWorker: number
  workerScaleUpConsecutiveTicks: number
  workerScaleDownConsecutiveTicks: number
  workerScaleUpCooldownMs: number
  workerScaleDownCooldownMs: number
  hostContentionCpuPct: number
  hostContentionMemPct: number
}

export const DEFAULT_AUTOSCALE_CONFIG: AutoscalerConfig = {
  enabled: process.env.DSH_AUTOSCALE_ENABLED !== 'false',
  tickIntervalMs: Math.max(2_000, Number(process.env.DSH_AUTOSCALE_TICK_MS ?? 5_000)),
  minWorkers: Math.max(1, Number(process.env.DSH_AUTOSCALE_MIN_WORKERS ?? 2)),
  maxWorkers: Math.max(2, Number(process.env.DSH_AUTOSCALE_MAX_WORKERS ?? 5)),
  sandboxMinSlots: Math.max(1, Number(process.env.DSH_AUTOSCALE_SBX_MIN_SLOTS ?? 3)),
  sandboxBaseSlots: Math.max(2, Number(process.env.DSH_AUTOSCALE_SBX_BASE_SLOTS ?? 6)),
  sandboxMaxSlots: Math.max(4, Number(process.env.DSH_AUTOSCALE_SBX_MAX_SLOTS ?? 12)),
  sandboxPerUserMin: Math.max(1, Number(process.env.DSH_AUTOSCALE_SBX_PER_USER_MIN ?? 2)),
  sandboxPerUserMax: Math.max(2, Number(process.env.DSH_AUTOSCALE_SBX_PER_USER_MAX ?? 4)),
  workerScaleUpElP99Ms: Number(process.env.DSH_AUTOSCALE_WORKER_EL_P99_MS ?? 80),
  workerScaleUpAgentsPerWorker: Number(process.env.DSH_AUTOSCALE_WORKER_AGENTS_PER_NODE ?? 10),
  workerScaleUpUsersPerWorker: Number(process.env.DSH_AUTOSCALE_WORKER_USERS_PER_NODE ?? 8),
  workerScaleUpConsecutiveTicks: Math.max(1, Number(process.env.DSH_AUTOSCALE_UP_TICKS ?? 3)),
  workerScaleDownConsecutiveTicks: Math.max(2, Number(process.env.DSH_AUTOSCALE_DOWN_TICKS ?? 24)),
  workerScaleUpCooldownMs: Math.max(5_000, Number(process.env.DSH_AUTOSCALE_UP_COOLDOWN_MS ?? 45_000)),
  workerScaleDownCooldownMs: Math.max(10_000, Number(process.env.DSH_AUTOSCALE_DOWN_COOLDOWN_MS ?? 120_000)),
  hostContentionCpuPct: Number(process.env.DSH_AUTOSCALE_CONTENTION_CPU_PCT ?? 82),
  hostContentionMemPct: Number(process.env.DSH_AUTOSCALE_CONTENTION_MEM_PCT ?? 80),
}

export interface PolicyState {
  highWorkerTicks: number
  lowWorkerTicks: number
  lastWorkerScaleUpAt: number
  lastWorkerScaleDownAt: number
  lastSandboxAdjustAt: number
}

export function createInitialPolicyState(): PolicyState {
  return {
    highWorkerTicks: 0,
    lowWorkerTicks: 0,
    lastWorkerScaleUpAt: 0,
    lastWorkerScaleDownAt: 0,
    lastSandboxAdjustAt: 0,
  }
}

export interface PolicyInput {
  now: number
  config: AutoscalerConfig
  state: PolicyState
  nodes: readonly LiveNodeHeartbeat[]
  autoscaledWorkerIds: readonly string[]
}

export interface PolicyDecision {
  regime: ResourceRegime
  scaleWorker: 'up' | 'down' | 'none'
  sandboxTargetGlobal: number | null
  sandboxTargetPerUser: number | null
  workerBootLimit: number | null
  rebalanceSourceNodeId?: string
  rebalanceMaxUsers?: number
  drainTargetNodeId?: string
  reason: string
  metrics: {
    hostCpuPct: number
    hostMemPct: number
    onlineWorkers: number
    onlineSandboxes: number
    maxWorkerElP99Ms: number
    avgAgentsPerWorker: number
    avgUsersPerWorker: number
    totalSandboxRunning: number
    totalSandboxQueued: number
    currentSandboxMaxGlobal: number
    maxSandboxUtil: number
    maxSandboxQueueWaitP95Ms: number
  }
  nextState: PolicyState
}

function readSandboxLimitGlobal(n: LiveNodeHeartbeat, fallback: number): number {
  const meta = n.metadata as
    | { limits?: { maxConcurrentGlobal?: unknown }; maxConcurrentGlobal?: unknown }
    | undefined
  const v =
    typeof meta?.limits?.maxConcurrentGlobal === 'number'
      ? meta.limits.maxConcurrentGlobal
      : typeof meta?.maxConcurrentGlobal === 'number'
        ? meta.maxConcurrentGlobal
        : fallback
  return v >= 1 ? Math.floor(v) : fallback
}

function readSandboxWaitP95(n: LiveNodeHeartbeat): number {
  const meta = n.metadata as { queueWaitP95Ms?: unknown } | undefined
  return typeof meta?.queueWaitP95Ms === 'number' && Number.isFinite(meta.queueWaitP95Ms) ? meta.queueWaitP95Ms : 0
}

/**
 * Pure deterministic bidirectional resource coordination policy (INV-3, INV-4, INV-7 single source of truth).
 *
 * Governs all 4 operating regimes:
 *   1. `contention`       — Host CPU >= 82% or RAM >= 80%: clamp Sandbox -> min slots & bootLimit -> 1 first;
 *                           strictly obeys INV-3 (never scales Workers when Worker EL p99 is calm!).
 *   2. `worker_pressure`  — Workers saturated (high EL p99 / high agents / high users): reclaim Sandbox -> base,
 *                           scale Worker UP after sustained ticks + cooldown, and trigger INV-1 soft_rebalance_idle.
 *   3. `sandbox_pressure` — Workers calm while Sandboxes queued/busy: step Sandbox slots UP toward max (INV-4)
 *                           without falsely scaling Workers (INV-3).
 *   4. `balanced`         — Restore normal bootLimit, gently drift idle Sandboxes back to base, and scale down
 *                           excess autoscaled Workers (ONLY `dsh.autoscaled=true`, never base HA nodes!) after calm window.
 */
export function evaluateResourcePolicy(input: PolicyInput): PolicyDecision {
  const { now, config, nodes } = input
  const nextState: PolicyState = { ...input.state }

  const workers = nodes.filter((n) => n.nodeRole === 'worker' && n.status === 'online' && n.tier === 'shared')
  const sandboxes = nodes.filter((n) => n.nodeRole === 'sandbox' && n.status === 'online')
  const autoscaledSet = new Set(input.autoscaledWorkerIds)

  const hostCpuPct = nodes.length > 0 ? Math.max(...nodes.map((n) => Number(n.cpuPct) || 0)) : 0
  const hostMemPct = nodes.length > 0 ? Math.max(...nodes.map((n) => Number(n.memPct) || 0)) : 0
  const hostCores = nodes.length > 0 ? Math.max(...nodes.map((n) => Number(n.cpuCores) || 2)) : 4

  const maxWorkerElP99Ms = workers.length > 0 ? Math.max(...workers.map((w) => Number(w.eventLoopP99Ms) || 0)) : 0
  const totalAgents = workers.reduce((s, w) => s + (Number(w.activeAgents) || 0), 0)
  const totalUsers = workers.reduce((s, w) => s + (Number(w.activeUsers) || 0), 0)
  const avgAgentsPerWorker = workers.length > 0 ? Math.round((totalAgents / workers.length) * 100) / 100 : 0
  const avgUsersPerWorker = workers.length > 0 ? Math.round((totalUsers / workers.length) * 100) / 100 : 0

  const totalSandboxRunning = sandboxes.reduce((s, sb) => s + (Number(sb.activeSandboxes) || 0), 0)
  const totalSandboxQueued = sandboxes.reduce((s, sb) => s + (Number(sb.sandboxQueued) || 0), 0)
  const sbxLimits = sandboxes.map((sb) => readSandboxLimitGlobal(sb, config.sandboxBaseSlots))
  const currentSandboxMaxGlobal = sbxLimits.length > 0 ? Math.max(...sbxLimits) : config.sandboxBaseSlots
  const currentSandboxMinGlobal = sbxLimits.length > 0 ? Math.min(...sbxLimits) : config.sandboxBaseSlots
  const maxSandboxUtil =
    sandboxes.length > 0
      ? Math.max(
          ...sandboxes.map((sb) => {
            const cap = readSandboxLimitGlobal(sb, config.sandboxBaseSlots)
            return cap > 0 ? (Number(sb.activeSandboxes) || 0) / cap : 0
          }),
        )
      : 0
  const maxSandboxQueueWaitP95Ms =
    sandboxes.length > 0 ? Math.max(...sandboxes.map((sb) => readSandboxWaitP95(sb))) : 0

  const metrics = {
    hostCpuPct,
    hostMemPct,
    onlineWorkers: workers.length,
    onlineSandboxes: sandboxes.length,
    maxWorkerElP99Ms,
    avgAgentsPerWorker,
    avgUsersPerWorker,
    totalSandboxRunning,
    totalSandboxQueued,
    currentSandboxMaxGlobal,
    maxSandboxUtil: Math.round(maxSandboxUtil * 100) / 100,
    maxSandboxQueueWaitP95Ms,
  }

  const workerGenuinelyBusy =
    maxWorkerElP99Ms >= config.workerScaleUpElP99Ms ||
    avgAgentsPerWorker >= config.workerScaleUpAgentsPerWorker ||
    avgUsersPerWorker >= config.workerScaleUpUsersPerWorker

  const workerCalmForSandboxYield =
    maxWorkerElP99Ms < Math.max(40, Math.floor(config.workerScaleUpElP99Ms * 0.5)) &&
    avgAgentsPerWorker < Math.max(4, config.workerScaleUpAgentsPerWorker * 0.6)

  const sandboxNeedsMoreSlots =
    sandboxes.length > 0 &&
    (totalSandboxQueued > 0 || maxSandboxUtil >= 0.7 || maxSandboxQueueWaitP95Ms >= 500)

  const defaultBootLimit = Math.max(2, Math.min(4, Math.floor(hostCores / 2)))

  // Pick busiest worker for gentle idle rebalance if scaling up
  const pickRebalanceSource = (): { id: string; maxUsers: number } | undefined => {
    const sorted = [...workers].sort((a, b) => b.activeUsers - a.activeUsers || b.eventLoopP99Ms - a.eventLoopP99Ms)
    const busiest = sorted[0]
    if (!busiest || busiest.activeUsers < 2) return undefined
    return { id: busiest.nodeId, maxUsers: Math.max(1, Math.floor(busiest.activeUsers / 3)) }
  }

  // ── REGIME 1: HOST CONTENTION (CPU >= 82% or RAM >= 80%) ──
  if (hostCpuPct >= config.hostContentionCpuPct || hostMemPct >= config.hostContentionMemPct) {
    nextState.lowWorkerTicks = 0
    const nextSbxSlots = Math.max(
      config.sandboxMinSlots,
      Math.min(config.sandboxBaseSlots, currentSandboxMaxGlobal - 2),
    )

    // INV-3 HARD GUARD: High host CPU caused by Sandbox while Worker EL p99 is calm -> NEVER scale Workers!
    if (!workerGenuinelyBusy) {
      nextState.highWorkerTicks = 0
      return {
        regime: 'contention',
        scaleWorker: 'none',
        sandboxTargetGlobal: sandboxes.length > 0 ? nextSbxSlots : null,
        sandboxTargetPerUser: sandboxes.length > 0 ? config.sandboxPerUserMin : null,
        workerBootLimit: 1,
        reason: `Host contention (CPU=${hostCpuPct}% RAM=${hostMemPct}%) with calm Workers (elP99=${maxWorkerElP99Ms}ms): clamped Sandbox->${nextSbxSlots} & bootLimit=1 (INV-3 suppressed Worker scale-up)`,
        metrics,
        nextState,
      }
    }

    // Genuine Worker saturation under CPU contention: only scale Worker if RAM has safe headroom (<75%)
    nextState.highWorkerTicks += 1
    const canScaleUp =
      hostMemPct < 75 &&
      workers.length < config.maxWorkers &&
      nextState.highWorkerTicks >= config.workerScaleUpConsecutiveTicks &&
      now - nextState.lastWorkerScaleUpAt >= config.workerScaleUpCooldownMs

    if (canScaleUp) {
      nextState.highWorkerTicks = 0
      nextState.lastWorkerScaleUpAt = now
      const rebal = pickRebalanceSource()
      return {
        regime: 'contention',
        scaleWorker: 'up',
        sandboxTargetGlobal: sandboxes.length > 0 ? config.sandboxMinSlots : null,
        sandboxTargetPerUser: sandboxes.length > 0 ? config.sandboxPerUserMin : null,
        workerBootLimit: 1,
        rebalanceSourceNodeId: rebal?.id,
        rebalanceMaxUsers: rebal?.maxUsers,
        reason: `Contention with genuine Worker saturation (elP99=${maxWorkerElP99Ms}ms, RAM=${hostMemPct}%<75%): clamped Sandbox->${config.sandboxMinSlots}, scaling Worker UP`,
        metrics,
        nextState,
      }
    }

    return {
      regime: 'contention',
      scaleWorker: 'none',
      sandboxTargetGlobal: sandboxes.length > 0 ? config.sandboxMinSlots : null,
      sandboxTargetPerUser: sandboxes.length > 0 ? config.sandboxPerUserMin : null,
      workerBootLimit: 1,
      reason: `Host contention (CPU=${hostCpuPct}% RAM=${hostMemPct}%): clamped Sandbox->${config.sandboxMinSlots} & bootLimit=1 to protect live sessions`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 2: WORKER PRESSURE ──
  if (workerGenuinelyBusy) {
    nextState.highWorkerTicks += 1
    nextState.lowWorkerTicks = 0

    // Reclaim excess Sandbox slots back to base when Workers need CPU
    const reclaimSandbox =
      sandboxes.length > 0 && currentSandboxMaxGlobal > config.sandboxBaseSlots
        ? config.sandboxBaseSlots
        : null

    const canScaleUp =
      hostMemPct < 78 &&
      workers.length < config.maxWorkers &&
      nextState.highWorkerTicks >= config.workerScaleUpConsecutiveTicks &&
      now - nextState.lastWorkerScaleUpAt >= config.workerScaleUpCooldownMs

    if (canScaleUp) {
      nextState.highWorkerTicks = 0
      nextState.lastWorkerScaleUpAt = now
      const rebal = pickRebalanceSource()
      return {
        regime: 'worker_pressure',
        scaleWorker: 'up',
        sandboxTargetGlobal: reclaimSandbox,
        sandboxTargetPerUser: reclaimSandbox !== null ? Math.min(config.sandboxPerUserMax, 3) : null,
        workerBootLimit: null,
        rebalanceSourceNodeId: rebal?.id,
        rebalanceMaxUsers: rebal?.maxUsers,
        reason: `Sustained Worker pressure (elP99=${maxWorkerElP99Ms}ms, avgAgents=${avgAgentsPerWorker}, avgUsers=${avgUsersPerWorker}): scaling Worker UP (${workers.length}->${workers.length + 1})`,
        metrics,
        nextState,
      }
    }

    return {
      regime: 'worker_pressure',
      scaleWorker: 'none',
      sandboxTargetGlobal: reclaimSandbox,
      sandboxTargetPerUser: reclaimSandbox !== null ? Math.min(config.sandboxPerUserMax, 3) : null,
      workerBootLimit: null,
      reason: `Worker pressure tick ${nextState.highWorkerTicks}/${config.workerScaleUpConsecutiveTicks} (elP99=${maxWorkerElP99Ms}ms, avgAgents=${avgAgentsPerWorker})`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 3: SANDBOX PRESSURE (Workers calm -> yield idle CPU to Sandbox!) ──
  if (workerCalmForSandboxYield && sandboxNeedsMoreSlots && hostCpuPct < 75 && hostMemPct < 75) {
    nextState.highWorkerTicks = 0
    nextState.lowWorkerTicks = 0
    const nextSlots = Math.min(config.sandboxMaxSlots, currentSandboxMinGlobal + 2)
    const changed = nextSlots > currentSandboxMinGlobal
    if (changed) nextState.lastSandboxAdjustAt = now
    return {
      regime: 'sandbox_pressure',
      scaleWorker: 'none',
      sandboxTargetGlobal: changed ? nextSlots : null,
      sandboxTargetPerUser: changed ? config.sandboxPerUserMax : null,
      workerBootLimit: null,
      reason: changed
        ? `Workers calm (elP99=${maxWorkerElP99Ms}ms) & Sandbox busy (queued=${totalSandboxQueued}, util=${Math.round(maxSandboxUtil * 100)}%): raising Sandbox slots -> ${nextSlots}`
        : `Sandbox at max slots (${config.sandboxMaxSlots}) while Workers remain calm`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 4: BALANCED / IDLE RECOVERY & SCALE-DOWN ──
  nextState.highWorkerTicks = 0
  let sandboxTargetGlobal: number | null = null
  let sandboxTargetPerUser: number | null = null
  if (
    sandboxes.length > 0 &&
    totalSandboxRunning === 0 &&
    totalSandboxQueued === 0 &&
    currentSandboxMaxGlobal !== config.sandboxBaseSlots
  ) {
    const step = currentSandboxMaxGlobal > config.sandboxBaseSlots ? -2 : 2
    const drifted =
      step < 0
        ? Math.max(config.sandboxBaseSlots, currentSandboxMaxGlobal + step)
        : Math.min(config.sandboxBaseSlots, currentSandboxMaxGlobal + step)
    if (drifted !== currentSandboxMaxGlobal) {
      sandboxTargetGlobal = drifted
      sandboxTargetPerUser = Math.min(config.sandboxPerUserMax, 3)
    }
  }

  const anyBootThrottled = workers.some((w) => {
    const b = (w.metadata as { maxConcurrentBoots?: unknown } | undefined)?.maxConcurrentBoots
    return typeof b === 'number' && b < defaultBootLimit
  })

  // Scale-down check: ONLY autoscaled Workers (`dsh.autoscaled=true`), NEVER base HA nodes!
  const autoscaledOnline = workers.filter((w) => autoscaledSet.has(w.nodeId))
  const clusterCalmForScaleDown =
    workers.length > config.minWorkers &&
    autoscaledOnline.length > 0 &&
    maxWorkerElP99Ms < 25 &&
    totalAgents <= config.minWorkers * 2 &&
    totalUsers <= config.minWorkers * 3

  if (clusterCalmForScaleDown) {
    nextState.lowWorkerTicks += 1
    const canScaleDown =
      nextState.lowWorkerTicks >= config.workerScaleDownConsecutiveTicks &&
      now - nextState.lastWorkerScaleDownAt >= config.workerScaleDownCooldownMs &&
      now - nextState.lastWorkerScaleUpAt >= config.workerScaleDownCooldownMs

    if (canScaleDown) {
      // Pick least-loaded autoscaled Worker (prefer 0 active agents & lowest users)
      const victim = [...autoscaledOnline].sort(
        (a, b) => a.activeAgents - b.activeAgents || a.activeUsers - b.activeUsers || b.nodeId.localeCompare(a.nodeId),
      )[0]
      if (victim) {
        nextState.lowWorkerTicks = 0
        nextState.lastWorkerScaleDownAt = now
        return {
          regime: 'balanced',
          scaleWorker: 'down',
          drainTargetNodeId: victim.nodeId,
          sandboxTargetGlobal,
          sandboxTargetPerUser,
          workerBootLimit: anyBootThrottled ? defaultBootLimit : null,
          reason: `Sustained low load (${workers.length} workers, totalAgents=${totalAgents}): draining & scaling down autoscaled ${victim.nodeId}`,
          metrics,
          nextState,
        }
      }
    }
  } else {
    nextState.lowWorkerTicks = 0
  }

  return {
    regime: 'balanced',
    scaleWorker: 'none',
    sandboxTargetGlobal,
    sandboxTargetPerUser,
    workerBootLimit: anyBootThrottled ? defaultBootLimit : null,
    reason: `Balanced cluster (CPU=${hostCpuPct}% RAM=${hostMemPct}% workers=${workers.length} elP99=${maxWorkerElP99Ms}ms sbx=${totalSandboxRunning}/${currentSandboxMaxGlobal} q=${totalSandboxQueued})`,
    metrics,
    nextState,
  }
}

export interface CoordinatorAuditEntry {
  ts: string
  regime: ResourceRegime
  action: string
  target?: string
  ok: boolean
  detail: string
}

export interface CoordinatorStatusSnapshot {
  config: AutoscalerConfig
  regime: ResourceRegime
  dockerScaler: ScalerAvailability
  autoscaledWorkers: AutoscaledContainerInfo[]
  lastTickAt: string | null
  lastDecision: PolicyDecision | null
  inFlightScaleOp: string | null
  recentActions: CoordinatorAuditEntry[]
}

export class ClusterResourceCoordinator {
  private config: AutoscalerConfig
  private policyState: PolicyState = createInitialPolicyState()
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private inFlightScaleOp: string | null = null
  private lastTickAt: string | null = null
  private lastDecision: PolicyDecision | null = null
  private lastAvailability: ScalerAvailability = { available: false, socketPath: '/var/run/docker.sock', reason: 'not probed yet' }
  private cachedAutoscaled: AutoscaledContainerInfo[] = []
  private readonly recentActions: CoordinatorAuditEntry[] = []

  constructor(
    private readonly deps: {
      bus: RedisClusterBus
      store: DshServerStore
      scaler: ElasticNodeScaler
      controlPlaneNodeId: string
      initialConfig?: Partial<AutoscalerConfig>
    },
  ) {
    this.config = { ...DEFAULT_AUTOSCALE_CONFIG, ...(deps.initialConfig ?? {}) }
  }

  private recordAction(entry: Omit<CoordinatorAuditEntry, 'ts'>): void {
    const full: CoordinatorAuditEntry = { ts: new Date().toISOString(), ...entry }
    this.recentActions.unshift(full)
    if (this.recentActions.length > 50) this.recentActions.length = 50
    console.log(`[resource-coordinator] [${full.regime}] ${full.action} (${full.target ?? '-'}) ok=${full.ok}: ${full.detail}`)
    void this.deps.store
      .recordAudit({
        actorUserId: null,
        action: `autoscale.${full.action}`,
        targetType: 'cluster',
        targetId: full.target ?? this.deps.controlPlaneNodeId,
        details: { regime: full.regime, ok: full.ok, detail: full.detail },
      })
      .catch((err) => logWarn('resource-coordinator', 'recordAudit failed', err))
  }

  async start(): Promise<void> {
    this.lastAvailability = await this.deps.scaler.isAvailable()
    if (this.lastAvailability.available) {
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => [])
    } else {
      console.log(`[resource-coordinator] Docker scaler degraded: ${this.lastAvailability.reason}`)
    }
    this.scheduleLoop()
  }

  private scheduleLoop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (this.config.enabled) {
        void this.tickOnce().catch((err) => logWarn('resource-coordinator', 'tickOnce failed', err))
      }
    }, this.config.tickIntervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  getConfig(): AutoscalerConfig {
    return { ...this.config }
  }

  updateConfig(patch: Partial<AutoscalerConfig>): AutoscalerConfig {
    const prevTick = this.config.tickIntervalMs
    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled
    if (typeof patch.minWorkers === 'number' && Number.isFinite(patch.minWorkers)) {
      this.config.minWorkers = Math.max(1, Math.min(8, Math.floor(patch.minWorkers)))
    }
    if (typeof patch.maxWorkers === 'number' && Number.isFinite(patch.maxWorkers)) {
      this.config.maxWorkers = Math.max(this.config.minWorkers, Math.min(16, Math.floor(patch.maxWorkers)))
    }
    if (typeof patch.sandboxMinSlots === 'number' && Number.isFinite(patch.sandboxMinSlots)) {
      this.config.sandboxMinSlots = Math.max(1, Math.min(16, Math.floor(patch.sandboxMinSlots)))
    }
    if (typeof patch.sandboxBaseSlots === 'number' && Number.isFinite(patch.sandboxBaseSlots)) {
      this.config.sandboxBaseSlots = Math.max(this.config.sandboxMinSlots, Math.min(24, Math.floor(patch.sandboxBaseSlots)))
    }
    if (typeof patch.sandboxMaxSlots === 'number' && Number.isFinite(patch.sandboxMaxSlots)) {
      this.config.sandboxMaxSlots = Math.max(this.config.sandboxBaseSlots, Math.min(32, Math.floor(patch.sandboxMaxSlots)))
    }
    if (typeof patch.workerScaleUpElP99Ms === 'number' && Number.isFinite(patch.workerScaleUpElP99Ms)) {
      this.config.workerScaleUpElP99Ms = Math.max(20, patch.workerScaleUpElP99Ms)
    }
    if (typeof patch.workerScaleUpAgentsPerWorker === 'number' && Number.isFinite(patch.workerScaleUpAgentsPerWorker)) {
      this.config.workerScaleUpAgentsPerWorker = Math.max(1, patch.workerScaleUpAgentsPerWorker)
    }
    if (typeof patch.workerScaleUpUsersPerWorker === 'number' && Number.isFinite(patch.workerScaleUpUsersPerWorker)) {
      this.config.workerScaleUpUsersPerWorker = Math.max(1, patch.workerScaleUpUsersPerWorker)
    }
    if (typeof patch.workerScaleUpConsecutiveTicks === 'number' && Number.isFinite(patch.workerScaleUpConsecutiveTicks)) {
      this.config.workerScaleUpConsecutiveTicks = Math.max(1, Math.floor(patch.workerScaleUpConsecutiveTicks))
    }
    if (typeof patch.workerScaleDownConsecutiveTicks === 'number' && Number.isFinite(patch.workerScaleDownConsecutiveTicks)) {
      this.config.workerScaleDownConsecutiveTicks = Math.max(1, Math.floor(patch.workerScaleDownConsecutiveTicks))
    }
    if (typeof patch.tickIntervalMs === 'number' && Number.isFinite(patch.tickIntervalMs)) {
      this.config.tickIntervalMs = Math.max(2_000, Math.min(60_000, Math.floor(patch.tickIntervalMs)))
    }
    if (this.config.tickIntervalMs !== prevTick && this.timer) {
      this.scheduleLoop()
    }
    return this.getConfig()
  }

  async getStatus(): Promise<CoordinatorStatusSnapshot> {
    this.lastAvailability = await this.deps.scaler.isAvailable()
    if (this.lastAvailability.available) {
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
    }
    return {
      config: this.getConfig(),
      regime: this.lastDecision?.regime ?? 'balanced',
      dockerScaler: this.lastAvailability,
      autoscaledWorkers: this.cachedAutoscaled,
      lastTickAt: this.lastTickAt,
      lastDecision: this.lastDecision,
      inFlightScaleOp: this.inFlightScaleOp,
      recentActions: [...this.recentActions],
    }
  }

  async applySandboxLimits(opts: {
    sandboxNodeId?: string
    maxConcurrentGlobal?: number
    maxConcurrentPerUser?: number
    reason: string
    regime?: ResourceRegime
  }): Promise<void> {
    await this.deps.bus.publishControl({
      type: 'set_sandbox_limits',
      sandboxNodeId: opts.sandboxNodeId,
      maxConcurrentGlobal: opts.maxConcurrentGlobal,
      maxConcurrentPerUser: opts.maxConcurrentPerUser,
      reason: opts.reason,
    })
    this.recordAction({
      regime: opts.regime ?? this.lastDecision?.regime ?? 'balanced',
      action: 'set_sandbox_limits',
      target: opts.sandboxNodeId ?? 'all-sandboxes',
      ok: true,
      detail: `global=${opts.maxConcurrentGlobal ?? '-'} perUser=${opts.maxConcurrentPerUser ?? '-'} (${opts.reason})`,
    })
  }

  async manualScaleWorker(action: 'up' | 'down', nodeId?: string, reason = 'admin_manual'): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    if (this.inFlightScaleOp) {
      return { ok: false, error: `Another scale operation is already in flight: ${this.inFlightScaleOp}` }
    }
    if (action === 'up') {
      return this.executeWorkerScaleUp(reason, undefined, undefined)
    }
    const target = nodeId ?? this.cachedAutoscaled[this.cachedAutoscaled.length - 1]?.nodeId
    if (!target) {
      return { ok: false, error: 'No autoscaled worker node available to scale down (base worker-1/worker-2 are protected)' }
    }
    return this.executeWorkerScaleDown(target, reason)
  }

  private async pickNextWorkerIndex(nodes: readonly LiveNodeHeartbeat[]): Promise<number> {
    const used = new Set<number>([1, 2])
    const addNum = (id: string) => {
      const m = /^worker-(\d+)$/.exec(id)
      if (m) used.add(Number(m[1]))
    }
    for (const n of nodes) addNum(n.nodeId)
    for (const c of this.cachedAutoscaled) addNum(c.nodeId)
    let idx = 3
    while (used.has(idx) && idx < 50) idx++
    return idx
  }

  private async executeWorkerScaleUp(
    reason: string,
    rebalanceSourceNodeId?: string,
    rebalanceMaxUsers?: number,
  ): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    const nodes = await this.deps.bus.listLiveNodes('worker')
    const onlineWorkers = nodes.filter((n) => n.status === 'online' && n.tier === 'shared')
    if (onlineWorkers.length >= this.config.maxWorkers) {
      return { ok: false, error: `Already at maxWorkers (${onlineWorkers.length}/${this.config.maxWorkers})` }
    }

    this.lastAvailability = await this.deps.scaler.isAvailable()
    if (!this.lastAvailability.available) {
      this.recordAction({
        regime: this.lastDecision?.regime ?? 'worker_pressure',
        action: 'worker_scale_up',
        ok: false,
        detail: `Docker scaler unavailable: ${this.lastAvailability.reason}`,
      })
      return { ok: false, error: this.lastAvailability.reason }
    }

    this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => [])
    const nextIdx = await this.pickNextWorkerIndex(nodes)
    const targetId = `worker-${nextIdx}`
    this.inFlightScaleOp = `scale_up:${targetId}`
    try {
      const res = await this.deps.scaler.scaleUpWorker(nextIdx)
      if (!res.ok) {
        this.recordAction({
          regime: this.lastDecision?.regime ?? 'worker_pressure',
          action: 'worker_scale_up',
          target: targetId,
          ok: false,
          detail: res.error ?? 'scaleUpWorker failed',
        })
        return { ok: false, nodeId: targetId, error: res.error }
      }

      this.recordAction({
        regime: this.lastDecision?.regime ?? 'worker_pressure',
        action: 'worker_scale_up',
        target: res.nodeId,
        ok: true,
        detail: `Spawned ${res.nodeId} on port ${res.port} (${reason})`,
      })

      // Wait briefly in background for new Worker heartbeat, then trigger INV-1 soft_rebalance_idle on busiest Worker
      if (rebalanceSourceNodeId && (rebalanceMaxUsers ?? 0) > 0) {
        void (async () => {
          const deadline = Date.now() + 25_000
          while (Date.now() < deadline) {
            const hb = await this.deps.bus.getNode(res.nodeId).catch(() => null)
            if (hb && hb.status === 'online') {
              await this.deps.bus.publishControl({
                type: 'soft_rebalance_idle',
                sourceNodeId: rebalanceSourceNodeId,
                maxUsers: rebalanceMaxUsers!,
                reason: `new_worker_ready:${res.nodeId}`,
              })
              this.recordAction({
                regime: this.lastDecision?.regime ?? 'worker_pressure',
                action: 'soft_rebalance_idle',
                target: rebalanceSourceNodeId,
                ok: true,
                detail: `Requested gentle idle rebalance (maxUsers=${rebalanceMaxUsers}) toward new ${res.nodeId}`,
              })
              return
            }
            await new Promise((r) => setTimeout(r, 1_000))
          }
        })().catch((err) => logWarn('resource-coordinator', 'post-scale rebalance wait failed', err))
      }

      return { ok: true, nodeId: res.nodeId }
    } finally {
      this.inFlightScaleOp = null
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
    }
  }

  private async executeWorkerScaleDown(
    targetNodeId: string,
    reason: string,
  ): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    this.inFlightScaleOp = `scale_down:${targetNodeId}`
    try {
      // 1. Drain target Worker gracefully first (INV-1: wait for activeTurns to reach 0)
      await this.deps.bus.publishControl({ type: 'drain_node', nodeId: targetNodeId })
      const hb = await this.deps.bus.getNode(targetNodeId).catch(() => null)
      if (hb) {
        await fetch(`${hb.endpointUrl}/internal/drain`, {
          method: 'POST',
          headers: buildServiceAuthHeaders(),
        }).catch((err) => logWarn('resource-coordinator', `Direct /internal/drain on ${targetNodeId} failed`, err))
      }

      // Wait up to 30s for activeAgents & activeUsers to reach 0
      const drainDeadline = Date.now() + 30_000
      while (Date.now() < drainDeadline) {
        const cur = await this.deps.bus.getNode(targetNodeId).catch(() => null)
        if (!cur || (cur.activeAgents === 0 && cur.activeUsers === 0)) break
        await new Promise((r) => setTimeout(r, 1_000))
      }

      const res = await this.deps.scaler.scaleDownWorker(targetNodeId)
      if (res.ok) {
        await this.deps.bus.removeNode(targetNodeId).catch(() => {})
      }
      this.recordAction({
        regime: this.lastDecision?.regime ?? 'balanced',
        action: 'worker_scale_down',
        target: targetNodeId,
        ok: res.ok,
        detail: res.ok ? `Drained & removed autoscaled ${targetNodeId} (${reason})` : (res.error ?? 'scaleDownWorker failed'),
      })
      return { ok: res.ok, nodeId: targetNodeId, error: res.error }
    } finally {
      this.inFlightScaleOp = null
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
    }
  }

  async tickOnce(): Promise<PolicyDecision> {
    if (this.ticking && this.lastDecision) return this.lastDecision
    this.ticking = true
    try {
      const nodes = await this.deps.bus.listLiveNodes()
      this.lastAvailability = await this.deps.scaler.isAvailable()
      if (this.lastAvailability.available) {
        this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
      }

      const decision = evaluateResourcePolicy({
        now: Date.now(),
        config: this.config,
        state: this.policyState,
        nodes,
        autoscaledWorkerIds: this.cachedAutoscaled.map((c) => c.nodeId),
      })
      this.policyState = decision.nextState
      this.lastDecision = decision
      this.lastTickAt = new Date().toISOString()

      // Execute dynamic knobs (Sandbox slots + Worker boot limit)
      if (decision.sandboxTargetGlobal !== null) {
        await this.applySandboxLimits({
          maxConcurrentGlobal: decision.sandboxTargetGlobal,
          maxConcurrentPerUser: decision.sandboxTargetPerUser ?? undefined,
          reason: decision.reason,
          regime: decision.regime,
        })
      }

      if (decision.workerBootLimit !== null) {
        await this.deps.bus.publishControl({
          type: 'set_worker_boot_limit',
          maxConcurrentBoots: decision.workerBootLimit,
          reason: decision.reason,
        })
        this.recordAction({
          regime: decision.regime,
          action: 'set_worker_boot_limit',
          target: 'all-workers',
          ok: true,
          detail: `maxConcurrentBoots=${decision.workerBootLimit} (${decision.reason})`,
        })
      }

      // Execute elastic Worker scale-up / scale-down if not already running a scale operation
      if (!this.inFlightScaleOp) {
        if (decision.scaleWorker === 'up') {
          void this.executeWorkerScaleUp(
            decision.reason,
            decision.rebalanceSourceNodeId,
            decision.rebalanceMaxUsers,
          ).catch((err) => logWarn('resource-coordinator', 'executeWorkerScaleUp failed', err))
        } else if (decision.scaleWorker === 'down' && decision.drainTargetNodeId) {
          void this.executeWorkerScaleDown(decision.drainTargetNodeId, decision.reason).catch((err) =>
            logWarn('resource-coordinator', 'executeWorkerScaleDown failed', err),
          )
        }
      }

      return decision
    } finally {
      this.ticking = false
    }
  }
}

function promLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/**
 * Standard Prometheus text exposition format (`text/plain; version=0.0.4`) for K8s HPA / GCP MIG / Grafana integration.
 */
export function renderPrometheusMetrics(
  nodes: readonly LiveNodeHeartbeat[],
  status: CoordinatorStatusSnapshot,
): string {
  const lines: string[] = []
  const byRole = new Map<string, number>()
  for (const n of nodes) {
    if (n.status === 'online') {
      byRole.set(n.nodeRole, (byRole.get(n.nodeRole) ?? 0) + 1)
    }
  }

  lines.push('# HELP dsh_cluster_online_nodes Online cluster nodes grouped by role')
  lines.push('# TYPE dsh_cluster_online_nodes gauge')
  for (const role of ['gateway', 'worker', 'sandbox', 'control-plane']) {
    lines.push(`dsh_cluster_online_nodes{role="${role}"} ${byRole.get(role) ?? 0}`)
  }

  lines.push('# HELP dsh_node_cpu_percent Reported host/container CPU usage percentage')
  lines.push('# TYPE dsh_node_cpu_percent gauge')
  lines.push('# HELP dsh_node_memory_percent Reported host/container memory usage percentage')
  lines.push('# TYPE dsh_node_memory_percent gauge')
  lines.push('# HELP dsh_node_rss_megabytes Node.js process RSS in MB')
  lines.push('# TYPE dsh_node_rss_megabytes gauge')
  lines.push('# HELP dsh_worker_event_loop_p99_ms Worker Node.js event loop p99 delay in ms')
  lines.push('# TYPE dsh_worker_event_loop_p99_ms gauge')
  lines.push('# HELP dsh_worker_active_users Active loaded UserHost count per Worker')
  lines.push('# TYPE dsh_worker_active_users gauge')
  lines.push('# HELP dsh_worker_active_agents Active in-flight Agent turns per Worker')
  lines.push('# TYPE dsh_worker_active_agents gauge')
  lines.push('# HELP dsh_sandbox_running Currently executing bwrap sandboxes per Sandbox Runner')
  lines.push('# TYPE dsh_sandbox_running gauge')
  lines.push('# HELP dsh_sandbox_queued Queued sandbox commands waiting for execution slots')
  lines.push('# TYPE dsh_sandbox_queued gauge')
  lines.push('# HELP dsh_sandbox_limit_global Dynamic maxConcurrentGlobal slot ceiling per Sandbox Runner')
  lines.push('# TYPE dsh_sandbox_limit_global gauge')
  lines.push('# HELP dsh_sandbox_queue_wait_p95_ms Sandbox execution queue wait p95 latency in ms')
  lines.push('# TYPE dsh_sandbox_queue_wait_p95_ms gauge')
  lines.push('# HELP dsh_gateway_load_shed_total Total non-admin requests shed with 503 under worker overload')
  lines.push('# TYPE dsh_gateway_load_shed_total counter')
  lines.push('# HELP dsh_gateway_login_rate_limited_total Total login burst requests rejected with 429')
  lines.push('# TYPE dsh_gateway_login_rate_limited_total counter')

  for (const n of nodes) {
    const id = promLabel(n.nodeId)
    const role = promLabel(n.nodeRole)
    lines.push(`dsh_node_cpu_percent{node="${id}",role="${role}"} ${Number(n.cpuPct) || 0}`)
    lines.push(`dsh_node_memory_percent{node="${id}",role="${role}"} ${Number(n.memPct) || 0}`)
    lines.push(`dsh_node_rss_megabytes{node="${id}",role="${role}"} ${Number(n.nodeRssMb) || 0}`)

    if (n.nodeRole === 'worker') {
      lines.push(`dsh_worker_event_loop_p99_ms{node="${id}"} ${Number(n.eventLoopP99Ms) || 0}`)
      lines.push(`dsh_worker_active_users{node="${id}"} ${Number(n.activeUsers) || 0}`)
      lines.push(`dsh_worker_active_agents{node="${id}"} ${Number(n.activeAgents) || 0}`)
    } else if (n.nodeRole === 'sandbox') {
      const lim = readSandboxLimitGlobal(n, status.config.sandboxBaseSlots)
      const waitP95 = readSandboxWaitP95(n)
      lines.push(`dsh_sandbox_running{node="${id}"} ${Number(n.activeSandboxes) || 0}`)
      lines.push(`dsh_sandbox_queued{node="${id}"} ${Number(n.sandboxQueued) || 0}`)
      lines.push(`dsh_sandbox_limit_global{node="${id}"} ${lim}`)
      lines.push(`dsh_sandbox_queue_wait_p95_ms{node="${id}"} ${waitP95}`)
    } else if (n.nodeRole === 'gateway') {
      const meta = (n.metadata ?? {}) as { totalLoadShed?: unknown; totalLoginRateLimited?: unknown }
      lines.push(`dsh_gateway_load_shed_total{node="${id}"} ${Number(meta.totalLoadShed) || 0}`)
      lines.push(`dsh_gateway_login_rate_limited_total{node="${id}"} ${Number(meta.totalLoginRateLimited) || 0}`)
    }
  }

  lines.push('# HELP dsh_autoscaler_regime_info Active bidirectional resource coordination regime (1 = active)')
  lines.push('# TYPE dsh_autoscaler_regime_info gauge')
  for (const r of ['balanced', 'sandbox_pressure', 'worker_pressure', 'contention'] as const) {
    lines.push(`dsh_autoscaler_regime_info{regime="${r}"} ${status.regime === r ? 1 : 0}`)
  }
  lines.push('# HELP dsh_autoscaler_workers_bounds Configured min/max elastic Worker bounds')
  lines.push('# TYPE dsh_autoscaler_workers_bounds gauge')
  lines.push(`dsh_autoscaler_workers_bounds{bound="min"} ${status.config.minWorkers}`)
  lines.push(`dsh_autoscaler_workers_bounds{bound="max"} ${status.config.maxWorkers}`)
  lines.push(`dsh_autoscaler_workers_bounds{bound="autoscaled_live"} ${status.autoscaledWorkers.length}`)

  return lines.join('\n') + '\n'
}
