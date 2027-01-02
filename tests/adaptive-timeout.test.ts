import { describe, expect, it } from 'vitest'
import {
  classifyFailureKind,
  computeBaselineSummary,
  DEFAULT_ADAPTIVE_TIMEOUT_POLICY,
  resolveTurnTimeoutMs,
  type AdaptiveTimeoutPolicy,
} from '../benchmarks/adaptive-timeout.js'

describe('Adaptive Per-Turn Timeout & Baseline Slowdown Analytics', () => {
  it('scales timeout proportionally to per-turn estimatedIdleSec and respects min/max clamps', () => {
    const policy: AdaptiveTimeoutPolicy = {
      mode: 'adaptive',
      fixedTimeoutMs: 360_000,
      multiplier: 2.5,
      minTimeoutMs: 180_000,
      maxTimeoutMs: 2_400_000,
    }

    // Short 20s trace -> clamped up to 3 min floor (180s)
    expect(resolveTurnTimeoutMs(20, policy)).toBe(180_000)
    // Medium 120s trace -> 120 * 2.5 = 300s
    expect(resolveTurnTimeoutMs(120, policy)).toBe(300_000)
    // Heavy 600s (10 min) trace -> 600 * 2.5 = 1500s (25 min)
    expect(resolveTurnTimeoutMs(600, policy)).toBe(1_500_000)
    // Ultra-heavy 1856s (30.9 min) trace -> clamped to 40 min ceiling (2400s)
    expect(resolveTurnTimeoutMs(1856, policy)).toBe(2_400_000)
    // Missing/invalid baseline -> falls back safely to fixedTimeoutMs
    expect(resolveTurnTimeoutMs(undefined, policy)).toBe(360_000)
    expect(resolveTurnTimeoutMs(Number.NaN, policy)).toBe(360_000)
    expect(resolveTurnTimeoutMs(0, policy)).toBe(360_000)
  })

  it('respects explicit fixed timeout mode verbatim regardless of estimatedIdleSec', () => {
    const fixedPolicy: AdaptiveTimeoutPolicy = {
      ...DEFAULT_ADAPTIVE_TIMEOUT_POLICY,
      mode: 'fixed',
      fixedTimeoutMs: 480_000,
    }
    expect(resolveTurnTimeoutMs(20, fixedPolicy)).toBe(480_000)
    expect(resolveTurnTimeoutMs(900, fixedPolicy)).toBe(480_000)
  })

  it('classifies failures accurately into turn_timeout, stall_timeout, sandbox_infra_error, http_503, and server_error', () => {
    expect(classifyFailureKind(true)).toBe('passed')
    expect(classifyFailureKind(false, 'Turn 1/1 timeout after 480000ms (frames=28000, tools=120, turnEnd=none)')).toBe(
      'turn_timeout',
    )
    expect(classifyFailureKind(false, 'Turn 1/2 stalled (no frames for 210000ms, frames=4624, tools=18)')).toBe(
      'stall_timeout',
    )
    expect(
      classifyFailureKind(
        false,
        'sandbox_infra_error: [MOCK_LLM_TOOL_INFRA_FAILURE] Trace "x" aborted due to Sandbox execution queue full',
      ),
    ).toBe('sandbox_infra_error')
    expect(classifyFailureKind(false, 'session/prompt rejected: HTTP_503 overloaded')).toBe('http_503')
    expect(classifyFailureKind(false, 'Turn 1/1: turn/end error: MISSING_CREDENTIAL')).toBe('server_error')
    expect(classifyFailureKind(false, 'unexpected parse mismatch')).toBe('other')
  })

  it('computes achievable pass rate and actual/baseline slowdown ratios cleanly', () => {
    const fixed8m: AdaptiveTimeoutPolicy = {
      ...DEFAULT_ADAPTIVE_TIMEOUT_POLICY,
      mode: 'fixed',
      fixedTimeoutMs: 480_000,
    }
    const samples = [
      // Achievable (100s <= 480s), passed in 120s (1.2x slowdown)
      {
        passed: true,
        failureKind: 'passed' as const,
        totalTaskMs: 120_000,
        estimatedPureLlmSec: 80,
        estimatedIdleSec: 100,
        turnEstimatedIdleSecs: [100],
      },
      // Achievable (200s <= 480s), passed in 300s (1.5x slowdown)
      {
        passed: true,
        failureKind: 'passed' as const,
        totalTaskMs: 300_000,
        estimatedPureLlmSec: 170,
        estimatedIdleSec: 200,
        turnEstimatedIdleSecs: [200],
      },
      // Physically impossible under 8m fixed cap (650s > 480s), timed out
      {
        passed: false,
        failureKind: 'turn_timeout' as const,
        totalTaskMs: 480_000,
        estimatedPureLlmSec: 600,
        estimatedIdleSec: 650,
        turnEstimatedIdleSecs: [650],
      },
      // Achievable (150s <= 480s), stalled
      {
        passed: false,
        failureKind: 'stall_timeout' as const,
        totalTaskMs: 250_000,
        estimatedPureLlmSec: 120,
        estimatedIdleSec: 150,
        turnEstimatedIdleSecs: [150],
      },
    ]

    const fixedStats = computeBaselineSummary(samples, fixed8m)
    expect(fixedStats.tasksWithBaseline).toBe(4)
    expect(fixedStats.theoreticalAchievableTasks).toBe(3)
    expect(fixedStats.theoreticalAchievablePct).toBe(75)
    expect(fixedStats.passRateVsAchievablePct).toBe(66.7)
    expect(fixedStats.slowdownRatioP50).toBe(1.2)
    expect(fixedStats.failureBreakdown).toEqual({
      turn_timeout: 1,
      stall_timeout: 1,
      sandbox_infra_error: 0,
      http_503: 0,
      server_error: 0,
      other: 0,
    })

    // Under adaptive policy (2.5x, max 2400s), ALL 4 tasks are theoretically achievable!
    const adaptiveStats = computeBaselineSummary(samples, DEFAULT_ADAPTIVE_TIMEOUT_POLICY)
    expect(adaptiveStats.theoreticalAchievableTasks).toBe(4)
    expect(adaptiveStats.theoreticalAchievablePct).toBe(100)
  })
})
