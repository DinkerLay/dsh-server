import {
  buildServiceAuthHeaders,
  logWarn,
  readNodeSandboxProfile,
  type LiveNodeHeartbeat,
  type RedisClusterBus,
  type SandboxProfile,
} from '@dsh-server/cluster-core'
import type { DshServerStore } from '@dsh-server/storage-pg'
import type { AutoscaledContainerInfo, ElasticNodeScaler, ScalerAvailability } from './docker-scaler.js'

export type ResourceRegime = 'balanced' | 'sandbox_pressure' | 'worker_pressure' | 'contention'

export interface AutoscalerConfig {
  enabled: boolean
  /** True when Sandbox nodes run on a separate host/VM (split-VM VPC mode) rather than sharing Worker CPU/RAM. */
  separateSandboxHost: boolean
  tickIntervalMs: number
  minWorkers: number
  maxWorkers: number
  sandboxMinSlots: number
  sandboxBaseSlots: number
  sandboxMaxSlots: number
  sandboxPerUserMin: number
  sandboxPerUserMax: number
  lightSandboxMinSlots?: number
  lightSandboxBaseSlots?: number
  lightSandboxMaxSlots?: number
  lightSandboxPerUserMin?: number
  lightSandboxPerUserMax?: number
  unifiedBatchMinSlots?: number
  unifiedBatchBaseSlots?: number
  unifiedBatchMaxSlots?: number
  unifiedBatchPerUserMin?: number
  unifiedBatchPerUserMax?: number
  workerScaleUpElP99Ms: number
  workerScaleUpAgentsPerWorker: number
  workerScaleUpUsersPerWorker: number
  workerScaleUpConsecutiveTicks: number
  workerScaleDownConsecutiveTicks: number
  workerScaleUpCooldownMs: number
  workerScaleDownCooldownMs: number
  hostContentionCpuPct: number
  hostContentionMemPct: number
  /** Consecutive ticks of moderate AppVM contention before clamping bootLimit=1 (default: 2; acute >=90% CPU or >=92% RAM triggers immediately). */
  hostContentionConsecutiveTicks?: number
  /** Consecutive ticks of SandboxVM contention before stepping down slots in split-VM mode (default: 3). */
  sandboxContentionConsecutiveTicks?: number
  /** Cooldown ms after any sandbox slot adjustment before expanding/recovering upward (default: 60_000). */
  sandboxAdjustUpCooldownMs?: number
  /** Cooldown ms after any sandbox slot adjustment before stepping down again (default: 30_000). */
  sandboxAdjustDownCooldownMs?: number
}

function finiteNum(raw: unknown, fallback: number, min?: number, max?: number): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  let v = n
  if (min !== undefined && v < min) v = min
  if (max !== undefined && v > max) v = max
  return v
}

export function readDefaultAutoscaleConfig(env: NodeJS.ProcessEnv = process.env): AutoscalerConfig {
  const minWorkers = Math.floor(finiteNum(env.DSH_AUTOSCALE_MIN_WORKERS, 2, 1, 8))
  const maxWorkers = Math.max(minWorkers, Math.floor(finiteNum(env.DSH_AUTOSCALE_MAX_WORKERS, 5, 1, 16)))
  const sandboxMinSlots = Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_MIN_SLOTS, 4, 1, 16))
  const sandboxBaseSlots = Math.max(
    sandboxMinSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_BASE_SLOTS, 6, 1, 24)),
  )
  const sandboxMaxSlots = Math.max(
    sandboxBaseSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_MAX_SLOTS, 8, 1, 32)),
  )
  const sandboxPerUserMin = Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_PER_USER_MIN, 1, 1, 16))
  const sandboxPerUserMax = Math.max(
    sandboxPerUserMin,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_PER_USER_MAX, 2, 1, 32)),
  )
  const lightSandboxMinSlots = Math.floor(finiteNum(env.DSH_AUTOSCALE_LIGHT_SBX_MIN_SLOTS, 12, 2, 48))
  const lightSandboxBaseSlots = Math.max(
    lightSandboxMinSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_LIGHT_SBX_BASE_SLOTS, 16, 4, 64)),
  )
  const lightSandboxMaxSlots = Math.max(
    lightSandboxBaseSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_LIGHT_SBX_MAX_SLOTS, 24, 4, 64)),
  )
  const lightSandboxPerUserMin = Math.floor(finiteNum(env.DSH_AUTOSCALE_LIGHT_SBX_PER_USER_MIN, 4, 1, 32))
  const lightSandboxPerUserMax = Math.max(
    lightSandboxPerUserMin,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_LIGHT_SBX_PER_USER_MAX, 8, 2, 32)),
  )
  const unifiedBatchMinSlots = Math.floor(finiteNum(env.DSH_AUTOSCALE_UNIFIED_BATCH_MIN_SLOTS, 6, 2, 32))
  const unifiedBatchBaseSlots = Math.max(
    unifiedBatchMinSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_UNIFIED_BATCH_BASE_SLOTS, 8, 2, 32)),
  )
  const unifiedBatchMaxSlots = Math.max(
    unifiedBatchBaseSlots,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_UNIFIED_BATCH_MAX_SLOTS, 10, 2, 48)),
  )
  const unifiedBatchPerUserMin = Math.floor(finiteNum(env.DSH_AUTOSCALE_UNIFIED_BATCH_PER_USER_MIN, 1, 1, 16))
  const unifiedBatchPerUserMax = Math.max(
    unifiedBatchPerUserMin,
    Math.floor(finiteNum(env.DSH_AUTOSCALE_UNIFIED_BATCH_PER_USER_MAX, 2, 1, 32)),
  )
  return {
    enabled: env.DSH_AUTOSCALE_ENABLED !== 'false',
    separateSandboxHost: env.DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST === 'true',
    tickIntervalMs: Math.floor(finiteNum(env.DSH_AUTOSCALE_TICK_MS, 5_000, 2_000, 60_000)),
    minWorkers,
    maxWorkers,
    sandboxMinSlots,
    sandboxBaseSlots,
    sandboxMaxSlots,
    sandboxPerUserMin,
    sandboxPerUserMax,
    lightSandboxMinSlots,
    lightSandboxBaseSlots,
    lightSandboxMaxSlots,
    lightSandboxPerUserMin,
    lightSandboxPerUserMax,
    unifiedBatchMinSlots,
    unifiedBatchBaseSlots,
    unifiedBatchMaxSlots,
    unifiedBatchPerUserMin,
    unifiedBatchPerUserMax,
    workerScaleUpElP99Ms: finiteNum(env.DSH_AUTOSCALE_WORKER_EL_P99_MS, 80, 20),
    workerScaleUpAgentsPerWorker: finiteNum(env.DSH_AUTOSCALE_WORKER_AGENTS_PER_NODE, 10, 1),
    workerScaleUpUsersPerWorker: finiteNum(env.DSH_AUTOSCALE_WORKER_USERS_PER_NODE, 8, 1),
    workerScaleUpConsecutiveTicks: Math.floor(finiteNum(env.DSH_AUTOSCALE_UP_TICKS, 3, 1)),
    workerScaleDownConsecutiveTicks: Math.floor(finiteNum(env.DSH_AUTOSCALE_DOWN_TICKS, 24, 2)),
    workerScaleUpCooldownMs: Math.floor(finiteNum(env.DSH_AUTOSCALE_UP_COOLDOWN_MS, 45_000, 5_000)),
    workerScaleDownCooldownMs: Math.floor(finiteNum(env.DSH_AUTOSCALE_DOWN_COOLDOWN_MS, 120_000, 10_000)),
    hostContentionCpuPct: finiteNum(env.DSH_AUTOSCALE_CONTENTION_CPU_PCT, 82, 50, 99),
    hostContentionMemPct: finiteNum(env.DSH_AUTOSCALE_CONTENTION_MEM_PCT, 80, 50, 99),
    hostContentionConsecutiveTicks: Math.floor(finiteNum(env.DSH_AUTOSCALE_HOST_CONTENTION_TICKS, 2, 1, 10)),
    sandboxContentionConsecutiveTicks: Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_CONTENTION_TICKS, 3, 1, 12)),
    sandboxAdjustUpCooldownMs: Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_UP_COOLDOWN_MS, 60_000, 5_000, 600_000)),
    sandboxAdjustDownCooldownMs: Math.floor(finiteNum(env.DSH_AUTOSCALE_SBX_DOWN_COOLDOWN_MS, 30_000, 5_000, 600_000)),
  }
}

export const DEFAULT_AUTOSCALE_CONFIG: AutoscalerConfig = readDefaultAutoscaleConfig()

export interface PolicyState {
  highWorkerTicks: number
  lowWorkerTicks: number
  hostContentionTicks?: number
  sandboxContentionTicks?: number
  heavyContentionTicks?: number
  lightContentionTicks?: number
  lastWorkerScaleUpAt: number
  lastWorkerScaleDownAt: number
  lastSandboxAdjustAt: number
  lastLightSandboxAdjustAt?: number
}

export function createInitialPolicyState(): PolicyState {
  return {
    highWorkerTicks: 0,
    lowWorkerTicks: 0,
    hostContentionTicks: 0,
    sandboxContentionTicks: 0,
    heavyContentionTicks: 0,
    lightContentionTicks: 0,
    lastWorkerScaleUpAt: 0,
    lastWorkerScaleDownAt: 0,
    lastSandboxAdjustAt: 0,
    lastLightSandboxAdjustAt: 0,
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
  /** Target profile for `sandboxTargetGlobal` (`'unified'` on unified 7-core topology, else `'heavy'`). */
  primarySandboxProfile?: 'heavy' | 'unified'
  sandboxTargetGlobal: number | null
  sandboxTargetPerUser: number | null
  lightSandboxTargetGlobal?: number | null
  lightSandboxTargetPerUser?: number | null
  workerBootLimit: number | null
  rebalanceSourceNodeId?: string
  rebalanceMaxUsers?: number
  drainTargetNodeId?: string
  reason: string
  metrics: {
    hostCpuPct: number
    hostMemPct: number
    sandboxHostCpuPct?: number
    sandboxHostMemPct?: number
    onlineWorkers: number
    onlineSandboxes: number
    onlineLightSandboxes?: number
    onlineHeavySandboxes?: number
    onlineUnifiedSandboxes?: number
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
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback
}

function readBatchLaneField(
  n: LiveNodeHeartbeat,
  field: 'running' | 'queued' | 'queueWaitP95Ms',
): number | undefined {
  const meta = n.metadata as
    | { execClasses?: { batch?: Record<string, unknown> } }
    | undefined
  const v = meta?.execClasses?.batch?.[field]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

function readSandboxWaitP95(n: LiveNodeHeartbeat): number {
  const batchW95 = readNodeSandboxProfile(n) === 'unified' ? readBatchLaneField(n, 'queueWaitP95Ms') : undefined
  if (batchW95 !== undefined) return batchW95
  const meta = n.metadata as { queueWaitP95Ms?: unknown } | undefined
  return typeof meta?.queueWaitP95Ms === 'number' && Number.isFinite(meta.queueWaitP95Ms) ? meta.queueWaitP95Ms : 0
}

/**
 * Pure deterministic bidirectional resource coordination policy (INV-1, INV-3, INV-4, INV-5, INV-7, INV-U5).
 * Evaluates `unified` (or legacy `heavy` + `light`) sandbox pools independently using each tier's own bounds.
 */
export function evaluateResourcePolicy(input: PolicyInput): PolicyDecision {
  const { now, config, nodes } = input
  const nextState: PolicyState = { ...input.state }

  const workers = nodes.filter((n) => n.nodeRole === 'worker' && n.status === 'online' && n.tier === 'shared')
  const allSandboxes = nodes.filter((n) => n.nodeRole === 'sandbox' && n.status === 'online')
  const heavySandboxes = allSandboxes.filter((n) => readNodeSandboxProfile(n) === 'heavy')
  const lightSandboxes = allSandboxes.filter((n) => readNodeSandboxProfile(n) === 'light')
  const unifiedSandboxes = allSandboxes.filter((n) => readNodeSandboxProfile(n) === 'unified')
  const primarySandboxProfile: 'heavy' | 'unified' = unifiedSandboxes.length > 0 ? 'unified' : 'heavy'
  const sandboxes = primarySandboxProfile === 'unified' ? unifiedSandboxes : heavySandboxes
  const appNodes = nodes.filter((n) => n.nodeRole !== 'sandbox')
  const autoscaledSet = new Set(input.autoscaledWorkerIds)
  const effectiveWorkerCount = new Set([...workers.map((w) => w.nodeId), ...input.autoscaledWorkerIds]).size

  const allHostCpuPct = nodes.length > 0 ? Math.max(...nodes.map((n) => finiteNum(n.cpuPct, 0))) : 0
  const allHostMemPct = nodes.length > 0 ? Math.max(...nodes.map((n) => finiteNum(n.memPct, 0))) : 0
  const appHostCpuPct = appNodes.length > 0 ? Math.max(...appNodes.map((n) => finiteNum(n.cpuPct, 0))) : allHostCpuPct
  const appHostMemPct = appNodes.length > 0 ? Math.max(...appNodes.map((n) => finiteNum(n.memPct, 0))) : allHostMemPct
  const sandboxHostCpuPct =
    allSandboxes.length > 0 ? Math.max(...allSandboxes.map((n) => finiteNum(n.cpuPct, 0))) : 0
  const sandboxHostMemPct =
    allSandboxes.length > 0 ? Math.max(...allSandboxes.map((n) => finiteNum(n.memPct, 0))) : 0

  const hostCpuPct = config.separateSandboxHost ? appHostCpuPct : allHostCpuPct
  const hostMemPct = config.separateSandboxHost ? appHostMemPct : allHostMemPct
  const sbxHostCpu = config.separateSandboxHost ? sandboxHostCpuPct : allHostCpuPct
  const sbxHostMem = config.separateSandboxHost ? sandboxHostMemPct : allHostMemPct
  const hostCoresSource = config.separateSandboxHost && appNodes.length > 0 ? appNodes : nodes
  const hostCores = hostCoresSource.length > 0 ? Math.max(...hostCoresSource.map((n) => finiteNum(n.cpuCores, 2, 1))) : 4

  const primaryMinSlots =
    primarySandboxProfile === 'unified' ? (config.unifiedBatchMinSlots ?? 6) : config.sandboxMinSlots
  const primaryBaseSlots = Math.max(
    primaryMinSlots,
    primarySandboxProfile === 'unified' ? (config.unifiedBatchBaseSlots ?? 8) : config.sandboxBaseSlots,
  )
  const primaryMaxSlots = Math.max(
    primaryBaseSlots,
    primarySandboxProfile === 'unified' ? (config.unifiedBatchMaxSlots ?? 10) : config.sandboxMaxSlots,
  )
  const primaryPerUserMin =
    primarySandboxProfile === 'unified' ? (config.unifiedBatchPerUserMin ?? 1) : config.sandboxPerUserMin
  const primaryPerUserMax = Math.max(
    primaryPerUserMin,
    primarySandboxProfile === 'unified' ? (config.unifiedBatchPerUserMax ?? 2) : config.sandboxPerUserMax,
  )
  const sandboxPerUserBase = Math.max(
    primaryPerUserMin,
    Math.min(primaryPerUserMax, Math.floor((primaryPerUserMin + primaryPerUserMax) / 2)),
  )
  const lightMin = config.lightSandboxMinSlots ?? 12
  const lightBase = Math.max(lightMin, config.lightSandboxBaseSlots ?? 16)
  const lightMax = Math.max(lightBase, config.lightSandboxMaxSlots ?? 24)
  const lightPerUserMin = config.lightSandboxPerUserMin ?? 4
  const lightPerUserMax = Math.max(lightPerUserMin, config.lightSandboxPerUserMax ?? 8)
  const lightPerUserBase = Math.max(
    lightPerUserMin,
    Math.min(lightPerUserMax, Math.ceil((lightPerUserMin + lightPerUserMax) / 2)),
  )

  const maxWorkerElP99Ms = workers.length > 0 ? Math.max(...workers.map((w) => finiteNum(w.eventLoopP99Ms, 0))) : 0
  const totalAgents = workers.reduce((s, w) => s + finiteNum(w.activeAgents, 0, 0), 0)
  const totalWs = workers.reduce((s, w) => s + finiteNum(w.activeWs, 0, 0), 0)
  const totalUsers = workers.reduce((s, w) => s + finiteNum(w.activeUsers, 0, 0), 0)
  const avgAgentsPerWorker = workers.length > 0 ? Math.round((totalAgents / workers.length) * 100) / 100 : 0
  const avgUsersPerWorker = workers.length > 0 ? Math.round((totalUsers / workers.length) * 100) / 100 : 0

  const readPrimaryRunning = (sb: LiveNodeHeartbeat): number => {
    if (primarySandboxProfile === 'unified') {
      const b = readBatchLaneField(sb, 'running')
      if (b !== undefined) return b
    }
    return finiteNum(sb.activeSandboxes, 0, 0)
  }
  const readPrimaryQueued = (sb: LiveNodeHeartbeat): number => {
    if (primarySandboxProfile === 'unified') {
      const b = readBatchLaneField(sb, 'queued')
      if (b !== undefined) return b
    }
    return finiteNum(sb.sandboxQueued, 0, 0)
  }

  const totalSandboxRunning = allSandboxes.reduce((s, sb) => s + finiteNum(sb.activeSandboxes, 0, 0), 0)
  const totalSandboxQueued = allSandboxes.reduce((s, sb) => s + finiteNum(sb.sandboxQueued, 0, 0), 0)
  const heavyRunning = sandboxes.reduce((s, sb) => s + readPrimaryRunning(sb), 0)
  const heavyQueued = sandboxes.reduce((s, sb) => s + readPrimaryQueued(sb), 0)
  const sbxLimits = sandboxes.map((sb) => readSandboxLimitGlobal(sb, primaryBaseSlots))
  const currentSandboxMaxGlobal = sbxLimits.length > 0 ? Math.max(...sbxLimits) : primaryBaseSlots
  const currentSandboxMinGlobal = sbxLimits.length > 0 ? Math.min(...sbxLimits) : primaryBaseSlots
  const maxSandboxUtil =
    sandboxes.length > 0
      ? Math.max(
          ...sandboxes.map((sb) => {
            const cap = readSandboxLimitGlobal(sb, primaryBaseSlots)
            return cap > 0 ? readPrimaryRunning(sb) / cap : 0
          }),
        )
      : 0
  const heavyMaxQueueWaitP95Ms =
    sandboxes.length > 0 ? Math.max(...sandboxes.map((sb) => readSandboxWaitP95(sb))) : 0
  const lightMaxQueueWaitP95Ms =
    lightSandboxes.length > 0 ? Math.max(...lightSandboxes.map((sb) => readSandboxWaitP95(sb))) : 0
  const maxSandboxQueueWaitP95Ms = Math.max(heavyMaxQueueWaitP95Ms, lightMaxQueueWaitP95Ms)

  const metrics = {
    hostCpuPct,
    hostMemPct,
    ...(config.separateSandboxHost ? { sandboxHostCpuPct, sandboxHostMemPct } : {}),
    onlineWorkers: workers.length,
    onlineSandboxes: allSandboxes.length,
    onlineLightSandboxes: lightSandboxes.length,
    onlineHeavySandboxes: heavySandboxes.length,
    onlineUnifiedSandboxes: unifiedSandboxes.length,
    maxWorkerElP99Ms,
    avgAgentsPerWorker,
    avgUsersPerWorker,
    totalSandboxRunning,
    totalSandboxQueued,
    currentSandboxMaxGlobal,
    maxSandboxUtil: Math.round(maxSandboxUtil * 100) / 100,
    maxSandboxQueueWaitP95Ms,
  }

  const hasActiveWorkerTraffic = totalWs > 0 || totalAgents > 0
  const workerGenuinelyBusy =
    maxWorkerElP99Ms >= config.workerScaleUpElP99Ms ||
    avgAgentsPerWorker >= config.workerScaleUpAgentsPerWorker ||
    (hasActiveWorkerTraffic && avgUsersPerWorker >= config.workerScaleUpUsersPerWorker)

  const workerCalmForSandboxYield =
    maxWorkerElP99Ms < Math.max(40, Math.floor(config.workerScaleUpElP99Ms * 0.5)) &&
    avgAgentsPerWorker < Math.max(4, config.workerScaleUpAgentsPerWorker * 0.6)

  const readContainerMemPct = (n: LiveNodeHeartbeat): number => {
    const used = Number(n.containerMemUsedMb)
    const lim = Number(n.containerMemLimitMb)
    if (!Number.isFinite(used) || !Number.isFinite(lim) || lim <= 0 || used < 0) return 0
    return Math.round((used / lim) * 1000) / 10
  }

  const hasDedicatedContainerCpu = (n: LiveNodeHeartbeat): boolean =>
    typeof n.containerCpuPct === 'number' &&
    Number.isFinite(n.containerCpuPct) &&
    typeof n.containerCpuLimitCores === 'number' &&
    Number.isFinite(n.containerCpuLimitCores) &&
    n.containerCpuLimitCores > 0 &&
    n.containerCpuLimitCores < finiteNum(n.cpuCores, 1, 1)

  const readTierEffectiveCpuPct = (tierNodes: readonly LiveNodeHeartbeat[]): number => {
    if (tierNodes.length === 0) return 0
    return Math.max(
      ...tierNodes.map((n) => {
        if (hasDedicatedContainerCpu(n)) return Math.max(0, n.containerCpuPct!)
        return config.separateSandboxHost ? finiteNum(n.cpuPct, 0) : allHostCpuPct
      }),
    )
  }

  const readTierDedicatedCpuPct = (tierNodes: readonly LiveNodeHeartbeat[]): number => {
    if (tierNodes.length === 0) return 0
    return Math.max(...tierNodes.map((n) => (hasDedicatedContainerCpu(n) ? Math.max(0, n.containerCpuPct!) : 0)))
  }

  const heavyMaxContainerMemPct =
    sandboxes.length > 0 ? Math.max(...sandboxes.map((sb) => readContainerMemPct(sb))) : 0
  const lightMaxContainerMemPct =
    lightSandboxes.length > 0 ? Math.max(...lightSandboxes.map((sb) => readContainerMemPct(sb))) : 0
  const heavyEffectiveCpu = readTierEffectiveCpuPct(sandboxes)
  const lightEffectiveCpu = readTierEffectiveCpuPct(lightSandboxes)
  const heavyDedicatedCpuPct = readTierDedicatedCpuPct(sandboxes)
  const lightDedicatedCpuPct = readTierDedicatedCpuPct(lightSandboxes)

  // In Split-VM mode, remote sandbox host CPU/RAM and container working-set RAM are debounced by
  // `sandboxContentionConsecutiveTicks`. In Shared-Host mode, host-wide CPU/RAM contention is already
  // governed by `sustainedAppHostContention` (debounced via `hostContentionConsecutiveTicks`) for
  // contractions and `sharedHostUnderContention` for tick-1 expansion blocking; therefore sandbox-local
  // contention in Shared-Host mode checks ONLY container-local working-set RAM or dedicated container CPU.
  const heavyInContentionNow =
    sandboxes.length > 0 &&
    (config.separateSandboxHost
      ? heavyEffectiveCpu >= config.hostContentionCpuPct ||
        sbxHostMem >= config.hostContentionMemPct ||
        heavyMaxContainerMemPct >= config.hostContentionMemPct
      : heavyDedicatedCpuPct >= config.hostContentionCpuPct ||
        heavyMaxContainerMemPct >= config.hostContentionMemPct)
  const lightInContentionNow =
    lightSandboxes.length > 0 &&
    (config.separateSandboxHost
      ? lightEffectiveCpu >= config.hostContentionCpuPct ||
        sbxHostMem >= config.hostContentionMemPct ||
        lightMaxContainerMemPct >= config.hostContentionMemPct
      : lightDedicatedCpuPct >= config.hostContentionCpuPct ||
        lightMaxContainerMemPct >= config.hostContentionMemPct)

  const sbxContentionThreshold = config.separateSandboxHost
    ? Math.max(1, Math.floor(config.sandboxContentionConsecutiveTicks ?? 3))
    : 1
  if (config.separateSandboxHost) {
    const prevHeavyTicks = input.state.heavyContentionTicks ?? input.state.sandboxContentionTicks ?? 0
    const prevLightTicks = input.state.lightContentionTicks ?? input.state.sandboxContentionTicks ?? 0
    nextState.heavyContentionTicks = heavyInContentionNow ? prevHeavyTicks + 1 : 0
    nextState.lightContentionTicks = lightInContentionNow ? prevLightTicks + 1 : 0
    nextState.sandboxContentionTicks = Math.max(nextState.heavyContentionTicks, nextState.lightContentionTicks)
  } else {
    nextState.heavyContentionTicks = 0
    nextState.lightContentionTicks = 0
    nextState.sandboxContentionTicks = 0
  }
  const sustainedHeavyContention = config.separateSandboxHost
    ? heavyInContentionNow && (nextState.heavyContentionTicks ?? 0) >= sbxContentionThreshold
    : heavyInContentionNow
  const sustainedLightContention = config.separateSandboxHost
    ? lightInContentionNow && (nextState.lightContentionTicks ?? 0) >= sbxContentionThreshold
    : lightInContentionNow
  const sustainedSbxContention = sustainedHeavyContention || sustainedLightContention

  // Debounce moderate single-frame AppVM page-cache / CPU spikes via `hostContentionConsecutiveTicks` (default 2);
  // acute saturation (CPU >= 90% or RAM >= 92%) still enters contention immediately on tick 1.
  const appHostContentionNow =
    hostCpuPct >= config.hostContentionCpuPct || hostMemPct >= config.hostContentionMemPct
  const appHostCriticalNow =
    hostCpuPct >= Math.max(90, config.hostContentionCpuPct + 8) ||
    hostMemPct >= Math.max(92, config.hostContentionMemPct + 12)
  const hostContentionThreshold = Math.max(1, Math.floor(config.hostContentionConsecutiveTicks ?? 2))
  nextState.hostContentionTicks = appHostContentionNow ? (input.state.hostContentionTicks ?? 0) + 1 : 0
  const sustainedAppHostContention =
    appHostCriticalNow || (appHostContentionNow && nextState.hostContentionTicks >= hostContentionThreshold)
  const sharedHostUnderContention = !config.separateSandboxHost && appHostContentionNow

  const sbxUpCooldownMs = Math.max(5_000, Math.floor(config.sandboxAdjustUpCooldownMs ?? 60_000))
  const sbxDownCooldownMs = Math.max(5_000, Math.floor(config.sandboxAdjustDownCooldownMs ?? 30_000))
  const expandCpuCap = Math.max(50, config.hostContentionCpuPct - 14) // default 82 -> 68% (14% hysteresis deadband)
  const expandMemCap = Math.max(50, config.hostContentionMemPct - 10) // default 80 -> 70% (10% hysteresis deadband)
  const expandContainerMemCap = Math.min(72, expandMemCap) // always preserves >=10% deadband even when hostContentionMemPct < 72
  // Clock-skew-safe cooldown check (P2-1): if wall clock jumps backwards (`now < lastAt`), never freeze adjustments.
  const cooldownElapsed = (lastAt: number, cooldownMs: number): boolean =>
    lastAt === 0 || now < lastAt || now - lastAt >= cooldownMs
  const lastPrimaryAdjAt = input.state.lastSandboxAdjustAt ?? 0
  const canPrimaryStepUp = cooldownElapsed(lastPrimaryAdjAt, sbxUpCooldownMs)
  const canPrimaryStepDown = cooldownElapsed(lastPrimaryAdjAt, sbxDownCooldownMs)
  const lastLightAdjAt = input.state.lastLightSandboxAdjustAt ?? 0
  const canLightStepUp = cooldownElapsed(lastLightAdjAt, sbxUpCooldownMs)
  const canLightStepDown = cooldownElapsed(lastLightAdjAt, sbxDownCooldownMs)

  const computeLightTarget = (): {
    lightNeedsMoreSlots: boolean
    lightSandboxTargetGlobal: number | null
    lightSandboxTargetPerUser: number | null
  } => {
    if (lightSandboxes.length === 0) {
      return { lightNeedsMoreSlots: false, lightSandboxTargetGlobal: null, lightSandboxTargetPerUser: null }
    }
    const lLimits = lightSandboxes.map((sb) => readSandboxLimitGlobal(sb, lightBase))
    const lMax = Math.max(...lLimits)
    const lMin = Math.min(...lLimits)
    const lRunning = lightSandboxes.reduce((s, sb) => s + finiteNum(sb.activeSandboxes, 0, 0), 0)
    const lQueued = lightSandboxes.reduce((s, sb) => s + finiteNum(sb.sandboxQueued, 0, 0), 0)
    const lUtil = Math.max(
      ...lightSandboxes.map((sb) => {
        const cap = readSandboxLimitGlobal(sb, lightBase)
        return cap > 0 ? finiteNum(sb.activeSandboxes, 0, 0) / cap : 0
      }),
    )
    if (sustainedLightContention || (!config.separateSandboxHost && sustainedAppHostContention)) {
      const target = Math.max(lightMin, Math.min(lightBase, lMax - 4))
      if (canLightStepDown && lLimits.some((v) => v !== target)) {
        nextState.lastLightSandboxAdjustAt = now
        return {
          lightNeedsMoreSlots: false,
          lightSandboxTargetGlobal: target,
          lightSandboxTargetPerUser: Math.min(target, lightPerUserMin),
        }
      }
      return { lightNeedsMoreSlots: false, lightSandboxTargetGlobal: null, lightSandboxTargetPerUser: null }
    }
    if (!config.separateSandboxHost && workerGenuinelyBusy) {
      if (canLightStepDown && lMax > lightBase) {
        nextState.lastLightSandboxAdjustAt = now
        return {
          lightNeedsMoreSlots: false,
          lightSandboxTargetGlobal: lightBase,
          lightSandboxTargetPerUser: Math.min(lightBase, lightPerUserBase),
        }
      }
      return { lightNeedsMoreSlots: false, lightSandboxTargetGlobal: null, lightSandboxTargetPerUser: null }
    }
    const lightHeadroomOk =
      lightEffectiveCpu < expandCpuCap && sbxHostMem < expandMemCap && lightMaxContainerMemPct < expandContainerMemCap
    const needsMore =
      lQueued > 0 || lUtil >= 0.75 || ((lRunning > 0 || lQueued > 0) && lightMaxQueueWaitP95Ms >= 500)
    const allowLightExpansion = config.separateSandboxHost || (workerCalmForSandboxYield && !appHostContentionNow)
    if (needsMore && allowLightExpansion && lightHeadroomOk) {
      const target = Math.min(lightMax, lMin + 4)
      if (canLightStepUp && target > lMin) {
        nextState.lastLightSandboxAdjustAt = now
        return {
          lightNeedsMoreSlots: true,
          lightSandboxTargetGlobal: target,
          lightSandboxTargetPerUser: Math.min(target, lightPerUserMax),
        }
      }
      return { lightNeedsMoreSlots: true, lightSandboxTargetGlobal: null, lightSandboxTargetPerUser: null }
    }
    if (config.separateSandboxHost && !lightInContentionNow && lightHeadroomOk && canLightStepUp && lMin < lightBase) {
      const target = Math.min(lightBase, lMin + 4)
      nextState.lastLightSandboxAdjustAt = now
      return {
        lightNeedsMoreSlots: false,
        lightSandboxTargetGlobal: target,
        lightSandboxTargetPerUser: Math.min(target, lightPerUserBase),
      }
    }
    if (lRunning === 0 && lQueued === 0 && (lMax !== lightBase || lMin !== lightBase)) {
      if (canLightStepDown && lMax > lightBase) {
        const target = Math.max(lightBase, lMax - 4)
        nextState.lastLightSandboxAdjustAt = now
        return {
          lightNeedsMoreSlots: false,
          lightSandboxTargetGlobal: target,
          lightSandboxTargetPerUser: Math.min(target, lightPerUserBase),
        }
      }
      if (!lightInContentionNow && !sharedHostUnderContention && lightHeadroomOk && canLightStepUp && lMin < lightBase) {
        const target = Math.min(lightBase, lMin + 4)
        nextState.lastLightSandboxAdjustAt = now
        return {
          lightNeedsMoreSlots: false,
          lightSandboxTargetGlobal: target,
          lightSandboxTargetPerUser: Math.min(target, lightPerUserBase),
        }
      }
    }
    return { lightNeedsMoreSlots: false, lightSandboxTargetGlobal: null, lightSandboxTargetPerUser: null }
  }
  const { lightNeedsMoreSlots, ...lightAdj } = computeLightTarget()
  const tierFields = { primarySandboxProfile, ...lightAdj }

  const sandboxNeedsMoreSlots =
    sandboxes.length > 0 &&
    (heavyQueued > 0 ||
      maxSandboxUtil >= 0.7 ||
      ((heavyRunning > 0 || heavyQueued > 0) && heavyMaxQueueWaitP95Ms >= 500))

  const defaultBootLimit = Math.max(2, Math.min(4, Math.floor(hostCores / 2)))
  const anyBootThrottled = workers.some((w) => {
    const b = (w.metadata as { maxConcurrentBoots?: unknown } | undefined)?.maxConcurrentBoots
    return typeof b === 'number' && b < defaultBootLimit
  })
  const restoreBootLimit = !appHostContentionNow && anyBootThrottled ? defaultBootLimit : null

  const sandboxNeedsGlobalTarget = (target: number): boolean =>
    sandboxes.length > 0 && sbxLimits.some((lim) => lim !== target)

  const workerNeedsBootTarget = (target: number): boolean =>
    workers.length > 0 &&
    workers.some((w) => {
      const b = (w.metadata as { maxConcurrentBoots?: unknown } | undefined)?.maxConcurrentBoots
      return typeof b !== 'number' || b !== target
    })

  const pickRebalanceSource = (): { id: string; maxUsers: number } | undefined => {
    const sorted = [...workers].sort((a, b) => b.activeUsers - a.activeUsers || b.eventLoopP99Ms - a.eventLoopP99Ms)
    const busiest = sorted[0]
    if (!busiest || busiest.activeUsers < 2) return undefined
    return { id: busiest.nodeId, maxUsers: Math.max(1, Math.floor(busiest.activeUsers / 3)) }
  }

  const tierLabel = primarySandboxProfile === 'unified' ? 'Unified Batch' : 'Heavy'

  /**
   * Independent SandboxVM Primary Pool Reconciler (INV-H1 + P1-4 + INV-S4 + INV-U5).
   * Used whenever `separateSandboxHost === true` across ALL AppVM regimes (1, 2, 2.5, 3, 4)
   * so VM-1 load NEVER starves or locks remote VM-2 sandboxes at min slots.
   * Enforces asymmetric cooldowns (30s down / 60s up) + 14% CPU hysteresis deadband to prevent sawtooth flapping.
   */
  const reconcileSplitVmHeavySandbox = (): { global: number | null; perUser: number | null; actionLabel: string } => {
    if (!config.separateSandboxHost || sandboxes.length === 0) {
      return { global: null, perUser: null, actionLabel: '' }
    }
    if (sustainedHeavyContention) {
      const nextSbx = Math.max(primaryMinSlots, currentSandboxMaxGlobal - 2)
      const emit = canPrimaryStepDown && sandboxNeedsGlobalTarget(nextSbx)
      if (emit) nextState.lastSandboxAdjustAt = now
      return {
        global: emit ? nextSbx : null,
        perUser: emit ? Math.min(nextSbx, primaryPerUserMin) : null,
        actionLabel: emit ? `remote ${tierLabel}->${nextSbx} (VM-2 contention ${nextState.heavyContentionTicks}t)` : '',
      }
    }
    const heavyHeadroomOk =
      heavyEffectiveCpu < expandCpuCap && sbxHostMem < expandMemCap && heavyMaxContainerMemPct < expandContainerMemCap
    if (!heavyInContentionNow && heavyHeadroomOk && canPrimaryStepUp) {
      if (sandboxNeedsMoreSlots) {
        const nextSbx = Math.min(primaryMaxSlots, currentSandboxMinGlobal + 2)
        const emit = nextSbx > currentSandboxMinGlobal
        if (emit) nextState.lastSandboxAdjustAt = now
        return {
          global: emit ? nextSbx : null,
          perUser: emit ? Math.min(nextSbx, primaryPerUserMax) : null,
          actionLabel: emit ? `remote ${tierLabel}->${nextSbx} (VM-2 queue/util expansion)` : '',
        }
      }
      if (currentSandboxMinGlobal < primaryBaseSlots) {
        const nextSbx = Math.min(primaryBaseSlots, currentSandboxMinGlobal + 2)
        nextState.lastSandboxAdjustAt = now
        return {
          global: nextSbx,
          perUser: Math.min(nextSbx, sandboxPerUserBase),
          actionLabel: `remote ${tierLabel}->${nextSbx} (VM-2 base recovery)`,
        }
      }
    }
    if (
      heavyRunning === 0 &&
      heavyQueued === 0 &&
      (currentSandboxMaxGlobal !== primaryBaseSlots || currentSandboxMinGlobal !== primaryBaseSlots)
    ) {
      if (canPrimaryStepDown && currentSandboxMaxGlobal > primaryBaseSlots) {
        const nextSbx = Math.max(primaryBaseSlots, currentSandboxMaxGlobal - 2)
        nextState.lastSandboxAdjustAt = now
        return {
          global: nextSbx,
          perUser: Math.min(nextSbx, sandboxPerUserBase),
          actionLabel: `remote ${tierLabel}->${nextSbx} (idle base)`,
        }
      }
      if (!heavyInContentionNow && heavyHeadroomOk && canPrimaryStepUp && currentSandboxMinGlobal < primaryBaseSlots) {
        const nextSbx = Math.min(primaryBaseSlots, currentSandboxMinGlobal + 2)
        nextState.lastSandboxAdjustAt = now
        return {
          global: nextSbx,
          perUser: Math.min(nextSbx, sandboxPerUserBase),
          actionLabel: `remote ${tierLabel}->${nextSbx} (idle base)`,
        }
      }
    }
    return { global: null, perUser: null, actionLabel: '' }
  }

  // ── REGIME 1: APP-HOST (OR SHARED-HOST) CONTENTION (CPU >= 82% or RAM >= 80%) ──
  if (sustainedAppHostContention) {
    nextState.lowWorkerTicks = 0
    const splitHeavy = reconcileSplitVmHeavySandbox()
    const sharedNextSbxSlots = Math.max(
      primaryMinSlots,
      Math.min(primaryBaseSlots, currentSandboxMaxGlobal - 2),
    )

    if (!workerGenuinelyBusy) {
      nextState.highWorkerTicks = 0
      const emitSharedSbx =
        !config.separateSandboxHost && canPrimaryStepDown && sandboxNeedsGlobalTarget(sharedNextSbxSlots)
      if (emitSharedSbx) nextState.lastSandboxAdjustAt = now
      const targetSbxGlobal = config.separateSandboxHost
        ? splitHeavy.global
        : emitSharedSbx
          ? sharedNextSbxSlots
          : null
      const targetSbxPerUser = config.separateSandboxHost
        ? splitHeavy.perUser
        : emitSharedSbx
          ? primaryPerUserMin
          : null
      const emitBoot = workerNeedsBootTarget(1)
      const sbxNote = config.separateSandboxHost
        ? splitHeavy.actionLabel
          ? `${splitHeavy.actionLabel} & `
          : ''
        : `Sandbox->${sharedNextSbxSlots} & `
      return {
        regime: 'contention',
        scaleWorker: 'none',
        sandboxTargetGlobal: targetSbxGlobal,
        sandboxTargetPerUser: targetSbxPerUser,
        ...tierFields,
        workerBootLimit: emitBoot ? 1 : null,
        reason: `Host contention (CPU=${hostCpuPct}% RAM=${hostMemPct}%) with calm Workers (elP99=${maxWorkerElP99Ms}ms): clamped ${sbxNote}bootLimit=1 (INV-3 suppressed Worker scale-up)`,
        metrics,
        nextState,
      }
    }

    nextState.highWorkerTicks += 1
    const canScaleUp =
      hostMemPct < 75 &&
      effectiveWorkerCount < config.maxWorkers &&
      nextState.highWorkerTicks >= config.workerScaleUpConsecutiveTicks &&
      cooldownElapsed(nextState.lastWorkerScaleUpAt, config.workerScaleUpCooldownMs)

    const emitSharedMinSbx =
      !config.separateSandboxHost && canPrimaryStepDown && sandboxNeedsGlobalTarget(primaryMinSlots)
    if (emitSharedMinSbx) nextState.lastSandboxAdjustAt = now
    const targetSbxGlobal = config.separateSandboxHost
      ? splitHeavy.global
      : emitSharedMinSbx
        ? primaryMinSlots
        : null
    const targetSbxPerUser = config.separateSandboxHost
      ? splitHeavy.perUser
      : emitSharedMinSbx
        ? primaryPerUserMin
        : null
    const emitBoot = workerNeedsBootTarget(1)
    const sbxNote = config.separateSandboxHost
      ? splitHeavy.actionLabel
        ? `${splitHeavy.actionLabel}, `
        : ''
      : `clamped Sandbox->${primaryMinSlots}, `

    if (canScaleUp) {
      nextState.highWorkerTicks = 0
      nextState.lastWorkerScaleUpAt = now
      const rebal = pickRebalanceSource()
      return {
        regime: 'contention',
        scaleWorker: 'up',
        sandboxTargetGlobal: targetSbxGlobal,
        sandboxTargetPerUser: targetSbxPerUser,
        ...tierFields,
        workerBootLimit: emitBoot ? 1 : null,
        rebalanceSourceNodeId: rebal?.id,
        rebalanceMaxUsers: rebal?.maxUsers,
        reason: `Contention with genuine Worker saturation (elP99=${maxWorkerElP99Ms}ms, RAM=${hostMemPct}%<75%): ${sbxNote}scaling Worker UP`,
        metrics,
        nextState,
      }
    }

    return {
      regime: 'contention',
      scaleWorker: 'none',
      sandboxTargetGlobal: targetSbxGlobal,
      sandboxTargetPerUser: targetSbxPerUser,
      ...tierFields,
      workerBootLimit: emitBoot ? 1 : null,
      reason: `Host contention (CPU=${hostCpuPct}% RAM=${hostMemPct}%): ${sbxNote}bootLimit=1 to protect live sessions`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 2: WORKER PRESSURE ──
  if (workerGenuinelyBusy) {
    nextState.highWorkerTicks += 1
    nextState.lowWorkerTicks = 0

    const splitSbx = reconcileSplitVmHeavySandbox()
    let sharedRegime2Global: number | null = null
    let sharedRegime2PerUser: number | null = null
    if (!config.separateSandboxHost && canPrimaryStepDown && sandboxes.length > 0) {
      if (sustainedHeavyContention) {
        const nextSbx = Math.max(primaryMinSlots, Math.min(primaryBaseSlots, currentSandboxMaxGlobal - 2))
        if (sandboxNeedsGlobalTarget(nextSbx)) {
          sharedRegime2Global = nextSbx
          sharedRegime2PerUser = Math.min(nextSbx, primaryPerUserMin)
        }
      } else if (currentSandboxMaxGlobal > primaryBaseSlots) {
        sharedRegime2Global = primaryBaseSlots
        sharedRegime2PerUser = sandboxPerUserBase
      }
      if (sharedRegime2Global !== null) nextState.lastSandboxAdjustAt = now
    }
    const reclaimSandbox = config.separateSandboxHost ? splitSbx.global : sharedRegime2Global
    const reclaimPerUser = config.separateSandboxHost ? splitSbx.perUser : sharedRegime2PerUser

    const canScaleUp =
      !appHostContentionNow &&
      hostMemPct < 78 &&
      effectiveWorkerCount < config.maxWorkers &&
      nextState.highWorkerTicks >= config.workerScaleUpConsecutiveTicks &&
      cooldownElapsed(nextState.lastWorkerScaleUpAt, config.workerScaleUpCooldownMs)

    if (canScaleUp) {
      nextState.highWorkerTicks = 0
      nextState.lastWorkerScaleUpAt = now
      const rebal = pickRebalanceSource()
      return {
        regime: 'worker_pressure',
        scaleWorker: 'up',
        sandboxTargetGlobal: reclaimSandbox,
        sandboxTargetPerUser: reclaimPerUser,
        ...tierFields,
        workerBootLimit: null,
        rebalanceSourceNodeId: rebal?.id,
        rebalanceMaxUsers: rebal?.maxUsers,
        reason: `Sustained Worker pressure (elP99=${maxWorkerElP99Ms}ms, avgAgents=${avgAgentsPerWorker}, avgUsers=${avgUsersPerWorker}): scaling Worker UP (${effectiveWorkerCount}->${effectiveWorkerCount + 1})`,
        metrics,
        nextState,
      }
    }

    return {
      regime: 'worker_pressure',
      scaleWorker: 'none',
      sandboxTargetGlobal: reclaimSandbox,
      sandboxTargetPerUser: reclaimPerUser,
      ...tierFields,
      workerBootLimit: null,
      reason: `Worker pressure tick ${nextState.highWorkerTicks}/${config.workerScaleUpConsecutiveTicks} (elP99=${maxWorkerElP99Ms}ms, avgAgents=${avgAgentsPerWorker})`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 2.5: SANDBOX CONTENTION (SPLIT-VM REMOTE OVERLOAD OR SINGLE-VM CONTAINER RAM OVERLOAD) ──
  const singleVmSandboxContainerContention =
    !config.separateSandboxHost && (heavyInContentionNow || lightInContentionNow)
  if (
    (config.separateSandboxHost && (heavyInContentionNow || lightInContentionNow)) ||
    singleVmSandboxContainerContention
  ) {
    nextState.highWorkerTicks = 0
    nextState.lowWorkerTicks = 0
    if (config.separateSandboxHost) {
      const splitHeavy = reconcileSplitVmHeavySandbox()
      return {
        regime: 'sandbox_pressure',
        scaleWorker: 'none',
        sandboxTargetGlobal: splitHeavy.global,
        sandboxTargetPerUser: splitHeavy.perUser,
        ...tierFields,
        workerBootLimit: restoreBootLimit,
        reason: sustainedSbxContention
          ? `Remote Sandbox host sustained contention (heavy=${nextState.heavyContentionTicks}/${sbxContentionThreshold}t light=${nextState.lightContentionTicks}/${sbxContentionThreshold}t, CPU=${sbxHostCpu}% RAM=${sbxHostMem}%) while App host calm: ${splitHeavy.actionLabel || 'holding min slots'}`
          : `Remote Sandbox host transient spike (heavy=${nextState.heavyContentionTicks}/${sbxContentionThreshold}t light=${nextState.lightContentionTicks}/${sbxContentionThreshold}t, CPU=${sbxHostCpu}% RAM=${sbxHostMem}%): hysteresis holding slots`,
        metrics,
        nextState,
      }
    }
    const nextSingleSbx = Math.max(primaryMinSlots, currentSandboxMaxGlobal - 2)
    const emitSingleHeavy = sustainedHeavyContention && canPrimaryStepDown && sandboxNeedsGlobalTarget(nextSingleSbx)
    if (emitSingleHeavy) nextState.lastSandboxAdjustAt = now
    return {
      regime: 'sandbox_pressure',
      scaleWorker: 'none',
      sandboxTargetGlobal: emitSingleHeavy ? nextSingleSbx : null,
      sandboxTargetPerUser: emitSingleHeavy ? Math.min(nextSingleSbx, primaryPerUserMin) : null,
      ...tierFields,
      workerBootLimit: restoreBootLimit,
      reason: `Sandbox container contention (heavyMem=${heavyMaxContainerMemPct}% heavyCpu=${heavyDedicatedCpuPct}%, lightMem=${lightMaxContainerMemPct}% lightCpu=${lightDedicatedCpuPct}%): stepping down slots`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 3: SANDBOX PRESSURE (Workers calm or separate Sandbox VM -> expand Sandbox slots with per-tier CPU & RAM guard!) ──
  const heavyCanExpand =
    !sharedHostUnderContention &&
    sandboxNeedsMoreSlots &&
    heavyEffectiveCpu < expandCpuCap &&
    sbxHostMem < expandMemCap &&
    heavyMaxContainerMemPct < expandContainerMemCap
  const lightCanExpand =
    !sharedHostUnderContention &&
    lightNeedsMoreSlots &&
    lightEffectiveCpu < expandCpuCap &&
    sbxHostMem < expandMemCap &&
    lightMaxContainerMemPct < expandContainerMemCap
  if ((config.separateSandboxHost || workerCalmForSandboxYield) && (heavyCanExpand || lightCanExpand)) {
    nextState.highWorkerTicks = 0
    nextState.lowWorkerTicks = 0
    if (config.separateSandboxHost) {
      const splitHeavy = reconcileSplitVmHeavySandbox()
      return {
        regime: 'sandbox_pressure',
        scaleWorker: 'none',
        sandboxTargetGlobal: splitHeavy.global,
        sandboxTargetPerUser: splitHeavy.perUser,
        ...tierFields,
        workerBootLimit: restoreBootLimit,
        reason: splitHeavy.actionLabel
          ? `Workers calm (elP99=${maxWorkerElP99Ms}ms) & Sandbox busy (queued=${totalSandboxQueued}, util=${Math.round(maxSandboxUtil * 100)}%): ${splitHeavy.actionLabel}`
          : lightAdj.lightSandboxTargetGlobal !== null
            ? `Light Sandbox tier busy (queued=${totalSandboxQueued}): adjusting Light Sandbox slots -> ${lightAdj.lightSandboxTargetGlobal}`
            : !canPrimaryStepUp && currentSandboxMinGlobal < primaryMaxSlots
              ? `Sandbox busy (queued=${totalSandboxQueued}) but holding slots during adjust cooldown (${Math.round(sbxUpCooldownMs / 1000)}s)`
              : `Sandbox at max slots (${primaryMaxSlots}) while Workers remain calm`,
        metrics,
        nextState,
      }
    }
    const nextSlots = heavyCanExpand
      ? Math.min(primaryMaxSlots, currentSandboxMinGlobal + 2)
      : currentSandboxMinGlobal
    const changed = heavyCanExpand && canPrimaryStepUp && nextSlots > currentSandboxMinGlobal
    if (changed) nextState.lastSandboxAdjustAt = now
    return {
      regime: 'sandbox_pressure',
      scaleWorker: 'none',
      sandboxTargetGlobal: changed ? nextSlots : null,
      sandboxTargetPerUser: changed ? primaryPerUserMax : null,
      ...tierFields,
      workerBootLimit: restoreBootLimit,
      reason: changed
        ? `Workers calm (elP99=${maxWorkerElP99Ms}ms) & Sandbox busy (queued=${totalSandboxQueued}, util=${Math.round(maxSandboxUtil * 100)}%): raising ${tierLabel} Sandbox slots -> ${nextSlots}`
        : lightAdj.lightSandboxTargetGlobal !== null
          ? `Light Sandbox tier busy (queued=${totalSandboxQueued}): adjusting Light Sandbox slots -> ${lightAdj.lightSandboxTargetGlobal}`
          : `Sandbox at max slots (${primaryMaxSlots}) while Workers remain calm`,
      metrics,
      nextState,
    }
  }

  // ── REGIME 4: BALANCED / IDLE RECOVERY & SCALE-DOWN ──
  nextState.highWorkerTicks = 0
  let sandboxTargetGlobal: number | null = null
  let sandboxTargetPerUser: number | null = null
  if (config.separateSandboxHost) {
    const splitHeavy = reconcileSplitVmHeavySandbox()
    sandboxTargetGlobal = splitHeavy.global
    sandboxTargetPerUser = splitHeavy.perUser
  } else if (
    sandboxes.length > 0 &&
    heavyRunning === 0 &&
    heavyQueued === 0 &&
    (currentSandboxMaxGlobal !== primaryBaseSlots ||
      currentSandboxMinGlobal !== primaryBaseSlots)
  ) {
    if (canPrimaryStepDown && currentSandboxMaxGlobal > primaryBaseSlots) {
      sandboxTargetGlobal = Math.max(primaryBaseSlots, currentSandboxMaxGlobal - 2)
    } else if (
      !sharedHostUnderContention &&
      heavyEffectiveCpu < expandCpuCap &&
      sbxHostMem < expandMemCap &&
      heavyMaxContainerMemPct < expandContainerMemCap &&
      canPrimaryStepUp &&
      currentSandboxMinGlobal < primaryBaseSlots
    ) {
      sandboxTargetGlobal = Math.min(primaryBaseSlots, currentSandboxMinGlobal + 2)
    }
    if (sandboxTargetGlobal !== null) {
      nextState.lastSandboxAdjustAt = now
      sandboxTargetPerUser = sandboxPerUserBase
    }
  }

  const idleAutoscaledOnline = workers.filter(
    (w) => autoscaledSet.has(w.nodeId) && finiteNum(w.activeAgents, 0, 0) === 0,
  )
  const clusterCalmForScaleDown =
    workers.length > config.minWorkers &&
    idleAutoscaledOnline.length > 0 &&
    maxWorkerElP99Ms < 25 &&
    totalAgents <= config.minWorkers * 2 &&
    totalWs <= config.minWorkers * 3

  if (clusterCalmForScaleDown) {
    nextState.lowWorkerTicks += 1
    const canScaleDown =
      nextState.lowWorkerTicks >= config.workerScaleDownConsecutiveTicks &&
      cooldownElapsed(nextState.lastWorkerScaleDownAt, config.workerScaleDownCooldownMs) &&
      cooldownElapsed(nextState.lastWorkerScaleUpAt, config.workerScaleDownCooldownMs)

    if (canScaleDown) {
      const victim = [...idleAutoscaledOnline].sort(
        (a, b) => a.activeUsers - b.activeUsers || b.nodeId.localeCompare(a.nodeId),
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
          ...tierFields,
          workerBootLimit: restoreBootLimit,
          reason: `Sustained low load (${workers.length} workers, totalAgents=${totalAgents}): draining & scaling down idle autoscaled ${victim.nodeId}`,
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
    ...tierFields,
    workerBootLimit: restoreBootLimit,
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
  driftedAutoscaledWorkers?: string[]
  lastTickAt: string | null
  lastDecision: PolicyDecision | null
  inFlightScaleOp: string | null
  recentActions: CoordinatorAuditEntry[]
}

export class ClusterResourceCoordinator {
  private config: AutoscalerConfig
  private policyState: PolicyState = createInitialPolicyState()
  private timer: NodeJS.Timeout | null = null
  private inFlightTick: Promise<PolicyDecision> | null = null
  private inFlightScaleOp: string | null = null
  private lastTickAt: string | null = null
  private lastDecision: PolicyDecision | null = null
  private lastAvailability: ScalerAvailability = {
    available: false,
    socketPath: '/var/run/docker.sock',
    reason: 'not probed yet',
  }
  private cachedAutoscaled: AutoscaledContainerInfo[] = []
  private cachedDriftedWorkers: string[] = []
  private lastScalerProbeAt = 0
  private readonly recentActions: CoordinatorAuditEntry[] = []
  private stopCtrl = new AbortController()
  private readonly scaleDownDrainTimeoutMs: number
  private readonly drainPollIntervalMs: number

  constructor(
    private readonly deps: {
      bus: RedisClusterBus
      store: DshServerStore
      scaler: ElasticNodeScaler
      controlPlaneNodeId: string
      initialConfig?: Partial<AutoscalerConfig>
      scaleDownDrainTimeoutMs?: number
      drainPollIntervalMs?: number
      onNodeRemoved?: (nodeId: string) => Promise<void>
    },
  ) {
    this.config = readDefaultAutoscaleConfig()
    if (deps.initialConfig) {
      this.updateConfig(deps.initialConfig)
    }
    this.scaleDownDrainTimeoutMs = Math.max(
      100,
      deps.scaleDownDrainTimeoutMs ?? Number(process.env.DSH_AUTOSCALE_DRAIN_TIMEOUT_MS ?? 60_000),
    )
    this.drainPollIntervalMs = Math.max(25, deps.drainPollIntervalMs ?? 1_000)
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

  private async refreshScalerSnapshot(force = false): Promise<void> {
    const now = Date.now()
    if (!force && now - this.lastScalerProbeAt < 5_000) return
    this.lastAvailability = await this.deps.scaler.isAvailable()
    if (this.lastAvailability.available) {
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
      if (this.deps.scaler.listEnvDriftedWorkers) {
        this.cachedDriftedWorkers = await this.deps.scaler.listEnvDriftedWorkers().catch(() => [])
      }
    }
    this.lastScalerProbeAt = now
  }

  async start(): Promise<void> {
    this.stopCtrl = new AbortController()
    await this.refreshScalerSnapshot(true)
    if (!this.lastAvailability.available) {
      console.log(`[resource-coordinator] Docker scaler degraded: ${this.lastAvailability.reason}`)
    } else if (this.cachedDriftedWorkers.length > 0) {
      this.recordAction({
        regime: 'balanced',
        action: 'env_drift_detected',
        target: this.cachedDriftedWorkers.join(','),
        ok: false,
        detail: `Autoscaled workers drifted from worker-1 template security/bench env: ${this.cachedDriftedWorkers.join(', ')}`,
      })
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
    this.stopCtrl.abort()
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
    if (typeof patch.separateSandboxHost === 'boolean') {
      this.config.separateSandboxHost = patch.separateSandboxHost
    }
    if (typeof patch.minWorkers === 'number' && Number.isFinite(patch.minWorkers)) {
      this.config.minWorkers = Math.max(1, Math.min(8, Math.floor(patch.minWorkers)))
    }
    if (typeof patch.maxWorkers === 'number' && Number.isFinite(patch.maxWorkers)) {
      this.config.maxWorkers = Math.max(1, Math.min(16, Math.floor(patch.maxWorkers)))
    }
    if (typeof patch.sandboxMinSlots === 'number' && Number.isFinite(patch.sandboxMinSlots)) {
      this.config.sandboxMinSlots = Math.max(1, Math.min(16, Math.floor(patch.sandboxMinSlots)))
    }
    if (typeof patch.sandboxBaseSlots === 'number' && Number.isFinite(patch.sandboxBaseSlots)) {
      this.config.sandboxBaseSlots = Math.max(1, Math.min(24, Math.floor(patch.sandboxBaseSlots)))
    }
    if (typeof patch.sandboxMaxSlots === 'number' && Number.isFinite(patch.sandboxMaxSlots)) {
      this.config.sandboxMaxSlots = Math.max(1, Math.min(32, Math.floor(patch.sandboxMaxSlots)))
    }
    if (typeof patch.sandboxPerUserMin === 'number' && Number.isFinite(patch.sandboxPerUserMin)) {
      this.config.sandboxPerUserMin = Math.max(1, Math.min(16, Math.floor(patch.sandboxPerUserMin)))
    }
    if (typeof patch.sandboxPerUserMax === 'number' && Number.isFinite(patch.sandboxPerUserMax)) {
      this.config.sandboxPerUserMax = Math.max(1, Math.min(32, Math.floor(patch.sandboxPerUserMax)))
    }
    if (typeof patch.lightSandboxMinSlots === 'number' && Number.isFinite(patch.lightSandboxMinSlots)) {
      this.config.lightSandboxMinSlots = Math.max(2, Math.min(48, Math.floor(patch.lightSandboxMinSlots)))
    }
    if (typeof patch.lightSandboxBaseSlots === 'number' && Number.isFinite(patch.lightSandboxBaseSlots)) {
      this.config.lightSandboxBaseSlots = Math.max(4, Math.min(64, Math.floor(patch.lightSandboxBaseSlots)))
    }
    if (typeof patch.lightSandboxMaxSlots === 'number' && Number.isFinite(patch.lightSandboxMaxSlots)) {
      this.config.lightSandboxMaxSlots = Math.max(4, Math.min(64, Math.floor(patch.lightSandboxMaxSlots)))
    }
    if (typeof patch.lightSandboxPerUserMin === 'number' && Number.isFinite(patch.lightSandboxPerUserMin)) {
      this.config.lightSandboxPerUserMin = Math.max(1, Math.min(32, Math.floor(patch.lightSandboxPerUserMin)))
    }
    if (typeof patch.lightSandboxPerUserMax === 'number' && Number.isFinite(patch.lightSandboxPerUserMax)) {
      this.config.lightSandboxPerUserMax = Math.max(1, Math.min(32, Math.floor(patch.lightSandboxPerUserMax)))
    }
    if (typeof patch.unifiedBatchMinSlots === 'number' && Number.isFinite(patch.unifiedBatchMinSlots)) {
      this.config.unifiedBatchMinSlots = Math.max(2, Math.min(32, Math.floor(patch.unifiedBatchMinSlots)))
    }
    if (typeof patch.unifiedBatchBaseSlots === 'number' && Number.isFinite(patch.unifiedBatchBaseSlots)) {
      this.config.unifiedBatchBaseSlots = Math.max(2, Math.min(32, Math.floor(patch.unifiedBatchBaseSlots)))
    }
    if (typeof patch.unifiedBatchMaxSlots === 'number' && Number.isFinite(patch.unifiedBatchMaxSlots)) {
      this.config.unifiedBatchMaxSlots = Math.max(2, Math.min(48, Math.floor(patch.unifiedBatchMaxSlots)))
    }
    if (typeof patch.unifiedBatchPerUserMin === 'number' && Number.isFinite(patch.unifiedBatchPerUserMin)) {
      this.config.unifiedBatchPerUserMin = Math.max(1, Math.min(16, Math.floor(patch.unifiedBatchPerUserMin)))
    }
    if (typeof patch.unifiedBatchPerUserMax === 'number' && Number.isFinite(patch.unifiedBatchPerUserMax)) {
      this.config.unifiedBatchPerUserMax = Math.max(1, Math.min(32, Math.floor(patch.unifiedBatchPerUserMax)))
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
      this.config.workerScaleDownConsecutiveTicks = Math.max(2, Math.floor(patch.workerScaleDownConsecutiveTicks))
    }
    if (typeof patch.workerScaleUpCooldownMs === 'number' && Number.isFinite(patch.workerScaleUpCooldownMs)) {
      this.config.workerScaleUpCooldownMs = Math.max(5_000, Math.floor(patch.workerScaleUpCooldownMs))
    }
    if (typeof patch.workerScaleDownCooldownMs === 'number' && Number.isFinite(patch.workerScaleDownCooldownMs)) {
      this.config.workerScaleDownCooldownMs = Math.max(10_000, Math.floor(patch.workerScaleDownCooldownMs))
    }
    if (typeof patch.hostContentionCpuPct === 'number' && Number.isFinite(patch.hostContentionCpuPct)) {
      this.config.hostContentionCpuPct = Math.max(50, Math.min(99, patch.hostContentionCpuPct))
    }
    if (typeof patch.hostContentionMemPct === 'number' && Number.isFinite(patch.hostContentionMemPct)) {
      this.config.hostContentionMemPct = Math.max(50, Math.min(99, patch.hostContentionMemPct))
    }
    if (
      typeof patch.hostContentionConsecutiveTicks === 'number' &&
      Number.isFinite(patch.hostContentionConsecutiveTicks)
    ) {
      this.config.hostContentionConsecutiveTicks = Math.max(
        1,
        Math.min(10, Math.floor(patch.hostContentionConsecutiveTicks)),
      )
    }
    if (
      typeof patch.sandboxContentionConsecutiveTicks === 'number' &&
      Number.isFinite(patch.sandboxContentionConsecutiveTicks)
    ) {
      this.config.sandboxContentionConsecutiveTicks = Math.max(
        1,
        Math.min(12, Math.floor(patch.sandboxContentionConsecutiveTicks)),
      )
    }
    if (typeof patch.sandboxAdjustUpCooldownMs === 'number' && Number.isFinite(patch.sandboxAdjustUpCooldownMs)) {
      this.config.sandboxAdjustUpCooldownMs = Math.max(
        5_000,
        Math.min(600_000, Math.floor(patch.sandboxAdjustUpCooldownMs)),
      )
    }
    if (typeof patch.sandboxAdjustDownCooldownMs === 'number' && Number.isFinite(patch.sandboxAdjustDownCooldownMs)) {
      this.config.sandboxAdjustDownCooldownMs = Math.max(
        5_000,
        Math.min(600_000, Math.floor(patch.sandboxAdjustDownCooldownMs)),
      )
    }
    if (typeof patch.tickIntervalMs === 'number' && Number.isFinite(patch.tickIntervalMs)) {
      this.config.tickIntervalMs = Math.max(2_000, Math.min(60_000, Math.floor(patch.tickIntervalMs)))
    }

    // Enforce cross-field ordering invariants unconditionally (fixes P1-2 Probe 4E)
    if (this.config.maxWorkers < this.config.minWorkers) {
      this.config.maxWorkers = this.config.minWorkers
    }
    if (this.config.sandboxBaseSlots < this.config.sandboxMinSlots) {
      this.config.sandboxBaseSlots = this.config.sandboxMinSlots
    }
    if (this.config.sandboxMaxSlots < this.config.sandboxBaseSlots) {
      this.config.sandboxMaxSlots = this.config.sandboxBaseSlots
    }
    if (this.config.sandboxPerUserMax < this.config.sandboxPerUserMin) {
      this.config.sandboxPerUserMax = this.config.sandboxPerUserMin
    }
    if ((this.config.lightSandboxBaseSlots ?? 16) < (this.config.lightSandboxMinSlots ?? 12)) {
      this.config.lightSandboxBaseSlots = this.config.lightSandboxMinSlots ?? 12
    }
    if ((this.config.lightSandboxMaxSlots ?? 24) < (this.config.lightSandboxBaseSlots ?? 16)) {
      this.config.lightSandboxMaxSlots = this.config.lightSandboxBaseSlots ?? 16
    }
    if ((this.config.lightSandboxPerUserMax ?? 8) < (this.config.lightSandboxPerUserMin ?? 4)) {
      this.config.lightSandboxPerUserMax = this.config.lightSandboxPerUserMin ?? 4
    }
    if ((this.config.unifiedBatchBaseSlots ?? 8) < (this.config.unifiedBatchMinSlots ?? 6)) {
      this.config.unifiedBatchBaseSlots = this.config.unifiedBatchMinSlots ?? 6
    }
    if ((this.config.unifiedBatchMaxSlots ?? 10) < (this.config.unifiedBatchBaseSlots ?? 8)) {
      this.config.unifiedBatchMaxSlots = this.config.unifiedBatchBaseSlots ?? 8
    }
    if ((this.config.unifiedBatchPerUserMax ?? 2) < (this.config.unifiedBatchPerUserMin ?? 1)) {
      this.config.unifiedBatchPerUserMax = this.config.unifiedBatchPerUserMin ?? 1
    }

    if (this.config.tickIntervalMs !== prevTick && this.timer) {
      this.scheduleLoop()
    }
    return this.getConfig()
  }

  async getStatus(forceRefresh = true): Promise<CoordinatorStatusSnapshot> {
    await this.refreshScalerSnapshot(forceRefresh)
    return {
      config: this.getConfig(),
      regime: this.lastDecision?.regime ?? 'balanced',
      dockerScaler: this.lastAvailability,
      autoscaledWorkers: this.cachedAutoscaled,
      driftedAutoscaledWorkers: this.cachedDriftedWorkers,
      lastTickAt: this.lastTickAt,
      lastDecision: this.lastDecision,
      inFlightScaleOp: this.inFlightScaleOp,
      recentActions: [...this.recentActions],
    }
  }

  async applySandboxLimits(opts: {
    sandboxNodeId?: string
    sandboxProfile?: SandboxProfile
    maxConcurrentGlobal?: number
    maxConcurrentPerUser?: number
    reason: string
    regime?: ResourceRegime
  }): Promise<void> {
    await this.deps.bus.publishControl({
      type: 'set_sandbox_limits',
      sandboxNodeId: opts.sandboxNodeId,
      sandboxProfile: opts.sandboxProfile,
      maxConcurrentGlobal: opts.maxConcurrentGlobal,
      maxConcurrentPerUser: opts.maxConcurrentPerUser,
      reason: opts.reason,
    })
    this.recordAction({
      regime: opts.regime ?? this.lastDecision?.regime ?? 'balanced',
      action: 'set_sandbox_limits',
      target: opts.sandboxNodeId ?? (opts.sandboxProfile ? `sandboxes:${opts.sandboxProfile}` : 'all-sandboxes'),
      ok: true,
      detail: `global=${opts.maxConcurrentGlobal ?? '-'} perUser=${opts.maxConcurrentPerUser ?? '-'} (${opts.reason})`,
    })
  }

  async manualScaleWorker(
    action: 'up' | 'down',
    nodeId?: string,
    reason = 'admin_manual',
  ): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    if (this.inFlightScaleOp) {
      return { ok: false, error: `Another scale operation is already in flight: ${this.inFlightScaleOp}` }
    }
    if (action === 'up') {
      return this.executeWorkerScaleUp(reason, undefined, undefined)
    }
    const target = nodeId ?? this.cachedAutoscaled[this.cachedAutoscaled.length - 1]?.nodeId
    if (!target) {
      return {
        ok: false,
        error: 'No autoscaled worker node available to scale down (base worker-1/worker-2 are protected)',
      }
    }
    return this.executeWorkerScaleDown(target, reason)
  }

  private pickNextWorkerIndex(nodes: readonly LiveNodeHeartbeat[]): number {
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
    // Acquire scale lock SYNCHRONOUSLY before any await so concurrent scale-up callers cannot race (fixes P1-2 Probe 6A)
    if (this.inFlightScaleOp) {
      return { ok: false, error: `Another scale operation is already in flight: ${this.inFlightScaleOp}` }
    }
    this.inFlightScaleOp = 'scale_up:pending'
    try {
      const nodes = await this.deps.bus.listLiveNodes('worker')
      const onlineWorkers = nodes.filter((n) => n.status === 'online' && n.tier === 'shared')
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
      const isLiveContainerState = (state: string) => state === 'running' || state === 'restarting' || state === 'created'
      const effectiveCount = new Set([
        ...onlineWorkers.map((n) => n.nodeId),
        ...this.cachedAutoscaled.filter((c) => isLiveContainerState(c.state)).map((c) => c.nodeId),
      ]).size
      if (effectiveCount >= this.config.maxWorkers) {
        return { ok: false, error: `Already at maxWorkers (${effectiveCount}/${this.config.maxWorkers})` }
      }

      const nextIdx = this.pickNextWorkerIndex(nodes)
      const targetId = `worker-${nextIdx}`
      this.inFlightScaleOp = `scale_up:${targetId}`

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

      this.policyState.lastWorkerScaleUpAt = Date.now()
      this.recordAction({
        regime: this.lastDecision?.regime ?? 'worker_pressure',
        action: 'worker_scale_up',
        target: res.nodeId,
        ok: true,
        detail: `Spawned ${res.nodeId} on port ${res.port} (${reason})`,
      })

      // Wait briefly in background for new Worker heartbeat, then trigger INV-1 soft_rebalance_idle on busiest Worker
      if (rebalanceSourceNodeId && (rebalanceMaxUsers ?? 0) > 0) {
        const stopSignal = this.stopCtrl.signal
        void (async () => {
          const deadline = Date.now() + 25_000
          while (!stopSignal.aborted && Date.now() < deadline) {
            const hb = await this.deps.bus.getNode(res.nodeId).catch(() => null)
            if (stopSignal.aborted) return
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
      this.lastScalerProbeAt = Date.now()
    }
  }

  private async queryLiveWorkerCounts(
    targetNodeId: string,
    endpointUrl?: string,
  ): Promise<{ activeAgents: number; activeUsers: number } | null> {
    if (endpointUrl) {
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 3_000)
        try {
          const res = await fetch(`${endpointUrl}/internal/status`, {
            method: 'GET',
            headers: buildServiceAuthHeaders(),
            signal: ctrl.signal,
          })
          if (res.ok) {
            const j = (await res.json()) as { activeAgents?: unknown; activeUsers?: unknown }
            return {
              activeAgents: finiteNum(j.activeAgents, 0, 0),
              activeUsers: finiteNum(j.activeUsers, 0, 0),
            }
          }
        } finally {
          clearTimeout(timer)
        }
      } catch {
        // Fallback to Redis heartbeat below
      }
    }
    const hb = await this.deps.bus.getNode(targetNodeId).catch(() => null)
    if (!hb) return null
    return {
      activeAgents: finiteNum(hb.activeAgents, 0, 0),
      activeUsers: finiteNum(hb.activeUsers, 0, 0),
    }
  }

  private async executeWorkerScaleDown(
    targetNodeId: string,
    reason: string,
  ): Promise<{ ok: boolean; nodeId?: string; error?: string }> {
    if (this.inFlightScaleOp) {
      return { ok: false, nodeId: targetNodeId, error: `Another scale operation is already in flight: ${this.inFlightScaleOp}` }
    }
    this.inFlightScaleOp = `scale_down:${targetNodeId}`
    try {
      // 1. Drain target Worker ONCE (prefer direct HTTP; fallback to Redis Pub/Sub so drainAll is never doubled)
      const hb = await this.deps.bus.getNode(targetNodeId).catch(() => null)
      let drainedViaHttp = false
      if (hb?.endpointUrl) {
        try {
          const drainRes = await fetch(`${hb.endpointUrl}/internal/drain`, {
            method: 'POST',
            headers: buildServiceAuthHeaders(),
          })
          drainedViaHttp = drainRes.ok
        } catch (err) {
          logWarn('resource-coordinator', `Direct /internal/drain on ${targetNodeId} failed; falling back to Redis`, err)
        }
      }
      if (!drainedViaHttp) {
        await this.deps.bus.publishControl({ type: 'drain_node', nodeId: targetNodeId })
      }

      // 2. Poll live Worker status up to scaleDownDrainTimeoutMs (default 60s) waiting for activeAgents === 0
      const drainDeadline = Date.now() + this.scaleDownDrainTimeoutMs
      let latestCounts = await this.queryLiveWorkerCounts(targetNodeId, hb?.endpointUrl)
      while (
        !this.stopCtrl.signal.aborted &&
        latestCounts &&
        (latestCounts.activeAgents > 0 || latestCounts.activeUsers > 0) &&
        Date.now() < drainDeadline
      ) {
        await new Promise((r) => setTimeout(r, this.drainPollIntervalMs))
        latestCounts = await this.queryLiveWorkerCounts(targetNodeId, hb?.endpointUrl)
      }

      if (this.stopCtrl.signal.aborted) {
        return { ok: false, nodeId: targetNodeId, error: 'COORDINATOR_STOPPED' }
      }

      // 3. INV-1 HARD GATE: NEVER destroy a container that still has active streaming turns after drain timeout!
      if (latestCounts && latestCounts.activeAgents > 0) {
        if (hb?.endpointUrl) {
          await fetch(`${hb.endpointUrl}/internal/resume`, {
            method: 'POST',
            headers: buildServiceAuthHeaders(),
          }).catch((err) => logWarn('resource-coordinator', `Direct /internal/resume on ${targetNodeId} failed`, err))
        }
        await this.deps.bus
          .publishControl({ type: 'resume_node', nodeId: targetNodeId })
          .catch((err) => logWarn('resource-coordinator', `resume_node publish failed for ${targetNodeId}`, err))
        const errMsg = `DRAIN_TIMEOUT_ACTIVE_TURNS: aborted scale-down of ${targetNodeId}; ${latestCounts.activeAgents} active turn(s) still running after ${this.scaleDownDrainTimeoutMs}ms (INV-1)`
        this.recordAction({
          regime: this.lastDecision?.regime ?? 'balanced',
          action: 'worker_scale_down',
          target: targetNodeId,
          ok: false,
          detail: errMsg,
        })
        return { ok: false, nodeId: targetNodeId, error: errMsg }
      }

      const res = await this.deps.scaler.scaleDownWorker(targetNodeId)
      if (res.ok) {
        this.policyState.lastWorkerScaleDownAt = Date.now()
        await this.deps.bus.removeNode(targetNodeId).catch(() => {})
        if (this.deps.onNodeRemoved) {
          await this.deps.onNodeRemoved(targetNodeId).catch((err) =>
            logWarn('resource-coordinator', `onNodeRemoved failed for ${targetNodeId}`, err),
          )
        }
      }
      this.recordAction({
        regime: this.lastDecision?.regime ?? 'balanced',
        action: 'worker_scale_down',
        target: targetNodeId,
        ok: res.ok,
        detail: res.ok
          ? `Drained & removed autoscaled ${targetNodeId} (${reason})`
          : (res.error ?? 'scaleDownWorker failed'),
      })
      return { ok: res.ok, nodeId: targetNodeId, error: res.error }
    } finally {
      this.inFlightScaleOp = null
      this.cachedAutoscaled = await this.deps.scaler.listAutoscaledWorkers().catch(() => this.cachedAutoscaled)
      this.lastScalerProbeAt = Date.now()
    }
  }

  async tickOnce(): Promise<PolicyDecision> {
    if (this.inFlightTick) return this.inFlightTick
    this.inFlightTick = this.tickOnceInner().finally(() => {
      this.inFlightTick = null
    })
    return this.inFlightTick
  }

  private async tickOnceInner(): Promise<PolicyDecision> {
    const nodes = await this.deps.bus.listLiveNodes()
    await this.refreshScalerSnapshot(true)

    const prevLastUp = this.policyState.lastWorkerScaleUpAt
    const prevLastDown = this.policyState.lastWorkerScaleDownAt
    const prevLastSbxAdj = this.policyState.lastSandboxAdjustAt
    const prevLastLightSbxAdj = this.policyState.lastLightSandboxAdjustAt ?? 0

    const isLiveContainerState = (state: string) => state === 'running' || state === 'restarting' || state === 'created'
    const decision = evaluateResourcePolicy({
      now: Date.now(),
      config: this.config,
      state: this.policyState,
      nodes,
      autoscaledWorkerIds: this.cachedAutoscaled
        .filter((c) => isLiveContainerState(c.state))
        .map((c) => c.nodeId),
    })
    this.policyState = decision.nextState
    this.lastDecision = decision
    this.lastTickAt = new Date().toISOString()

    // Execute dynamic knobs (Unified / Heavy & Light Sandbox pools independently + Worker boot limit).
    // Roll back speculative sandbox adjust cooldown timestamps if publishControl fails transiently (P1-4).
    if (decision.sandboxTargetGlobal !== null) {
      const targetProfile = decision.primarySandboxProfile ?? 'heavy'
      try {
        await this.applySandboxLimits({
          sandboxProfile: targetProfile,
          maxConcurrentGlobal: decision.sandboxTargetGlobal,
          maxConcurrentPerUser: decision.sandboxTargetPerUser ?? undefined,
          reason: decision.reason,
          regime: decision.regime,
        })
      } catch (err) {
        this.policyState.lastSandboxAdjustAt = prevLastSbxAdj
        this.recordAction({
          regime: decision.regime,
          action: 'set_sandbox_limits',
          target: `sandboxes:${targetProfile}`,
          ok: false,
          detail: `publish failed (${err instanceof Error ? err.message : String(err)})`,
        })
        logWarn('resource-coordinator', `applySandboxLimits(${targetProfile}) failed; rolled back cooldown`, err)
      }
    }
    if (decision.lightSandboxTargetGlobal !== undefined && decision.lightSandboxTargetGlobal !== null) {
      try {
        await this.applySandboxLimits({
          sandboxProfile: 'light',
          maxConcurrentGlobal: decision.lightSandboxTargetGlobal,
          maxConcurrentPerUser: decision.lightSandboxTargetPerUser ?? undefined,
          reason: decision.reason,
          regime: decision.regime,
        })
      } catch (err) {
        this.policyState.lastLightSandboxAdjustAt = prevLastLightSbxAdj
        this.recordAction({
          regime: decision.regime,
          action: 'set_sandbox_limits',
          target: 'sandboxes:light',
          ok: false,
          detail: `publish failed (${err instanceof Error ? err.message : String(err)})`,
        })
        logWarn('resource-coordinator', 'applySandboxLimits(light) failed; rolled back cooldown', err)
      }
    }

    if (decision.workerBootLimit !== null) {
      try {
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
      } catch (err) {
        this.recordAction({
          regime: decision.regime,
          action: 'set_worker_boot_limit',
          target: 'all-workers',
          ok: false,
          detail: `publish failed (${err instanceof Error ? err.message : String(err)})`,
        })
        logWarn('resource-coordinator', 'set_worker_boot_limit publish failed', err)
      }
    }

    // Execute elastic Worker scale-up / scale-down if not already running a scale operation.
    // Roll back speculative cooldown timestamps if skipped or if execution fails (P1-2).
    if (decision.scaleWorker === 'up') {
      if (this.inFlightScaleOp) {
        this.policyState.lastWorkerScaleUpAt = prevLastUp
      } else {
        void this.executeWorkerScaleUp(
          decision.reason,
          decision.rebalanceSourceNodeId,
          decision.rebalanceMaxUsers,
        )
          .then((res) => {
            if (!res.ok) this.policyState.lastWorkerScaleUpAt = prevLastUp
          })
          .catch((err) => {
            this.policyState.lastWorkerScaleUpAt = prevLastUp
            logWarn('resource-coordinator', 'executeWorkerScaleUp failed', err)
          })
      }
    } else if (decision.scaleWorker === 'down' && decision.drainTargetNodeId) {
      if (this.inFlightScaleOp) {
        this.policyState.lastWorkerScaleDownAt = prevLastDown
      } else {
        void this.executeWorkerScaleDown(decision.drainTargetNodeId, decision.reason)
          .then((res) => {
            if (!res.ok) this.policyState.lastWorkerScaleDownAt = prevLastDown
          })
          .catch((err) => {
            this.policyState.lastWorkerScaleDownAt = prevLastDown
            logWarn('resource-coordinator', 'executeWorkerScaleDown failed', err)
          })
      }
    }

    return decision
  }
}

function promLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function promNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * Standard Prometheus text exposition format (`text/plain; version=0.0.4`) for K8s HPA / GCP MIG / Grafana integration.
 * Emits every metric family as a single contiguous `# HELP` / `# TYPE` / samples block (fixes P1-3).
 */
export function renderPrometheusMetrics(
  nodes: readonly LiveNodeHeartbeat[],
  status: CoordinatorStatusSnapshot,
): string {
  const lines: string[] = []
  const emitFamily = (name: string, type: 'gauge' | 'counter', help: string, samples: string[]) => {
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} ${type}`)
    for (const s of samples) lines.push(s)
  }

  const byRole = new Map<string, number>()
  for (const n of nodes) {
    if (n.status === 'online') {
      byRole.set(n.nodeRole, (byRole.get(n.nodeRole) ?? 0) + 1)
    }
  }

  emitFamily(
    'dsh_cluster_online_nodes',
    'gauge',
    'Online cluster nodes grouped by role',
    (['gateway', 'worker', 'sandbox', 'control-plane'] as const).map(
      (role) => `dsh_cluster_online_nodes{role="${role}"} ${byRole.get(role) ?? 0}`,
    ),
  )

  const nodeCpu: string[] = []
  const nodeContainerCpu: string[] = []
  const nodeContainerCores: string[] = []
  const nodeMem: string[] = []
  const nodeRss: string[] = []
  const workerElP99: string[] = []
  const workerUsers: string[] = []
  const workerAgents: string[] = []
  const sbxRunning: string[] = []
  const sbxQueued: string[] = []
  const sbxLimitGlobal: string[] = []
  const sbxQueueWaitP95: string[] = []
  const sbxClassRunning: string[] = []
  const sbxClassQueued: string[] = []
  const sbxClassCapacity: string[] = []
  const gwLoadShed: string[] = []
  const gwLoginLimited: string[] = []

  for (const n of nodes) {
    const id = promLabel(n.nodeId)
    const role = promLabel(n.nodeRole)
    nodeCpu.push(`dsh_node_cpu_percent{node="${id}",role="${role}"} ${promNum(n.cpuPct)}`)
    if (typeof n.containerCpuPct === 'number' && Number.isFinite(n.containerCpuPct)) {
      nodeContainerCpu.push(
        `dsh_node_container_cpu_percent{node="${id}",role="${role}"} ${promNum(n.containerCpuPct)}`,
      )
      nodeContainerCores.push(
        `dsh_node_container_cpu_cores{node="${id}",role="${role}"} ${promNum(n.containerCpuCores ?? 0)}`,
      )
    }
    nodeMem.push(`dsh_node_memory_percent{node="${id}",role="${role}"} ${promNum(n.memPct)}`)
    nodeRss.push(`dsh_node_rss_megabytes{node="${id}",role="${role}"} ${promNum(n.nodeRssMb)}`)

    if (n.nodeRole === 'worker') {
      workerElP99.push(`dsh_worker_event_loop_p99_ms{node="${id}"} ${promNum(n.eventLoopP99Ms)}`)
      workerUsers.push(`dsh_worker_active_users{node="${id}"} ${promNum(n.activeUsers)}`)
      workerAgents.push(`dsh_worker_active_agents{node="${id}"} ${promNum(n.activeAgents)}`)
    } else if (n.nodeRole === 'sandbox') {
      const prof = readNodeSandboxProfile(n)
      const profLbl = promLabel(prof)
      const defaultCap =
        prof === 'light'
          ? (status.config.lightSandboxBaseSlots ?? 24)
          : prof === 'unified'
            ? (status.config.unifiedBatchBaseSlots ?? 8)
            : status.config.sandboxBaseSlots
      const lim = readSandboxLimitGlobal(n, defaultCap)
      const waitP95 = readSandboxWaitP95(n)
      sbxRunning.push(`dsh_sandbox_running{node="${id}",profile="${profLbl}"} ${promNum(n.activeSandboxes)}`)
      sbxQueued.push(`dsh_sandbox_queued{node="${id}",profile="${profLbl}"} ${promNum(n.sandboxQueued)}`)
      sbxLimitGlobal.push(`dsh_sandbox_limit_global{node="${id}",profile="${profLbl}"} ${promNum(lim)}`)
      sbxQueueWaitP95.push(`dsh_sandbox_queue_wait_p95_ms{node="${id}",profile="${profLbl}"} ${promNum(waitP95)}`)
      const execClasses = (n.metadata as { execClasses?: Record<string, { running?: unknown; queued?: unknown; capacity?: unknown }> } | undefined)
        ?.execClasses
      if (execClasses && typeof execClasses === 'object') {
        for (const cls of ['fast', 'batch', 'background'] as const) {
          const lane = execClasses[cls]
          if (!lane || typeof lane !== 'object') continue
          sbxClassRunning.push(`dsh_sandbox_class_running{node="${id}",class="${cls}"} ${promNum(lane.running)}`)
          sbxClassQueued.push(`dsh_sandbox_class_queued{node="${id}",class="${cls}"} ${promNum(lane.queued)}`)
          sbxClassCapacity.push(`dsh_sandbox_class_capacity{node="${id}",class="${cls}"} ${promNum(lane.capacity)}`)
        }
      }
    } else if (n.nodeRole === 'gateway') {
      const meta = (n.metadata ?? {}) as { totalLoadShed?: unknown; totalLoginRateLimited?: unknown }
      gwLoadShed.push(`dsh_gateway_load_shed_total{node="${id}"} ${promNum(meta.totalLoadShed)}`)
      gwLoginLimited.push(`dsh_gateway_login_rate_limited_total{node="${id}"} ${promNum(meta.totalLoginRateLimited)}`)
    }
  }

  emitFamily('dsh_node_cpu_percent', 'gauge', 'Reported host CPU usage percentage', nodeCpu)
  emitFamily('dsh_node_container_cpu_percent', 'gauge', 'Container own cgroup CPU usage percentage (ISO-5)', nodeContainerCpu)
  emitFamily('dsh_node_container_cpu_cores', 'gauge', 'Container own CPU cores consumed', nodeContainerCores)
  emitFamily('dsh_node_memory_percent', 'gauge', 'Reported host/container memory usage percentage', nodeMem)
  emitFamily('dsh_node_rss_megabytes', 'gauge', 'Node.js process RSS in MB', nodeRss)
  emitFamily('dsh_worker_event_loop_p99_ms', 'gauge', 'Worker Node.js event loop p99 delay in ms', workerElP99)
  emitFamily('dsh_worker_active_users', 'gauge', 'Active loaded UserHost count per Worker', workerUsers)
  emitFamily('dsh_worker_active_agents', 'gauge', 'Active in-flight Agent turns per Worker', workerAgents)
  emitFamily('dsh_sandbox_running', 'gauge', 'Currently executing bwrap sandboxes per Sandbox Runner', sbxRunning)
  emitFamily('dsh_sandbox_queued', 'gauge', 'Queued sandbox commands waiting for execution slots', sbxQueued)
  emitFamily('dsh_sandbox_limit_global', 'gauge', 'Dynamic maxConcurrentGlobal slot ceiling per Sandbox Runner', sbxLimitGlobal)
  emitFamily('dsh_sandbox_queue_wait_p95_ms', 'gauge', 'Sandbox execution queue wait p95 latency in ms', sbxQueueWaitP95)
  emitFamily('dsh_sandbox_class_running', 'gauge', 'Currently executing sandboxes per unified execClass lane', sbxClassRunning)
  emitFamily('dsh_sandbox_class_queued', 'gauge', 'Queued sandbox commands per unified execClass lane', sbxClassQueued)
  emitFamily('dsh_sandbox_class_capacity', 'gauge', 'Slot capacity per unified execClass lane', sbxClassCapacity)
  emitFamily('dsh_gateway_load_shed_total', 'counter', 'Total non-admin requests shed with 503 under worker overload', gwLoadShed)
  emitFamily('dsh_gateway_login_rate_limited_total', 'counter', 'Total login burst requests rejected with 429', gwLoginLimited)

  emitFamily(
    'dsh_autoscaler_regime_info',
    'gauge',
    'Active bidirectional resource coordination regime (1 = active)',
    (['balanced', 'sandbox_pressure', 'worker_pressure', 'contention'] as const).map(
      (r) => `dsh_autoscaler_regime_info{regime="${r}"} ${status.regime === r ? 1 : 0}`,
    ),
  )

  emitFamily('dsh_autoscaler_workers_bounds', 'gauge', 'Configured min/max elastic Worker bounds', [
    `dsh_autoscaler_workers_bounds{bound="min"} ${promNum(status.config.minWorkers)}`,
    `dsh_autoscaler_workers_bounds{bound="max"} ${promNum(status.config.maxWorkers)}`,
    `dsh_autoscaler_workers_bounds{bound="autoscaled_live"} ${promNum(status.autoscaledWorkers.length)}`,
  ])

  return lines.join('\n') + '\n'
}
