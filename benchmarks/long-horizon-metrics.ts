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
  readonly sseIntegrityOk: boolean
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
  readonly sseIntegrityPassPct: number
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
    const integrityOkCount = group.filter((s) => s.sseIntegrityOk).length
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
      sseIntegrityPassPct: round2((integrityOkCount / group.length) * 100),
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

/**
 * Extracts incremental assistant text delta from a DSH `assistant-stream` frame (strictly ignoring reasoning/thinking).
 */
export function extractAssistantStreamTextDelta(frame: unknown): string {
  if (!frame || typeof frame !== 'object') return ''
  const f = frame as Record<string, unknown>
  const frameTag = `${String(f.type ?? '')} ${String(f.kind ?? '')}`.toLowerCase()
  if (/reason|think|thought/.test(frameTag)) return ''
  if (f.kind === 'text-delta' || f.type === 'text-delta' || f.type === 'content-delta') {
    if (typeof f.delta === 'string') return f.delta
    if (typeof f.text === 'string') return f.text
  }
  const delta = f.delta as Record<string, unknown> | undefined
  if (delta && typeof delta === 'object') {
    const deltaTag = `${String(delta.type ?? '')} ${String(delta.kind ?? '')}`.toLowerCase()
    if (/reason|think|thought/.test(deltaTag)) return ''
    if (typeof delta.text === 'string') return delta.text
    if (typeof delta.content === 'string') return delta.content
  }
  return ''
}

export type BenchRunMode = 'fixed' | 'drain-pool' | 'soak' | 'long-horizon'

/**
 * Preflight check reconciling `--verify-sse-integrity` (or `--mode=long-horizon` default)
 * with `@dinkerlay/mock-llm`'s advertised `/health.sseIntegrityMarker` capability (P1-4).
 */
export function resolveSseIntegrityPreflight(opts: {
  verifySseIntegrity: boolean
  explicitVerifyIntegrity: boolean
  mockSseIntegrityMarker?: boolean
  mockProfile?: string
}): { enabled: boolean; warning?: string } {
  if (!opts.verifySseIntegrity) return { enabled: false }
  if (opts.mockSseIntegrityMarker === false) {
    const profileDesc = opts.mockProfile ?? 'unknown'
    if (opts.explicitVerifyIntegrity) {
      throw new Error(
        `--verify-sse-integrity requires @dinkerlay/mock-llm with sseIntegrityMarker=true ` +
          `(current /health reports sseIntegrityMarker=false, profile=${profileDesc}). ` +
          `Start mock-llm with --profile=stress-exec or MOCK_LLM_SSE_INTEGRITY_MARKER=true, or pass --no-verify-sse-integrity.`,
      )
    }
    return {
      enabled: false,
      warning:
        `[warn] Disabling automatic SSE integrity verification: remote mock-llm reports sseIntegrityMarker=false ` +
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
