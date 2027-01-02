/**
 * Adaptive per-turn timeout scheduling & baseline slowdown analytics for `cluster-e2e-load.ts`.
 *
 * Uses per-turn `estimatedIdleSec` emitted by `@dinkerlay/mock-llm` (`POST /v1/traces/sample`) so
 * short 30s traces and 20-minute heavy traces each receive a fair, physics-aware completion budget
 * instead of suffering false timeouts under a one-size-fits-all wall clock cap.
 */

export type TimeoutMode = 'adaptive' | 'fixed'

export interface AdaptiveTimeoutPolicy {
  readonly mode: TimeoutMode
  /** Fixed timeout in ms (used when `mode === 'fixed'` or when a turn lacks `estimatedIdleSec`). */
  readonly fixedTimeoutMs: number
  /** Multiplier applied to per-turn `estimatedIdleSec` in adaptive mode. Default: `2.5`. */
  readonly multiplier: number
  /** Minimum adaptive per-turn timeout floor in ms. Default: `180_000` (3 min). */
  readonly minTimeoutMs: number
  /** Maximum adaptive per-turn timeout safety ceiling in ms. Default: `2_400_000` (40 min). */
  readonly maxTimeoutMs: number
}

export const DEFAULT_ADAPTIVE_TIMEOUT_POLICY: AdaptiveTimeoutPolicy = {
  mode: 'adaptive',
  fixedTimeoutMs: 360_000,
  multiplier: 2.5,
  minTimeoutMs: 180_000,
  maxTimeoutMs: 2_400_000,
}

/**
 * Computes the effective per-turn timeout in milliseconds.
 * In `adaptive` mode: `clamp(round(estimatedIdleSec * 1000 * multiplier), minTimeoutMs, maxTimeoutMs)`.
 * In `fixed` mode (or when `estimatedIdleSec` is missing/invalid): `fixedTimeoutMs`.
 */
export function resolveTurnTimeoutMs(
  estimatedIdleSec: number | undefined,
  policy: AdaptiveTimeoutPolicy,
): number {
  if (
    policy.mode === 'fixed' ||
    estimatedIdleSec === undefined ||
    !Number.isFinite(estimatedIdleSec) ||
    estimatedIdleSec <= 0
  ) {
    return Math.max(15_000, Math.round(policy.fixedTimeoutMs))
  }
  const minMs = Math.max(15_000, Math.round(policy.minTimeoutMs))
  const maxMs = Math.max(minMs, Math.round(policy.maxTimeoutMs))
  const mult = Number.isFinite(policy.multiplier) && policy.multiplier > 0 ? policy.multiplier : 2.5
  const raw = Math.round(estimatedIdleSec * 1000 * mult)
  return Math.max(minMs, Math.min(maxMs, raw))
}

export type FailureKind =
  | 'passed'
  | 'turn_timeout'
  | 'stall_timeout'
  | 'sandbox_infra_error'
  | 'http_503'
  | 'server_error'
  | 'other'

export function classifyFailureKind(passed: boolean, error?: string): FailureKind {
  if (passed) return 'passed'
  const msg = (error ?? '').toLowerCase()
  if (msg.includes('mock_llm_tool_infra_failure') || msg.includes('sandbox_infra_error')) {
    return 'sandbox_infra_error'
  }
  if (msg.includes('stalled (no frames for') || msg.includes('stalled')) return 'stall_timeout'
  if (msg.includes('timeout after')) return 'turn_timeout'
  if (msg.includes('http_503') || msg.includes(' 503')) return 'http_503'
  if (
    msg.includes('missing_credential') ||
    msg.includes('rate_limit') ||
    msg.includes('quota') ||
    msg.includes('turn/end:error') ||
    msg.includes('turn/end error') ||
    msg.includes('session/prompt rejected') ||
    msg.includes('ws closed') ||
    msg.includes('ws error') ||
    msg.includes('http_5')
  ) {
    return 'server_error'
  }
  return 'other'
}

export interface BaselineEvaluationSample {
  readonly passed: boolean
  readonly failureKind: FailureKind
  readonly totalTaskMs: number
  readonly estimatedPureLlmSec?: number
  readonly estimatedIdleSec?: number
  readonly turnEstimatedIdleSecs?: readonly (number | undefined)[]
}

export interface BaselineSummaryMetrics {
  readonly tasksWithBaseline: number
  readonly baselinePureLlmSecP50: number
  readonly baselinePureLlmSecP95: number
  readonly baselineIdleSecP50: number
  readonly baselineIdleSecP95: number
  readonly baselineIdleSecMax: number
  /** Count of sampled tasks whose EVERY turn satisfies `estimatedIdleSec * 1000 <= effectiveTurnTimeoutMs`. */
  readonly theoreticalAchievableTasks: number
  readonly theoreticalAchievablePct: number
  /** Actual passed tasks divided by theoretically achievable tasks under the active timeout policy. */
  readonly passRateVsAchievablePct: number
  /** Distribution of `actualSec / estimatedIdleSec` across passed tasks (1.0x = matches idle baseline). */
  readonly slowdownRatioP50: number
  readonly slowdownRatioP95: number
  readonly failureBreakdown: Record<Exclude<FailureKind, 'passed'>, number>
}

function pct1(arr: readonly number[], p: number): number {
  if (arr.length === 0) return 0
  const s = [...arr].sort((a, b) => a - b)
  const v = s[Math.min(s.length - 1, Math.floor((p / 100) * (s.length - 1)))]!
  return Math.round(v * 100) / 100
}

export function computeBaselineSummary(
  samples: readonly BaselineEvaluationSample[],
  policy: AdaptiveTimeoutPolicy,
): BaselineSummaryMetrics {
  const withBase = samples.filter((s) => typeof s.estimatedIdleSec === 'number' && s.estimatedIdleSec > 0)
  const pureLlmSecs = withBase
    .map((s) => s.estimatedPureLlmSec)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  const idleSecs = withBase.map((s) => s.estimatedIdleSec!)

  let achievable = 0
  for (const s of samples) {
    const turnIdles = s.turnEstimatedIdleSecs && s.turnEstimatedIdleSecs.length > 0
      ? s.turnEstimatedIdleSecs
      : [s.estimatedIdleSec]
    let allTurnsFit = true
    for (const idle of turnIdles) {
      if (idle === undefined || !Number.isFinite(idle) || idle <= 0) continue
      const budgetMs = resolveTurnTimeoutMs(idle, policy)
      if (idle * 1000 > budgetMs) {
        allTurnsFit = false
        break
      }
    }
    if (allTurnsFit) achievable++
  }

  const passedCount = samples.filter((s) => s.passed).length
  const slowdownRatios = withBase
    .filter((s) => s.passed && s.totalTaskMs > 0 && (s.estimatedIdleSec ?? 0) > 0)
    .map((s) => s.totalTaskMs / 1000 / s.estimatedIdleSec!)

  const failureBreakdown: Record<Exclude<FailureKind, 'passed'>, number> = {
    turn_timeout: 0,
    stall_timeout: 0,
    sandbox_infra_error: 0,
    http_503: 0,
    server_error: 0,
    other: 0,
  }
  for (const s of samples) {
    if (s.failureKind !== 'passed') {
      failureBreakdown[s.failureKind]++
    }
  }

  return {
    tasksWithBaseline: withBase.length,
    baselinePureLlmSecP50: pct1(pureLlmSecs, 50),
    baselinePureLlmSecP95: pct1(pureLlmSecs, 95),
    baselineIdleSecP50: pct1(idleSecs, 50),
    baselineIdleSecP95: pct1(idleSecs, 95),
    baselineIdleSecMax: idleSecs.length > 0 ? Math.round(Math.max(...idleSecs) * 10) / 10 : 0,
    theoreticalAchievableTasks: achievable,
    theoreticalAchievablePct: Math.round((achievable / Math.max(1, samples.length)) * 1000) / 10,
    passRateVsAchievablePct: Math.round((passedCount / Math.max(1, achievable)) * 1000) / 10,
    slowdownRatioP50: pct1(slowdownRatios, 50),
    slowdownRatioP95: pct1(slowdownRatios, 95),
    failureBreakdown,
  }
}
