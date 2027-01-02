/**
 * Single Source of Truth for 100-200 Turn Long-Horizon SSE/WS Transport Telemetry
 * & Cryptographic Payload Integrity Verification (`dsh-server` benchmarks).
 *
 * Shared by `benchmarks/cluster-e2e-load.ts` and `tests/stress-long-horizon.test.ts`:
 *   - Sliding tail-window buffer (`createTailWindowBuffer`) so markers & anchors NEVER get
 *     silently dropped after 32 KiB of streamed SSE frames.
 *   - Cryptographic `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` integrity verification
 *     (`verifySseIntegrityText`) matching `@dinkerlay/mock-llm`'s `appendSseIntegrityAnchor`.
 *   - Turn-bucket degradation telemetry (`computeTurnBucketDegradation`) across
 *     `T1-20`, `T21-50`, `T51-100`, `T101-150`, `T151-200`, `T201+`.
 */

import crypto from 'node:crypto'

export const SSE_INTEGRITY_ANCHOR_RE = /\n?\[SSE_OK\|t=(\d+)\|s=(\d+)\|h=([0-9a-f]{8})\]\s*$/

export interface TailWindowBuffer {
  append: (chunk: string) => void
  tail: () => string
  totalChars: () => number
  reset: () => void
}

/**
 * Bounded sliding tail-window buffer retaining the most recent `maxChars` characters while
 * accurately tracking total characters appended across arbitrarily large SSE streams.
 */
export function createTailWindowBuffer(maxChars = 16_384): TailWindowBuffer {
  const cap = Number.isFinite(maxChars) ? Math.max(256, Math.floor(maxChars)) : 16_384
  let buf = ''
  let total = 0

  return {
    append(chunk: string) {
      if (!chunk) return
      total += chunk.length
      if (chunk.length >= cap) {
        buf = chunk.slice(chunk.length - cap)
        return
      }
      buf += chunk
      if (buf.length > cap) {
        buf = buf.slice(buf.length - cap)
      }
    },
    tail() {
      return buf
    },
    totalChars() {
      return total
    },
    reset() {
      buf = ''
      total = 0
    },
  }
}

export interface SseIntegrityVerification {
  readonly valid: boolean
  readonly turn?: number
  readonly steps?: number
  readonly hash?: string
  readonly error?: string
}

/**
 * Verifies a completed turn's final assistant message against `@dinkerlay/mock-llm`'s
 * trailing `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` SHA-256 integrity anchor.
 */
export function verifySseIntegrityText(
  fullText: string,
  expectedTurn?: number,
): SseIntegrityVerification {
  const match = SSE_INTEGRITY_ANCHOR_RE.exec(fullText)
  if (!match) {
    return {
      valid: false,
      error: `Missing trailing [SSE_OK|t=...|s=...|h=...] integrity anchor (len=${fullText.length})`,
    }
  }
  const turn = Number(match[1])
  const steps = Number(match[2])
  const hash = match[3]!
  const bodyBefore = fullText.slice(0, match.index).trim()
  const expectedHash = crypto.createHash('sha256').update(bodyBefore, 'utf8').digest('hex').slice(0, 8)
  if (hash !== expectedHash) {
    return {
      valid: false,
      turn,
      steps,
      hash,
      error: `SSE integrity SHA-256 mismatch (got=${hash}, expected=${expectedHash}, bodyLen=${bodyBefore.length})`,
    }
  }
  if (expectedTurn !== undefined && turn !== expectedTurn) {
    return {
      valid: false,
      turn,
      steps,
      hash,
      error: `SSE integrity turn mismatch (got=${turn}, expected=${expectedTurn})`,
    }
  }
  return { valid: true, turn, steps, hash }
}

export interface TurnLatencySample {
  readonly turnNumber: number
  readonly ttftMs: number | null
  readonly turnMs: number
  readonly maxInterFrameGapMs: number
  readonly streamFrames: number
  readonly toolCalls: number
  readonly toolErrors: number
  readonly sseIntegrityOk?: boolean
  readonly workerRssMb?: number
}

export interface TurnBucketMetrics {
  readonly bucket: string
  readonly turns: number
  readonly ttftP50Ms: number
  readonly ttftP95Ms: number
  readonly turnP50Ms: number
  readonly turnP95Ms: number
  readonly maxGapMs: number
  readonly avgFramesPerTurn: number
  readonly toolCallsTotal: number
  readonly toolErrorsTotal: number
  readonly toolErrorRatePct: number
  readonly sseIntegrityPassPct: number | null
  readonly avgWorkerRssMb?: number
  readonly peakWorkerRssMb?: number
}

interface BucketSpec {
  readonly label: string
  readonly min: number
  readonly max: number
}

const DEFAULT_TURN_BUCKETS: readonly BucketSpec[] = [
  { label: 'T1-20', min: 1, max: 20 },
  { label: 'T21-50', min: 21, max: 50 },
  { label: 'T51-100', min: 51, max: 100 },
  { label: 'T101-150', min: 101, max: 150 },
  { label: 'T151-200', min: 151, max: 200 },
  { label: 'T201+', min: 201, max: Number.POSITIVE_INFINITY },
]

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

function pct(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return round1(sorted[idx]!)
}

/**
 * Aggregates per-turn telemetry into progressive turn-depth buckets (`T1-20`, `T21-50`,
 * `T51-100`, `T101-150`, `T151-200`, `T201+`) to expose TTFT/E2E/RSS/gap/error drift
 * over 100-200+ consecutive turns.
 */
export function computeTurnBucketDegradation(
  samples: readonly TurnLatencySample[],
): TurnBucketMetrics[] {
  const out: TurnBucketMetrics[] = []
  for (const spec of DEFAULT_TURN_BUCKETS) {
    const group = samples.filter((s) => s.turnNumber >= spec.min && s.turnNumber <= spec.max)
    if (group.length === 0) continue

    const ttfts = group.map((s) => s.ttftMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const turnDurations = group.map((s) => s.turnMs).filter((v) => Number.isFinite(v))
    const maxGapMs = round1(group.reduce((m, s) => Math.max(m, s.maxInterFrameGapMs || 0), 0))
    const framesSum = group.reduce((acc, s) => acc + (s.streamFrames || 0), 0)
    const toolCallsTotal = group.reduce((acc, s) => acc + (s.toolCalls || 0), 0)
    const toolErrorsTotal = group.reduce((acc, s) => acc + (s.toolErrors || 0), 0)
    const integrityChecked = group.filter((s) => typeof s.sseIntegrityOk === 'boolean')
    const integrityOkCount = integrityChecked.filter((s) => s.sseIntegrityOk === true).length
    const rssVals = group
      .map((s) => s.workerRssMb)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)

    out.push({
      bucket: spec.label,
      turns: group.length,
      ttftP50Ms: pct(ttfts, 50),
      ttftP95Ms: pct(ttfts, 95),
      turnP50Ms: pct(turnDurations, 50),
      turnP95Ms: pct(turnDurations, 95),
      maxGapMs,
      avgFramesPerTurn: round1(framesSum / group.length),
      toolCallsTotal,
      toolErrorsTotal,
      toolErrorRatePct: toolCallsTotal > 0 ? round2((toolErrorsTotal / toolCallsTotal) * 100) : 0,
      sseIntegrityPassPct:
        integrityChecked.length > 0 ? round2((integrityOkCount / integrityChecked.length) * 100) : null,
      ...(rssVals.length > 0
        ? {
            avgWorkerRssMb: round1(rssVals.reduce((a, b) => a + b, 0) / rssVals.length),
            peakWorkerRssMb: round1(Math.max(...rssVals)),
          }
        : {}),
    })
  }
  return out
}

/**
 * Checks turn integrity across both authoritative `assistant/message` text and per-step streamed text,
 * avoiding false negatives when one channel arrives before the other or has trailing framing differences.
 */
export function verifyTurnSseIntegrity(
  lastAssistantMessageText: string,
  currentStepStreamText: string,
  expectedTurn?: number,
): SseIntegrityVerification {
  const trimmedMsg = lastAssistantMessageText.trim()
  const trimmedStream = currentStepStreamText.trim()
  let firstError: SseIntegrityVerification | null = null
  if (trimmedMsg.length > 0) {
    const res = verifySseIntegrityText(lastAssistantMessageText, expectedTurn)
    if (res.valid) return res
    firstError = res
  }
  if (trimmedStream.length > 0 && currentStepStreamText !== lastAssistantMessageText) {
    const res = verifySseIntegrityText(currentStepStreamText, expectedTurn)
    if (res.valid) return res
    if (!firstError) firstError = res
  }
  return firstError ?? verifySseIntegrityText('', expectedTurn)
}

/**
 * Extracts text content from a DSH `assistant/message` event payload across known DSH wire shapes.
 */
export function extractAssistantMessageText(evObj: Record<string, unknown>): string {
  const data = (evObj.data ?? evObj) as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') return ''
  const direct = data.text ?? data.content
  if (typeof direct === 'string') return direct
  const nestedMsg = data.message as Record<string, unknown> | undefined
  if (nestedMsg && typeof nestedMsg === 'object') {
    if (typeof nestedMsg.content === 'string') return nestedMsg.content
    if (typeof nestedMsg.text === 'string') return nestedMsg.text
  }
  const parts = Array.isArray(data.content)
    ? data.content
    : Array.isArray(nestedMsg?.content)
      ? (nestedMsg.content as unknown[])
      : Array.isArray(data.parts)
        ? data.parts
        : []
  const chunks: string[] = []
  for (const part of parts) {
    if (typeof part === 'string') {
      chunks.push(part)
    } else if (part && typeof part === 'object') {
      const p = part as Record<string, unknown>
      if ((p.type === 'text' || p.type === undefined) && typeof p.text === 'string') {
        chunks.push(p.text)
      }
    }
  }
  return chunks.join('')
}

const ASSISTANT_STREAM_LIFECYCLE_TYPES = new Set([
  'start',
  'end',
  'finish',
  'abort',
  'reset',
  'error',
  'heartbeat',
  'ping',
])

const BASH_TOOL_FAILURE_MARKER_RE =
  /^(?:\[exit code:\s*[1-9]\d*\]|\[killed by signal:\s*[^\]]+\]|\[timed out after\s+[^\]]+\]|\[stopped:\s*[^\]]+\]|\[sandbox(?:\s+denied|:[^\]]*(?:denied|failed))[^\]]*\])\s*$/m

// Real `@deepseek-ai/dsh-tool-jobs` + `@deepseek-ai/dsh-tool-bash` background `job_output` terminal failure status lines
// (DSH sets `isError: false` for background job non-zero exits / kills / sandbox denials just like foreground bash) (R5-P1-2)
const JOB_TOOL_FAILURE_MARKER_RE =
  /^\[status:\s*(?:completed,\s*exit code:\s*[1-9]\d*(?:;[^\n]*)?|completed,\s*exit code:\s*0;\s*\[sandbox(?:\s+denied|:[^\n]*(?:denied|failed))[^\n]*\]|killed\b[^\n]*|failed\b[^\n]*)\]\s*$/m

const ASSISTANT_STREAM_CONTENT_CHUNK_TYPES = new Set([
  'block-start',
  'text-delta',
  'content-delta',
  'reasoning-delta',
  'thinking-delta',
  'thought-delta',
  'tool-call-delta',
  'tool-call-start',
  'block-end',
])

const ASSISTANT_STREAM_NON_CONTENT_CHUNK_TYPES = new Set([
  'start',
  'end',
  'finish',
  'done',
  'complete',
  'completed',
  'usage',
  'error',
  'abort',
  'aborted',
  'reset',
  'heartbeat',
  'ping',
])

/**
 * Returns `true` ONLY when a DSH `assistant-stream` frame carries actual model content/tool chunk data
 * (excluding synchronous lifecycle envelopes like DSH 0.4.0 `frame.type === 'start'` / `'end'` and
 * non-content inner chunks like `usage` / `finish` / `error`).
 * Prevents TTFT corruption and false zero-output turn passes (P1-3, R4-P2-1).
 */
export function isAssistantStreamContentFrame(frame: unknown): boolean {
  if (!frame || typeof frame !== 'object') return false
  const f = frame as Record<string, unknown>
  const topType = String(f.type ?? f.kind ?? '').toLowerCase()
  if (ASSISTANT_STREAM_LIFECYCLE_TYPES.has(topType)) return false
  if (topType === 'chunk') {
    if (!f.chunk || typeof f.chunk !== 'object') return false
    const c = f.chunk as Record<string, unknown>
    const chunkType = String(c.type ?? c.kind ?? '').toLowerCase()
    if (ASSISTANT_STREAM_NON_CONTENT_CHUNK_TYPES.has(chunkType)) return false
    if (ASSISTANT_STREAM_CONTENT_CHUNK_TYPES.has(chunkType)) return true
    return Boolean(
      typeof c.text === 'string' ||
        typeof c.delta === 'string' ||
        (c.delta && typeof c.delta === 'object') ||
        /delta|tool/.test(chunkType),
    )
  }
  return Boolean(
    typeof f.delta === 'string' ||
      (f.delta && typeof f.delta === 'object') ||
      typeof f.text === 'string' ||
      /delta|tool/.test(topType),
  )
}

/**
 * Extracts incremental assistant text delta from a DSH `assistant-stream` frame (strictly ignoring
 * lifecycle frames and reasoning/thinking/thought chunks). Supports both real DSH 0.4.0 wrapped
 * `SessionAssistantStreamFrame` (`{ type: 'chunk', chunk: { type: 'text-delta', text } }`) and
 * direct legacy delta frames (P1-1).
 */
export function extractAssistantStreamTextDelta(frame: unknown): string {
  if (!frame || typeof frame !== 'object') return ''
  const f = frame as Record<string, unknown>
  const topType = String(f.type ?? f.kind ?? '').toLowerCase()
  if (ASSISTANT_STREAM_LIFECYCLE_TYPES.has(topType)) return ''

  // Unwrap real DSH 0.4.0 `SessionAssistantStreamFrame` (`{ type: 'chunk', chunk: { ... } }`)
  const target =
    topType === 'chunk' && f.chunk && typeof f.chunk === 'object' ? (f.chunk as Record<string, unknown>) : f

  const frameTag = `${String(target.type ?? '')} ${String(target.kind ?? '')}`.toLowerCase()
  if (/reason|think|thought/.test(frameTag)) return ''
  if (target.kind === 'text-delta' || target.type === 'text-delta' || target.type === 'content-delta') {
    if (typeof target.text === 'string') return target.text
    if (typeof target.delta === 'string') return target.delta
  }
  const delta = target.delta as Record<string, unknown> | undefined
  if (delta && typeof delta === 'object') {
    const deltaTag = `${String(delta.type ?? '')} ${String(delta.kind ?? '')}`.toLowerCase()
    if (/reason|think|thought/.test(deltaTag)) return ''
    if (typeof delta.text === 'string') return delta.text
    if (typeof delta.content === 'string') return delta.content
  }
  return ''
}

/**
 * Accurately detects tool execution errors across real DSH 0.4.0 `tool/result` wire shapes:
 *   1. `data.message.isError === true` or structured `data.error` (`@deepseek-ai/dsh-session`)
 *   2. Non-zero exit / signal / timeout / stopped / sandbox-denial or runner-failure markers
 *      rendered by `@deepseek-ai/dsh-tool-bash`, `@deepseek-ai/dsh-tool-jobs`, & `@deepseek-ai/dsh-sandbox`
 *   3. Legacy top-level `data.isError === true`, `data.ok === false`, or `data.exitCode !== 0` (P1-2, R4-P1-4, R5-P1-2)
 */
export function isToolResultError(evObj: Record<string, unknown>): boolean {
  const data = (evObj.data ?? evObj) as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') return false
  if (data.isError === true || data.ok === false || (typeof data.exitCode === 'number' && data.exitCode !== 0)) {
    return true
  }
  if (data.error && (typeof data.error === 'object' || (typeof data.error === 'string' && data.error.trim().length > 0))) {
    return true
  }
  const msg = data.message as Record<string, unknown> | undefined
  if (msg && typeof msg === 'object' && msg.isError === true) {
    return true
  }
  const renderedText = extractAssistantMessageText(evObj)
  if (renderedText && (BASH_TOOL_FAILURE_MARKER_RE.test(renderedText) || JOB_TOOL_FAILURE_MARKER_RE.test(renderedText))) {
    return true
  }
  return false
}

export interface StateStreamGuard {
  onFollowSeq: (seq: number) => void
  onTurnStart: () => void
  onFollowTurnActivity: (seq?: number) => void
  onTurnSettled: (settledBeforeStateIdle: boolean) => void
  onIdleStateBetweenTurns: (st: { running?: boolean; cursor?: number }) => void
  onStateUpdate: (st: { running?: boolean; cursor?: number }) => 'ignore' | 'running' | 'idle'
  resetOnReconnect: () => void
  sawRunningForActiveTurn: () => boolean
}

/**
 * Cross-stream synchronization guard preventing delayed `state-1` (`running: true -> false`)
 * frames from an earlier turn that settled via `follow-1` `turn/end` from leaking into Turn N+1
 * under `turnThinkMs = 0` in `--mode=long-horizon`, while allowing cursor-proven fresh
 * `{ running: true, cursor > turnMinCursor }` transitions without cascading drops (P1-4, R4-P1-3, R5-P2-1).
 */
export function createStateStreamGuard(): StateStreamGuard {
  let lastFollowSeq = -1
  let turnMinCursor = -1
  let turnSawFollowActivity = false
  let turnSawRunning = false
  let pendingStaleIdleCycles = 0

  return {
    onFollowSeq(seq: number) {
      if (Number.isFinite(seq) && seq > lastFollowSeq) {
        lastFollowSeq = seq
      }
    },
    onTurnStart() {
      turnMinCursor = lastFollowSeq
      turnSawFollowActivity = false
      turnSawRunning = false
    },
    onFollowTurnActivity(seq?: number) {
      if (typeof seq === 'number' && Number.isFinite(seq) && seq > lastFollowSeq) {
        lastFollowSeq = seq
      }
      turnSawFollowActivity = true
      pendingStaleIdleCycles = 0
    },
    onTurnSettled(settledBeforeStateIdle: boolean) {
      if (settledBeforeStateIdle) {
        pendingStaleIdleCycles++
      }
      turnSawRunning = false
      turnSawFollowActivity = false
    },
    onIdleStateBetweenTurns(st: { running?: boolean; cursor?: number }) {
      if (st.running === false && pendingStaleIdleCycles > 0) {
        pendingStaleIdleCycles = Math.max(0, pendingStaleIdleCycles - 1)
      }
    },
    onStateUpdate(st: { running?: boolean; cursor?: number }): 'ignore' | 'running' | 'idle' {
      const hasCursor = typeof st.cursor === 'number' && Number.isFinite(st.cursor)
      if (hasCursor && turnMinCursor >= 0 && (st.cursor as number) <= turnMinCursor) {
        if (st.running === false && pendingStaleIdleCycles > 0) {
          pendingStaleIdleCycles--
        }
        return 'ignore'
      }
      // Cursor strictly advanced past prior turn's last follow seq -> provably belongs to active turn
      if (hasCursor && turnMinCursor >= 0 && (st.cursor as number) > turnMinCursor) {
        pendingStaleIdleCycles = 0
        if (st.running === true) {
          turnSawRunning = true
          return 'running'
        }
        if (turnSawRunning && st.running === false) {
          return 'idle'
        }
        return 'ignore'
      }
      // Cursorless fallback (older/mock state streams or pre-snapshot)
      if (pendingStaleIdleCycles > 0 && !turnSawFollowActivity) {
        if (st.running === false) {
          pendingStaleIdleCycles = Math.max(0, pendingStaleIdleCycles - 1)
        }
        return 'ignore'
      }
      if (st.running === true) {
        turnSawRunning = true
        return 'running'
      }
      if (turnSawRunning && st.running === false) {
        return 'idle'
      }
      return 'ignore'
    },
    resetOnReconnect() {
      lastFollowSeq = -1
      turnMinCursor = -1
      turnSawFollowActivity = false
      turnSawRunning = false
      pendingStaleIdleCycles = 0
    },
    sawRunningForActiveTurn() {
      return turnSawRunning
    },
  }
}

export type BenchRunMode = 'fixed' | 'drain-pool' | 'soak' | 'long-horizon'

/**
 * Preflight check reconciling `--verify-sse-integrity` (or `--mode=long-horizon` default)
 * with `@dinkerlay/mock-llm`'s advertised `/health.sseIntegrityMarker` capability (P1-4, P2-5).
 * Treats both `false` and `undefined` (older mock-llm lacking the field) as unsupported.
 */
export function resolveSseIntegrityPreflight(opts: {
  verifySseIntegrity: boolean
  explicitVerifyIntegrity: boolean
  mockSseIntegrityMarker?: boolean
  mockProfile?: string
}): { enabled: boolean; warning?: string } {
  if (!opts.verifySseIntegrity) return { enabled: false }
  if (opts.mockSseIntegrityMarker !== true) {
    const profileDesc = opts.mockProfile ?? 'unknown'
    const reported = opts.mockSseIntegrityMarker === false ? 'false' : 'missing/undefined'
    if (opts.explicitVerifyIntegrity) {
      throw new Error(
        `--verify-sse-integrity requires @dinkerlay/mock-llm with sseIntegrityMarker=true ` +
          `(current /health reports sseIntegrityMarker=${reported}, profile=${profileDesc}). ` +
          `Start mock-llm with --profile=stress-exec or MOCK_LLM_SSE_INTEGRITY_MARKER=true, or pass --no-verify-sse-integrity.`,
      )
    }
    return {
      enabled: false,
      warning:
        `[warn] Disabling automatic SSE integrity verification: remote mock-llm reports sseIntegrityMarker=${reported} ` +
        `(profile=${profileDesc}). Start mock-llm with --profile=stress-exec or MOCK_LLM_SSE_INTEGRITY_MARKER=true to enable [SSE_OK] anchor verification.`,
    }
  }
  return { enabled: true }
}

/**
 * Resolves default transient HTTP 503 retry budget by benchmark mode (P2-4).
 */
export function resolveEffectiveMax503Retries(mode: BenchRunMode, explicitMax503Retries?: number): number {
  if (explicitMax503Retries !== undefined) return explicitMax503Retries
  return mode === 'drain-pool' || mode === 'soak' || mode === 'long-horizon' ? 6 : 0
}

/**
 * Determines whether the current telemetry tick should contribute to steady-state concurrency percentiles (P2-4).
 */
export function shouldRecordSteadyStateConcurrencySample(opts: {
  mode: BenchRunMode
  elapsedMs: number
  userStaggerMs: number
  nowMs: number
  soakStopAt: number
  drainCursor: number
  drainQueueLen: number
  liveRunning: number
}): boolean {
  if (opts.liveRunning <= 0) return false
  const pastRamp = opts.mode === 'fixed' || opts.mode === 'long-horizon' || opts.elapsedMs >= opts.userStaggerMs
  const stillSteady =
    opts.mode === 'soak'
      ? opts.nowMs < opts.soakStopAt
      : opts.mode === 'fixed' || opts.mode === 'long-horizon' || opts.drainCursor < opts.drainQueueLen
  return pastRamp && stillSteady
}

export interface SandboxCounterSnapshot {
  admitted: number
  completed: number
  exitedNonZero: number
  execInfraFailed: number
  infraFailed: number
  timedOut: number
  rejectedFull: number
  rejectedPressure?: number
}

export interface SandboxHealthSummary {
  admitted: number
  completed: number
  exitedNonZero: number
  execInfraFailed: number
  infraFailed: number
  timedOut: number
  rejectedFull: number
  rejectedPressure: number
  rejected429: number
  infraBadTotal: number
  execFinishedTotal: number
  finishedTotal: number
  execInfraHealthPct: number
  infraHealthPct: number
  admissionHealthPct: number
  backpressureRatePct: number
  commandExitZeroPct: number
}

/**
 * Computes 5-dimensional sandbox delta health aligned with `/ops` Panel 5 (P1-1 + P2-3).
 *
 * Clamps atomic leaf deltas first and derives `infraFailed = execInfraFailed + timedOut`,
 * `rejected429 = rejectedFull + rejectedPressure`, and `infraBadTotal = infraFailed + rejected429`
 * so counter resets across runner restarts NEVER violate `admissionHealthPct <= execInfraHealthPct`
 * or `0 <= backpressureRatePct <= 100`.
 */
export function computeSandboxHealthDelta(
  before: SandboxCounterSnapshot,
  after: SandboxCounterSnapshot,
): SandboxHealthSummary {
  const admitted = Math.max(0, after.admitted - before.admitted)
  const completed = Math.max(0, after.completed - before.completed)
  const exitedNonZero = Math.max(0, after.exitedNonZero - before.exitedNonZero)
  const execInfraFailed = Math.max(0, after.execInfraFailed - before.execInfraFailed)
  const timedOut = Math.max(0, after.timedOut - before.timedOut)
  const rejectedFull = Math.max(0, after.rejectedFull - before.rejectedFull)
  const rejectedPressure = Math.max(0, (after.rejectedPressure ?? 0) - (before.rejectedPressure ?? 0))
  const rejected429 = rejectedFull + rejectedPressure
  const infraFailed = execInfraFailed + timedOut

  const sbxNormalTotal = completed + exitedNonZero
  const execFinishedTotal = sbxNormalTotal + execInfraFailed
  const infraBadTotal = infraFailed + rejected429
  const finishedTotal = sbxNormalTotal + infraBadTotal

  const execInfraHealthPct = execFinishedTotal > 0 ? round2((sbxNormalTotal / execFinishedTotal) * 100) : 100
  const admissionHealthPct = finishedTotal > 0 ? round2((sbxNormalTotal / finishedTotal) * 100) : 100
  const backpressureRatePct = finishedTotal > 0 ? round2(((rejected429 + timedOut) / finishedTotal) * 100) : 0
  const commandExitZeroPct = sbxNormalTotal > 0 ? round2((completed / sbxNormalTotal) * 100) : 100

  return {
    admitted,
    completed,
    exitedNonZero,
    execInfraFailed,
    infraFailed,
    timedOut,
    rejectedFull,
    rejectedPressure,
    rejected429,
    infraBadTotal,
    execFinishedTotal,
    finishedTotal,
    execInfraHealthPct,
    infraHealthPct: execInfraHealthPct,
    admissionHealthPct,
    backpressureRatePct,
    commandExitZeroPct,
  }
}

export interface SandboxPoolTotal {
  nodes: number
  capacity: number
  admitted: number
  completed: number
  exitedNonZero: number
  execInfraFailed: number
  infraFailed: number
  queuedTotal: number
  timedOut: number
  rejectedFull: number
  rejectedPressure: number
}

export interface SandboxPoolPollSample {
  onlineNodes: number
  running?: number
  capacity: number
  queued?: number
  queueWaitP95Ms?: number
  totalAdmitted?: number
  totalCompleted?: number
  totalExitedNonZero?: number
  totalExecInfraFailed?: number
  totalInfraFailed?: number
  totalQueued?: number
  totalTimedOut: number
  totalRejectedFull: number
  totalRejectedPressure?: number
}

export interface SandboxExecClassTotal {
  capacity: number
  peakRunning: number
  peakQueued: number
  peakQueueWaitP95Ms: number
  admitted: number
  timedOut: number
  rejectedFull: number
}

export interface SandboxExecClassPollSample {
  running: number
  capacity: number
  queued: number
  queueWaitP95Ms: number
  totalAdmitted?: number
  totalTimedOut?: number
  totalRejectedFull?: number
}

/**
 * Merges a `/api/ops/sandboxes` pool poll sample into `prev`, always reflecting live `nodes`/`capacity`
 * while preserving last-seen cumulative counters if all nodes in the pool disconnect (`onlineNodes <= 0`).
 */
export function mergeSandboxPoolTotal(
  prev: SandboxPoolTotal,
  sample: SandboxPoolPollSample,
): SandboxPoolTotal {
  if (sample.onlineNodes <= 0) {
    return { ...prev, nodes: 0, capacity: 0 }
  }
  const timedOut = sample.totalTimedOut ?? 0
  const infraFailed = sample.totalInfraFailed ?? 0
  return {
    nodes: sample.onlineNodes,
    capacity: sample.capacity,
    admitted: sample.totalAdmitted ?? 0,
    completed: sample.totalCompleted ?? 0,
    exitedNonZero: sample.totalExitedNonZero ?? 0,
    execInfraFailed: sample.totalExecInfraFailed ?? Math.max(0, infraFailed - timedOut),
    infraFailed,
    queuedTotal: sample.totalQueued ?? 0,
    timedOut,
    rejectedFull: sample.totalRejectedFull ?? 0,
    rejectedPressure: sample.totalRejectedPressure ?? 0,
  }
}

/**
 * Merges a `/api/ops/sandboxes` unified exec-class lane sample into `prev`, preserving cumulative
 * lane counters when no unified sandbox node is currently online (`unifiedOnline === false`).
 */
export function mergeSandboxExecClassTotal(
  prev: SandboxExecClassTotal,
  lane: SandboxExecClassPollSample,
  unifiedOnline: boolean,
): SandboxExecClassTotal {
  return {
    capacity: lane.capacity,
    peakRunning: Math.max(prev.peakRunning, lane.running),
    peakQueued: Math.max(prev.peakQueued, lane.queued),
    peakQueueWaitP95Ms: Math.max(prev.peakQueueWaitP95Ms, lane.queueWaitP95Ms || 0),
    admitted: unifiedOnline ? (lane.totalAdmitted ?? 0) : prev.admitted,
    timedOut: unifiedOnline ? (lane.totalTimedOut ?? 0) : prev.timedOut,
    rejectedFull: unifiedOnline ? (lane.totalRejectedFull ?? 0) : prev.rejectedFull,
  }
}

/**
 * Aggregates per-pool cumulative totals into a `SandboxCounterSnapshot` for `computeSandboxHealthDelta`.
 */
export function sandboxPoolsToCounterSnapshot(
  pools: readonly SandboxPoolTotal[],
): SandboxCounterSnapshot {
  const sum = (pick: (p: SandboxPoolTotal) => number): number => pools.reduce((acc, p) => acc + pick(p), 0)
  return {
    admitted: sum((p) => p.admitted),
    completed: sum((p) => p.completed),
    exitedNonZero: sum((p) => p.exitedNonZero),
    execInfraFailed: sum((p) => p.execInfraFailed),
    infraFailed: sum((p) => p.infraFailed),
    timedOut: sum((p) => p.timedOut),
    rejectedFull: sum((p) => p.rejectedFull),
    rejectedPressure: sum((p) => p.rejectedPressure),
  }
}
