#!/usr/bin/env node
/**
 * Multi-User × Multi-Session Live Cluster Load Simulator for `dsh-server` v2.
 *
 * Delegates 100% of LLM inference & multi-turn public benchmark catalogs to the
 * standalone open-source `@dinkerlay/mock-llm` service (`https://github.com/DinkerLay/mock-llm`):
 *
 *   - N real users (`user0..userN`), each logging in ONCE (reusing their own cookie)
 *   - Each user maintains K concurrent parallel sessions (`drain-pool` continuous refill or `fixed`)
 *   - Samples real multi-turn scenarios across all 8 categories via `POST /v1/scenarios/sample`
 *   - Real full-duplex WebSocket `/api/remote.mux` (`session/follow` + `assistantStream: true`)
 *   - Real `write`/`read`/`edit`/`grep`/`bash` execution routed across `light` & `heavy` `bwrap` sandboxes
 *   - Strict 200 tokens/sec LLM streaming verification + per-turn golden markers + live `/api/ops/*` telemetry
 *   - Non-destructive: automatically restores modified test quotas and deletes temporary mock key on exit
 *
 * Usage:
 *   npx tsx benchmarks/cluster-e2e-load.ts \
 *     --url=http://10.168.0.9:3080 \
 *     --ops-url=http://10.168.0.9:3090 \
 *     --mock-url=http://10.168.0.10:4900/v1 \
 *     --mode=drain-pool --users=50 --sessions-per-user=10 --cleanup
 */

import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import {
  classifyFailureKind,
  computeBaselineSummary,
  DEFAULT_ADAPTIVE_TIMEOUT_POLICY,
  resolveTurnTimeoutMs,
  type AdaptiveTimeoutPolicy,
  type FailureKind,
  type TimeoutMode,
} from './adaptive-timeout.js'
import {
  computeSandboxHealthDelta,
  computeTurnBucketDegradation,
  createStateStreamGuard,
  createTailWindowBuffer,
  extractAssistantMessageText,
  extractAssistantStreamTextDelta,
  isAssistantStreamContentFrame,
  isToolResultError,
  resolveEffectiveMax503Retries,
  resolveSseIntegrityPreflight,
  shouldRecordSteadyStateConcurrencySample,
  verifyTurnSseIntegrity,
  type SandboxCounterSnapshot,
  type TailWindowBuffer,
  type TurnLatencySample,
} from './long-horizon-metrics.js'

interface CliArgs {
  url: string
  opsUrl: string
  mockUrl: string
  mockModel: string
  explicitMockModel: boolean
  adminUser: string
  adminPass: string
  userPrefix: string
  userPass: string
  users: number
  onlineUsers?: number
  sessionsPerUser: number
  sessionsMin?: number
  sessionsMax?: number
  durationSec?: number
  churnMinTasks: number
  churnMaxTasks: number
  tasksPerSession: number
  mode: 'fixed' | 'drain-pool' | 'soak' | 'long-horizon'
  stressMode: 'task-per-turn' | 'stateful-project'
  verifySseIntegrity: boolean
  explicitVerifyIntegrity: boolean
  wsReconnectEvery: number
  mockCategories: string
  mockDatasets: string
  mockDepthTier: '' | 'short' | 'medium' | 'long'
  mockMinIdleSec?: number
  mockMaxIdleSec?: number
  mockChainTurns: number
  mockMultiTurnRatio?: number
  mockSampleMode: 'weighted' | 'drain-all'
  turnThinkMs: number
  drainRounds: number
  drainTasks?: number
  refillJitterMs: number
  max503Retries?: number
  userStaggerMs: number
  sessionStaggerMs: number
  thinkMs: number
  taskTimeoutMode: TimeoutMode
  taskTimeoutMs: number
  timeoutMultiplier: number
  timeoutMinMs: number
  timeoutMaxMs: number
  stallTimeoutMs: number
  seed: number
  cleanup: boolean
  reportOut?: string
}

function parseArgs(): CliArgs {
  let explicitTimeoutMode = false
  let explicitFixedTimeout = false
  let explicitUserPrefix = Boolean(process.env.BENCH_USER_PREFIX)
  let explicitChainTurns = false
  let explicitMultiTurnRatio = false
  let explicitTurnThinkMs = false
  let explicitVerifyIntegrity = false
  const args: CliArgs = {
    url: process.env.BENCH_GATEWAY_URL ?? 'http://127.0.0.1:3080',
    opsUrl: process.env.BENCH_OPS_URL ?? 'http://127.0.0.1:3090',
    mockUrl: process.env.BENCH_MOCK_LLM_URL ?? 'http://mock-llm:4900/v1',
    mockModel: process.env.DSH_MOCK_LLM_MODEL ?? 'mock-llm-v1',
    explicitMockModel: Boolean(process.env.DSH_MOCK_LLM_MODEL),
    adminUser: process.env.BENCH_ADMIN_USER ?? 'admin',
    adminPass: process.env.BENCH_ADMIN_PASS ?? 'ding1032',
    userPrefix: process.env.BENCH_USER_PREFIX ?? 'user',
    userPass: process.env.BENCH_USER_PASS ?? 'ding1032',
    users: 10,
    onlineUsers: undefined,
    sessionsPerUser: 3,
    sessionsMin: undefined,
    sessionsMax: undefined,
    durationSec: undefined,
    churnMinTasks: 1,
    churnMaxTasks: 3,
    tasksPerSession: 1,
    mode: 'drain-pool',
    stressMode: 'task-per-turn',
    verifySseIntegrity: false,
    explicitVerifyIntegrity: false,
    wsReconnectEvery: 0,
    mockCategories: '',
    mockDatasets: '',
    mockDepthTier: '',
    mockMinIdleSec: undefined,
    mockMaxIdleSec: undefined,
    mockChainTurns: 1,
    mockMultiTurnRatio: 0.35,
    mockSampleMode: 'weighted',
    turnThinkMs: 2_000,
    drainRounds: 1,
    drainTasks: undefined,
    refillJitterMs: 800,
    max503Retries: undefined,
    userStaggerMs: 4_000,
    sessionStaggerMs: 1_500,
    thinkMs: 1_800,
    taskTimeoutMode: DEFAULT_ADAPTIVE_TIMEOUT_POLICY.mode,
    taskTimeoutMs: DEFAULT_ADAPTIVE_TIMEOUT_POLICY.fixedTimeoutMs,
    timeoutMultiplier: DEFAULT_ADAPTIVE_TIMEOUT_POLICY.multiplier,
    timeoutMinMs: DEFAULT_ADAPTIVE_TIMEOUT_POLICY.minTimeoutMs,
    timeoutMaxMs: DEFAULT_ADAPTIVE_TIMEOUT_POLICY.maxTimeoutMs,
    stallTimeoutMs: 180_000,
    seed: 20261231,
    cleanup: true,
  }
  for (const raw of process.argv.slice(2)) {
    if (raw === '--no-cleanup') {
      args.cleanup = false
      continue
    }
    if (raw === '--cleanup') {
      args.cleanup = true
      continue
    }
    if (raw === '--verify-sse-integrity') {
      explicitVerifyIntegrity = true
      args.explicitVerifyIntegrity = true
      args.verifySseIntegrity = true
      continue
    }
    if (raw === '--no-verify-sse-integrity') {
      explicitVerifyIntegrity = true
      args.explicitVerifyIntegrity = true
      args.verifySseIntegrity = false
      continue
    }
    const eq = raw.indexOf('=')
    if (eq === -1) continue
    const k = raw.slice(0, eq)
    const v = raw.slice(eq + 1)
    if (k === '--url') args.url = v.replace(/\/+$/, '')
    else if (k === '--ops-url') args.opsUrl = v.replace(/\/+$/, '')
    else if (k === '--mock-url') args.mockUrl = v.replace(/\/+$/, '')
    else if (k === '--mock-model') {
      args.explicitMockModel = true
      args.mockModel = v
    } else if (k === '--admin-user') args.adminUser = v
    else if (k === '--admin-pass') args.adminPass = v
    else if (k === '--user-prefix') {
      explicitUserPrefix = true
      args.userPrefix = v
    } else if (k === '--user-pass') args.userPass = v
    else if (k === '--users' || k === '--total-users') args.users = Math.max(1, Number(v) || 10)
    else if (k === '--online-users') args.onlineUsers = Math.max(1, Number(v) || 10)
    else if (k === '--sessions-per-user') args.sessionsPerUser = Math.max(1, Number(v) || 3)
    else if (k === '--sessions-min') args.sessionsMin = Math.max(1, Number(v) || 1)
    else if (k === '--sessions-max') args.sessionsMax = Math.max(1, Number(v) || 2)
    else if (k === '--duration-sec') args.durationSec = Math.max(10, Number(v) || 7200)
    else if (k === '--user-churn-tasks') {
      const n = Math.max(1, Number(v) || 2)
      args.churnMinTasks = n
      args.churnMaxTasks = n
    } else if (k === '--churn-min') args.churnMinTasks = Math.max(1, Number(v) || 1)
    else if (k === '--churn-max') args.churnMaxTasks = Math.max(1, Number(v) || 3)
    else if (k === '--tasks-per-session') args.tasksPerSession = Math.max(1, Number(v) || 1)
    else if (k === '--mode' && (v === 'fixed' || v === 'drain-pool' || v === 'soak' || v === 'long-horizon')) {
      args.mode = v
    } else if (k === '--stress-mode' && (v === 'task-per-turn' || v === 'stateful-project')) {
      args.stressMode = v
    } else if (k === '--ws-reconnect-every') {
      args.wsReconnectEvery = Math.max(0, Math.floor(Number(v) || 0))
    } else if (k === '--workload') {
      if (v !== 'mock-llm') {
        throw new Error(
          `Legacy --workload=${v} was removed from dsh-server. Use standalone @dinkerlay/mock-llm (--workload=mock-llm or omit flag).`,
        )
      }
    } else if (k === '--mock-categories') args.mockCategories = v.trim()
    else if (k === '--mock-datasets') args.mockDatasets = v.trim()
    else if (k === '--depth-tier' && (v === 'short' || v === 'medium' || v === 'long' || v === '')) {
      args.mockDepthTier = v
    } else if (k === '--mock-min-idle-sec') {
      const n = Number(v)
      if (Number.isFinite(n) && n >= 0) args.mockMinIdleSec = n
    } else if (k === '--mock-max-idle-sec') {
      const n = Number(v)
      if (Number.isFinite(n) && n >= 0) args.mockMaxIdleSec = n
    } else if (k === '--chain-turns') {
      explicitChainTurns = true
      args.mockChainTurns = Math.min(500, Math.max(1, Math.floor(Number(v) || 1)))
    } else if (k === '--multi-turn-ratio') {
      explicitMultiTurnRatio = true
      const r = Number(v)
      args.mockMultiTurnRatio = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : undefined
    } else if (k === '--mock-sample-mode' && (v === 'weighted' || v === 'drain-all')) args.mockSampleMode = v
    else if (k === '--turn-think-ms') {
      explicitTurnThinkMs = true
      args.turnThinkMs = Math.max(0, Number(v) || 0)
    } else if (k === '--drain-rounds') args.drainRounds = Math.max(1, Number(v) || 1)
    else if (k === '--drain-tasks') args.drainTasks = Math.max(1, Number(v) || 1)
    else if (k === '--refill-jitter-ms') args.refillJitterMs = Math.max(0, Number(v) || 0)
    else if (k === '--max-503-retries') args.max503Retries = Math.max(0, Number(v) || 0)
    else if (k === '--user-stagger-ms' || k === '--ramp-ms') args.userStaggerMs = Math.max(0, Number(v) || 0)
    else if (k === '--session-stagger-ms' || k === '--slot-ramp-ms') args.sessionStaggerMs = Math.max(0, Number(v) || 0)
    else if (k === '--think-ms') args.thinkMs = Math.max(0, Number(v) || 0)
    else if (k === '--task-timeout-mode' && (v === 'adaptive' || v === 'fixed')) {
      explicitTimeoutMode = true
      args.taskTimeoutMode = v
    } else if (k === '--timeout-multiplier') {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) args.timeoutMultiplier = n
    } else if (k === '--timeout-min-ms') {
      args.timeoutMinMs = Math.max(15_000, Number(v) || DEFAULT_ADAPTIVE_TIMEOUT_POLICY.minTimeoutMs)
    } else if (k === '--timeout-max-ms') {
      args.timeoutMaxMs = Math.max(30_000, Number(v) || DEFAULT_ADAPTIVE_TIMEOUT_POLICY.maxTimeoutMs)
    } else if (k === '--timeout-ms' || k === '--task-timeout-ms') {
      explicitFixedTimeout = true
      args.taskTimeoutMs = Math.max(15_000, Number(v) || 360_000)
    } else if (k === '--stall-timeout-ms') {
      args.stallTimeoutMs = Math.max(15_000, Number(v) || 180_000)
    } else if (k === '--seed') args.seed = v === 'random' ? Date.now() : Number(v) || 20261231
    else if (k === '--report-out') args.reportOut = v
  }
  if (!explicitTimeoutMode && explicitFixedTimeout) {
    args.taskTimeoutMode = 'fixed'
  }
  if (args.mode === 'long-horizon') {
    if (!explicitChainTurns) args.mockChainTurns = 200
    if (!explicitTurnThinkMs) args.turnThinkMs = 0
    if (!explicitVerifyIntegrity) args.verifySseIntegrity = true
  }
  if ((explicitChainTurns && args.mockChainTurns > 1) || args.mode === 'long-horizon') {
    // Prevent default multiTurnRatio=0.35 from silently overriding an explicit multi-turn chain length
    if (!explicitMultiTurnRatio) args.mockMultiTurnRatio = undefined
  }
  // Never reuse production `user0..user9` accounts in soak mode unless explicitly requested (P2-6)
  if (args.mode === 'soak' && !explicitUserPrefix) {
    args.userPrefix = 'soak_u_'
  }
  return args
}

/** Fast deterministic Mulberry32 PRNG for reproducible random task sampling & arrival jitter. */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return Math.round(sorted[idx]! * 10) / 10
}

function extractCookieToken(setCookie: string | null): string | null {
  if (!setCookie) return null
  const m = /dsh_session=([^;]+)/.exec(setCookie)
  return m ? decodeURIComponent(m[1]!) : null
}

async function callDshRpc(
  gatewayUrl: string,
  token: string,
  endpoint: string,
  args: Record<string, unknown>,
): Promise<{
  status: number
  retryAfterSec?: number
  workerNode: string | null
  ok: boolean
  value?: unknown
  error?: { code?: string; message?: string }
  ms: number
}> {
  const started = performance.now()
  const res = await fetch(`${gatewayUrl}/api/${endpoint}`, {
    method: 'POST',
    headers: {
      cookie: `dsh_session=${encodeURIComponent(token)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method: endpoint,
      payload: { args },
    }),
  })
  const workerNode = res.headers.get('x-dsh-routed-worker') ?? res.headers.get('x-dsh-worker-node')
  const rawRetry = res.headers.get('retry-after')
  const parsedRetry = rawRetry !== null ? Number(rawRetry) : NaN
  const retryAfterSec = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined
  const json = (await res.json().catch(() => ({}))) as {
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
    error?: string
  }
  const ms = performance.now() - started
  if (!res.ok) {
    return {
      status: res.status,
      retryAfterSec,
      workerNode,
      ok: false,
      error: { code: `HTTP_${res.status}`, message: json.error },
      ms,
    }
  }
  return {
    status: res.status,
    retryAfterSec,
    workerNode,
    ok: Boolean(json.result?.ok),
    value: json.result?.value,
    error: json.result?.error,
    ms,
  }
}

async function opsApi<T>(opsUrl: string, adminToken: string, subPath: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${opsUrl}/api/ops/${subPath}`, {
    ...init,
    headers: {
      cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(`/api/ops/${subPath} HTTP ${res.status}: ${json.error ?? ''}`)
  return json
}

interface SessionTaskResult {
  username: string
  sessionSlot: number
  taskIndex: number
  taskId: string
  officialId: string
  suite: string
  language: string
  verifierType: string
  sourceUrl: string
  category: string
  difficulty: string
  execMode: 'live-exec' | 'script-verify'
  runId: string
  workerNode: string | null
  sessionCreateMs: number
  wsReadyMs: number
  ttftMs: number | null
  totalTaskMs: number
  estimatedPureLlmSec?: number
  estimatedIdleSec?: number
  turnEstimatedIdleSecs?: readonly (number | undefined)[]
  toolCallsObserved: number
  toolErrorsObserved?: number
  streamFramesObserved: number
  maxInterFrameGapMs?: number
  sseIntegrityChecked?: number
  sseIntegrityPassed?: number
  wsReconnectsCompleted?: number
  wsReconnectMaxSnapshotMs?: number
  turnSamples?: readonly TurnLatencySample[]
  gateway503Retries: number
  turnsCompleted: number
  turnsTotal: number
  passed: boolean
  failureKind: FailureKind
  verifiedMarker: boolean
  error?: string
}

/**
 * Executes a multi-turn session inside ONE persistent DSH session & ONE WebSocket `/api/remote.mux`,
 * sequentially running 1-500 real native DSH trace turns separated by optional think time (`turnThinkMs`),
 * verifying authoritative DSH `turn/end` completion, optional `[SSE_OK]` cryptographic payload integrity,
 * periodic WS reconnect snapshots, and per-turn degradation telemetry.
 */
interface MultiTurnWorkloadAdapter {
  readonly id: string
  readonly officialId?: string
  readonly datasetId?: string
  readonly category: string
  readonly depthTier?: string
  readonly title: string
  readonly language: string
  readonly sourceUrl?: string
  readonly estimatedPureLlmSec?: number
  readonly estimatedIdleSec?: number
  readonly turns: ReadonlyArray<{
    readonly turnIndex: number
    readonly title: string
    readonly stepCount?: number
    readonly estimatedPureLlmSec?: number
    readonly estimatedIdleSec?: number
    readonly buildPrompt: (runId: string, userTag: string) => string
    readonly expectedMarker: (runId: string) => string
  }>
}

async function runRealisticMultiTurnSession(opts: {
  gatewayUrl: string
  username: string
  token: string
  workspaceId: string
  sessionSlot: number
  taskIndex: number
  workload: MultiTurnWorkloadAdapter
  mockModel: string
  timeoutPolicy: AdaptiveTimeoutPolicy
  stallTimeoutMs: number
  turnThinkMs: number
  max503Retries: number
  stressMode?: 'task-per-turn' | 'stateful-project'
  verifySseIntegrity?: boolean
  wsReconnectEvery?: number
  getCurrentWorkerRssMb?: () => number
  rng: () => number
  onSessionActiveDelta: (delta: 1 | -1) => void
  onBackoffDelta?: (delta: 1 | -1) => void
  onGateway503?: () => void
}): Promise<SessionTaskResult> {
  const runId = crypto.randomBytes(4).toString('hex')
  const tStart = performance.now()
  const turnsTotal = opts.workload.turns.length
  let turnsCompleted = 0
  let workerNode: string | null = null
  let sessionCreateMs = 0
  let wsReadyMs = 0
  let ttftMs: number | null = null
  let toolCallsObserved = 0
  let toolErrorsObserved = 0
  let streamFramesObserved = 0
  let sessionMaxInterFrameGapMs = 0
  let sseIntegrityChecked = 0
  let sseIntegrityPassed = 0
  let wsReconnectsCompleted = 0
  let wsReconnectMaxSnapshotMs = 0
  let gateway503Retries = 0
  const turnSamples: TurnLatencySample[] = []

  const sleepBackoff503 = async (retryAfterSec?: number) => {
    const baseMs = Math.min(10_000, Math.max(1_500, (retryAfterSec ?? 4) * 1000))
    const jitterMs = Math.round((0.6 + opts.rng() * 0.7) * baseMs)
    opts.onBackoffDelta?.(1)
    try {
      await sleep(jitterMs)
    } finally {
      opts.onBackoffDelta?.(-1)
    }
  }

  const rpcWith503Retry = async (
    endpoint: string,
    rpcArgs: Record<string, unknown>,
    hooks?: {
      onBeforeAttempt?: () => void
      onAfterAttempt?: (elapsedMs: number) => void
      onRetry?: () => void
      shouldAbort?: () => boolean
    },
  ): Promise<Awaited<ReturnType<typeof callDshRpc>>> => {
    let res: Awaited<ReturnType<typeof callDshRpc>> = {
      status: 0,
      workerNode: null,
      ok: false,
      error: { code: 'ABORTED', message: 'Turn settled before RPC attempt' },
      ms: 0,
    }
    for (let attempt = 0; attempt <= opts.max503Retries; attempt++) {
      if (hooks?.shouldAbort?.()) return res
      const tAttempt = performance.now()
      hooks?.onBeforeAttempt?.()
      res = await callDshRpc(opts.gatewayUrl, opts.token, endpoint, rpcArgs)
      hooks?.onAfterAttempt?.(performance.now() - tAttempt)
      if (hooks?.shouldAbort?.()) return res
      if (res.status !== 503 || attempt >= opts.max503Retries) break
      gateway503Retries++
      opts.onGateway503?.()
      hooks?.onRetry?.()
      await sleepBackoff503(res.retryAfterSec)
      if (hooks?.shouldAbort?.()) return res
    }
    return res
  }

  opts.onSessionActiveDelta(1)
  let ws: WebSocket | null = null
  let connectTimer: NodeJS.Timeout | undefined
  let turnTimer: NodeJS.Timeout | undefined
  let stallTimer: NodeJS.Timeout | undefined
  let graceTimer: NodeJS.Timeout | undefined

  const clearAllTimers = () => {
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = undefined
    }
    if (turnTimer) {
      clearTimeout(turnTimer)
      turnTimer = undefined
    }
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
    if (graceTimer) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
  }

  try {
    // 1. Create ONE persistent session for all turns in this realistic workflow
    const createRes = await rpcWith503Retry(
      'session/create',
      {
        request: { workspaceId: opts.workspaceId, agentPreset: 'standard' },
      },
      {
        onAfterAttempt: (ms) => {
          sessionCreateMs = ms
        },
      },
    )
    if (!createRes.ok) throw new Error(`session/create failed: ${JSON.stringify(createRes.error)}`)
    const sessionId =
      (createRes.value as { sessionId?: string; session?: { id?: string } })?.sessionId ??
      (createRes.value as { session?: { id?: string } })?.session?.id
    if (!sessionId) throw new Error('Missing sessionId from session/create')
    workerNode = createRes.workerNode ?? workerNode

    // 2. Bind standalone `@dinkerlay/mock-llm` (`openai-compatible` / `mock-llm-v1`)
    const selRes = await rpcWith503Retry('session/selectModel', {
      request: { sessionId, provider: 'openai-compatible', model: opts.mockModel },
    })
    if (!selRes.ok) throw new Error(`session/selectModel failed: ${JSON.stringify(selRes.error)}`)

    // 3. Open persistent WebSocket `/api/remote.mux` (supports optional periodic reconnect checks)
    const wsBase = opts.gatewayUrl.replace(/^http/i, 'ws')
    const wsUrl = `${wsBase}/api/remote.mux?dsh_session=${encodeURIComponent(opts.token)}`

    let wsFatalError: string | null = null
    let resolveReady: ((err?: string) => void) | null = null

    const TOOL_INFRA_FAILURE_MARKER = '[MOCK_LLM_TOOL_INFRA_FAILURE]'

    interface ActiveTurnState {
      turnIdx: number
      turnNumber: number
      expectedMarker: string
      promptSentAt: number
      turnTtftMs: number | null
      lastFrameAt: number
      maxInterFrameGapMs: number
      turnStreamFrames: number
      turnToolCalls: number
      turnToolErrors: number
      sawRunning: boolean
      assistantFrames: number
      turnEndKind?: string
      turnEndError?: string
      observedTail: TailWindowBuffer
      currentStepStreamText: string
      lastAssistantMessageText: string
      sandboxInfraError?: string
      streamTail: string
      settled: boolean
      resolve: (outcome: { passed: boolean; error?: string; integrityOk: boolean }) => void
      touchActivity: () => void
    }
    let activeTurn: ActiveTurnState | null = null
    const stateGuard = createStateStreamGuard()

    const inspectTextForInfraFailure = (t: ActiveTurnState, snippet: string) => {
      if (!snippet) return
      const idx = snippet.indexOf(TOOL_INFRA_FAILURE_MARKER)
      if (idx === -1) return
      const rawLine = snippet
        .slice(idx, idx + 240)
        .replace(/\\n/g, ' ')
        .replace(/[\r\n]+/g, ' ')
        .trim()
      const candidate = `sandbox_infra_error: ${rawLine}`
      // Allow upgrading an early truncated streaming chunk with the full diagnostic from `assistant/message` (P1-6)
      if (!t.sandboxInfraError || candidate.length > t.sandboxInfraError.length) {
        t.sandboxInfraError = candidate
      }
    }

    const evaluateTurnState = (
      t: ActiveTurnState,
    ): { ready: boolean; passed: boolean; integrityOk: boolean; error?: string } => {
      if (t.turnEndError) {
        return { ready: true, passed: false, integrityOk: false, error: t.turnEndError }
      }
      if (t.sandboxInfraError) {
        return { ready: true, passed: false, integrityOk: false, error: t.sandboxInfraError }
      }
      if (t.turnEndKind && t.turnEndKind !== 'completed' && t.turnEndKind !== 'max-tokens') {
        return { ready: true, passed: false, integrityOk: false, error: `turn/end:${t.turnEndKind}` }
      }
      if (t.expectedMarker) {
        const tailText = t.observedTail.tail()
        const ok = tailText.includes(t.expectedMarker) && tailText.includes('VERIFIED_PASS')
        return { ready: ok, passed: ok, integrityOk: ok, error: ok ? undefined : `Missing golden marker ${t.expectedMarker}` }
      }
      // Authoritative Native DSH v2 completion: `turn/end` with `completed` / `max-tokens` + real assistant output
      if ((t.turnEndKind === 'completed' || t.turnEndKind === 'max-tokens') && t.assistantFrames > 0) {
        if (opts.verifySseIntegrity) {
          const check = verifyTurnSseIntegrity(t.lastAssistantMessageText, t.currentStepStreamText, t.turnNumber)
          if (!check.valid) {
            // Defer settlement to `state-1` + `graceTimer` so trailing `assistant/message` or stream frames can arrive
            return { ready: false, passed: false, integrityOk: false, error: check.error }
          }
          return { ready: true, passed: true, integrityOk: true }
        }
        return { ready: true, passed: true, integrityOk: true }
      }
      return { ready: false, passed: false, integrityOk: false }
    }

    let graceArmedByStateIdle = false

    const settleActiveTurn = (
      outcome: { passed: boolean; error?: string; integrityOk: boolean },
      settledBeforeStateIdle = false,
    ) => {
      if (!activeTurn || activeTurn.settled) return
      activeTurn.settled = true
      graceArmedByStateIdle = false
      stateGuard.onTurnSettled(settledBeforeStateIdle)
      if (turnTimer) {
        clearTimeout(turnTimer)
        turnTimer = undefined
      }
      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
      if (graceTimer) {
        clearTimeout(graceTimer)
        graceTimer = undefined
      }
      const fn = activeTurn.resolve
      activeTurn = null
      fn(outcome)
    }

    const armGraceTimer = (turnRef: ActiveTurnState, fromStateIdle: boolean) => {
      if (fromStateIdle) graceArmedByStateIdle = true
      if (graceTimer) return
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        const settledBeforeStateIdle = !graceArmedByStateIdle
        graceArmedByStateIdle = false
        if (!activeTurn || activeTurn !== turnRef || turnRef.settled) return
        const finalEv = evaluateTurnState(turnRef)
        if (finalEv.ready) {
          settleActiveTurn(
            {
              passed: finalEv.passed,
              integrityOk: finalEv.integrityOk,
              error: finalEv.error,
            },
            settledBeforeStateIdle,
          )
          return
        }
        // Fallback: if turn cleanly completed with real assistant output and no error
        if (
          !turnRef.expectedMarker &&
          !turnRef.turnEndError &&
          !turnRef.sandboxInfraError &&
          turnRef.assistantFrames > 0
        ) {
          if (opts.verifySseIntegrity) {
            const check = verifyTurnSseIntegrity(
              turnRef.lastAssistantMessageText,
              turnRef.currentStepStreamText,
              turnRef.turnNumber,
            )
            settleActiveTurn(
              {
                passed: check.valid,
                integrityOk: check.valid,
                error: check.valid ? undefined : check.error,
              },
              settledBeforeStateIdle,
            )
            return
          }
          settleActiveTurn({ passed: true, integrityOk: true }, settledBeforeStateIdle)
          return
        }
        settleActiveTurn(
          {
            passed: false,
            integrityOk: false,
            error:
              turnRef.turnEndError ??
              turnRef.sandboxInfraError ??
              finalEv.error ??
              `Turn finished without assistant output (turnEnd=${turnRef.turnEndKind ?? 'none'}, frames=${turnRef.assistantFrames})`,
          },
          settledBeforeStateIdle,
        )
      }, 2_000)
      graceTimer.unref()
    }

    const failConnection = (reason: string) => {
      wsFatalError = wsFatalError ?? reason
      if (resolveReady) {
        const fn = resolveReady
        resolveReady = null
        fn(reason)
      }
      settleActiveTurn({ passed: false, integrityOk: false, error: reason })
    }

    const connectSessionWebSocket = async (): Promise<number> => {
      stateGuard.resetOnReconnect()
      if (ws) {
        const prevWs = ws
        ws = null
        try {
          prevWs.close()
        } catch {
          // ignore
        }
      }
      const tWs = performance.now()
      const myWs = new WebSocket(wsUrl)
      ws = myWs
      let localSnapshotSeen = false
      let localSnapshotMs = 0

      myWs.addEventListener('open', () => {
        if (ws !== myWs) return
        myWs.send(
          JSON.stringify({
            type: 'open',
            streamId: 'follow-1',
            endpoint: 'session/follow',
            payload: {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  activate: true,
                  assistantStream: true,
                },
              },
            },
          }),
        )
        myWs.send(
          JSON.stringify({
            type: 'open',
            streamId: 'state-1',
            endpoint: 'session/observeState',
            payload: { args: { request: { sessionId } } },
          }),
        )
      })

      myWs.addEventListener('error', (ev) => {
        if (ws !== myWs) return
        const detail =
          (ev as { message?: string; error?: { message?: string } })?.message ??
          (ev as { error?: { message?: string } })?.error?.message ??
          ''
        failConnection(`WebSocket error${detail ? `: ${detail}` : ''}`)
      })

      myWs.addEventListener('close', (ev) => {
        if (ws !== myWs) return
        failConnection(
          `WebSocket closed early (code=${ev.code}, snapshot=${localSnapshotSeen}, turns=${turnsCompleted}/${turnsTotal}, frames=${streamFramesObserved})`,
        )
      })

      myWs.addEventListener('message', (ev) => {
        if (ws !== myWs) return
        let msg: { type?: string; streamId?: string; value?: unknown; error?: { code?: string; message?: string } }
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg
        } catch {
          return
        }
        if (msg.type === 'error') {
          failConnection(`WS stream error (${msg.streamId}): ${msg.error?.code ?? ''} ${msg.error?.message ?? ''}`)
          return
        }
        if (msg.type !== 'item') return
        streamFramesObserved++

        if (msg.streamId === 'state-1') {
          const st = msg.value as { running?: boolean; cursor?: number } | undefined
          if (!activeTurn || activeTurn.settled) {
            stateGuard.onIdleStateBetweenTurns(st ?? {})
            return
          }
          const transition = stateGuard.onStateUpdate(st ?? {})
          if (transition === 'ignore') return
          activeTurn.touchActivity()
          if (transition === 'running') {
            activeTurn.sawRunning = true
            return
          }
          if (transition === 'idle') {
            const turnRef = activeTurn
            const evRes = evaluateTurnState(turnRef)
            if (evRes.ready) {
              settleActiveTurn({ passed: evRes.passed, integrityOk: evRes.integrityOk, error: evRes.error }, false)
            } else {
              // Allow final follow-1 `turn/end` or assistant frame up to 2s if state-1 arrived slightly first
              armGraceTimer(turnRef, true)
            }
          }
          return
        }

        const val = msg.value as Record<string, unknown> | undefined
        if (!val) return

        if (val.type === 'snapshot') {
          if (typeof val.cursor === 'number') stateGuard.onFollowSeq(val.cursor)
          if (!localSnapshotSeen) {
            localSnapshotSeen = true
            localSnapshotMs = performance.now() - tWs
            if (resolveReady) {
              const fn = resolveReady
              resolveReady = null
              fn(undefined)
            }
          }
          return
        }

        // Advance durable log sequence cursor even for inter-turn events (e.g. `permission/preset`,
        // `session/title`, late `turn/end`, or background job notices) so next turnMinCursor stays exact (R5-P2-1)
        if (val.type !== 'assistant-stream') {
          const preEvObj = (val.event ?? val) as Record<string, unknown>
          if (typeof preEvObj.seq === 'number') {
            stateGuard.onFollowSeq(preEvObj.seq)
          }
        }

        if (!activeTurn || activeTurn.settled) return
        const now = performance.now()
        if (activeTurn.lastFrameAt > 0) {
          const gap = now - activeTurn.lastFrameAt
          if (gap > activeTurn.maxInterFrameGapMs) activeTurn.maxInterFrameGapMs = gap
        }
        activeTurn.lastFrameAt = now
        activeTurn.turnStreamFrames++
        activeTurn.touchActivity()

        if (val.type === 'assistant-stream') {
          stateGuard.onFollowTurnActivity()
          const frameObj = val.frame && typeof val.frame === 'object' ? (val.frame as Record<string, unknown>) : undefined
          if (frameObj && String(frameObj.type ?? '').toLowerCase() === 'start') {
            // Reset partial streamed text on retry attempts so Attempt 1 cannot contaminate Attempt 2 integrity (R4-P2-1)
            activeTurn.currentStepStreamText = ''
            activeTurn.streamTail = ''
          }
          const isContentFrame = isAssistantStreamContentFrame(val.frame)
          if (isContentFrame) {
            if (activeTurn.promptSentAt > 0) {
              const deltaMs = now - activeTurn.promptSentAt
              if (ttftMs === null) ttftMs = deltaMs
              if (activeTurn.turnTtftMs === null) activeTurn.turnTtftMs = deltaMs
            }
            activeTurn.assistantFrames++
            const deltaText = extractAssistantStreamTextDelta(val.frame)
            if (deltaText) {
              activeTurn.currentStepStreamText += deltaText
              activeTurn.streamTail = (activeTurn.streamTail + deltaText).slice(-1024)
              inspectTextForInfraFailure(activeTurn, activeTurn.streamTail)
            }
          }
          if (activeTurn.expectedMarker && val.frame) {
            activeTurn.observedTail.append('\n' + JSON.stringify(val.frame))
          }
          if (graceTimer) {
            const evRes = evaluateTurnState(activeTurn)
            if (evRes.ready) {
              settleActiveTurn(
                { passed: evRes.passed, integrityOk: evRes.integrityOk, error: evRes.error },
                !graceArmedByStateIdle,
              )
            }
          }
          return
        }

        const evObj = (val.event ?? val) as Record<string, unknown>
        const evSeq = typeof evObj.seq === 'number' ? evObj.seq : undefined
        stateGuard.onFollowTurnActivity(evSeq)
        const evType = String(evObj.type ?? '')
        if (evType === 'assistant/message') {
          activeTurn.assistantFrames++
          if (activeTurn.promptSentAt > 0) {
            const deltaMs = now - activeTurn.promptSentAt
            if (ttftMs === null) ttftMs = deltaMs
            if (activeTurn.turnTtftMs === null) activeTurn.turnTtftMs = deltaMs
          }
          const msgText = extractAssistantMessageText(evObj)
          if (msgText) {
            activeTurn.lastAssistantMessageText = msgText
            inspectTextForInfraFailure(activeTurn, msgText)
          } else {
            inspectTextForInfraFailure(activeTurn, JSON.stringify(evObj))
          }
          if (graceTimer) {
            const evRes = evaluateTurnState(activeTurn)
            if (evRes.ready) {
              settleActiveTurn(
                { passed: evRes.passed, integrityOk: evRes.integrityOk, error: evRes.error },
                !graceArmedByStateIdle,
              )
            }
          }
        } else if (evType === 'tool/call' || (evType.includes('tool') && evType.includes('start'))) {
          toolCallsObserved++
          activeTurn.turnToolCalls++
          // Reset per-step text accumulators so intermediate tool-step prose cannot contaminate final stop integrity
          activeTurn.currentStepStreamText = ''
          activeTurn.lastAssistantMessageText = ''
          activeTurn.streamTail = ''
        } else if (evType === 'tool/result' || (evType.includes('tool') && evType.includes('result'))) {
          const surfaceOp = evObj.surfaceOp as { op?: string } | undefined
          if (surfaceOp?.op !== 'replace') {
            activeTurn.currentStepStreamText = ''
            activeTurn.lastAssistantMessageText = ''
            activeTurn.streamTail = ''
            if (isToolResultError(evObj)) {
              toolErrorsObserved++
              activeTurn.turnToolErrors++
            }
          }
        } else if (evType === 'turn/end') {
          const data = evObj.data as { reason?: { kind?: string; error?: { code?: string; message?: string } } } | undefined
          const kind = data?.reason?.kind
          if (kind) activeTurn.turnEndKind = kind
          if (kind === 'error') {
            const errObj = data?.reason?.error
            activeTurn.turnEndError = `turn/end:error (${errObj?.code ?? 'UNKNOWN'}: ${errObj?.message ?? 'unknown'})`
          } else if (kind && kind !== 'completed' && kind !== 'max-tokens') {
            activeTurn.turnEndError = `turn/end:${kind}`
          }
          const evRes = evaluateTurnState(activeTurn)
          if (evRes.ready && (!evRes.passed || graceArmedByStateIdle || !activeTurn.sawRunning)) {
            const settledBeforeStateIdle = !graceArmedByStateIdle
            settleActiveTurn(
              { passed: evRes.passed, integrityOk: evRes.integrityOk, error: evRes.error },
              settledBeforeStateIdle,
            )
          } else {
            // Even when state-1 coalesced `running: true -> false`, arm 2s grace timer on turn/end so
            // integrity mismatches or missing output settle promptly with the real diagnostic (R4-P1-3)
            armGraceTimer(activeTurn, false)
          }
        }

        if (activeTurn && activeTurn.expectedMarker) {
          activeTurn.observedTail.append('\n' + JSON.stringify(evObj))
          if (graceTimer) {
            const evRes = evaluateTurnState(activeTurn)
            if (evRes.ready) {
              settleActiveTurn(
                { passed: evRes.passed, integrityOk: evRes.integrityOk, error: evRes.error },
                !graceArmedByStateIdle,
              )
            }
          }
        }
      })

      const readyErr = await new Promise<string | undefined>((resolve) => {
        if (localSnapshotSeen) {
          resolve(undefined)
          return
        }
        if (wsFatalError) {
          resolve(wsFatalError)
          return
        }
        resolveReady = resolve
        const connectTimeoutMs = Math.max(
          30_000,
          Math.min(opts.timeoutPolicy.minTimeoutMs, opts.timeoutPolicy.fixedTimeoutMs),
        )
        connectTimer = setTimeout(() => {
          connectTimer = undefined
          if (resolveReady) {
            const fn = resolveReady
            resolveReady = null
            fn(`WebSocket snapshot timeout after ${connectTimeoutMs}ms`)
          }
        }, connectTimeoutMs)
        connectTimer.unref()
      })
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = undefined
      }
      if (readyErr) throw new Error(readyErr)
      return localSnapshotMs
    }

    wsReadyMs = await connectSessionWebSocket()

    // 4. Enable `workspace-auto` once for this persistent session
    const permRes = await rpcWith503Retry('permissionPresets/set', {
      request: { sessionId, preset: 'workspace-auto' },
    })
    if (!permRes.ok) throw new Error(`permissionPresets/set failed: ${JSON.stringify(permRes.error)}`)

    // 5. Run all user turns sequentially inside the SAME session, separated by optional Think Time
    let lastError: string | undefined
    for (let turnIdx = 0; turnIdx < turnsTotal; turnIdx++) {
      if (wsFatalError) {
        lastError = `Turn ${turnIdx + 1}/${turnsTotal}: ${wsFatalError}`
        break
      }
      if (opts.wsReconnectEvery && opts.wsReconnectEvery > 0 && turnIdx > 0 && turnIdx % opts.wsReconnectEvery === 0) {
        const snapMs = await connectSessionWebSocket()
        wsReconnectsCompleted++
        if (snapMs > wsReconnectMaxSnapshotMs) wsReconnectMaxSnapshotMs = snapMs
      }
      if (turnIdx > 0 && opts.turnThinkMs > 0) {
        await sleep(Math.round(opts.turnThinkMs * (0.5 + opts.rng())))
        if (wsFatalError) {
          lastError = `Turn ${turnIdx + 1}/${turnsTotal} (during think time): ${wsFatalError}`
          break
        }
      }

      const turn = opts.workload.turns[turnIdx]!
      const turnNumber = turnIdx + 1
      const expectedMarker = turn.expectedMarker(runId)
      const turnTimeoutMs = resolveTurnTimeoutMs(turn.estimatedIdleSec, opts.timeoutPolicy)
      const turnStartedAt = performance.now()

      let capturedTurnState!: ActiveTurnState
      const turnOutcome = await new Promise<{ passed: boolean; error?: string; integrityOk: boolean }>((resolve) => {
        const armStallTimer = () => {
          if (turnState.settled) return
          if (stallTimer) clearTimeout(stallTimer)
          stallTimer = setTimeout(() => {
            stallTimer = undefined
            settleActiveTurn({
              passed: false,
              integrityOk: false,
              error: `Turn ${turnNumber}/${turnsTotal} stalled (no frames for ${opts.stallTimeoutMs}ms, frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
            })
          }, opts.stallTimeoutMs)
          stallTimer.unref()
        }

        const turnState: ActiveTurnState = {
          turnIdx,
          turnNumber,
          expectedMarker,
          promptSentAt: 0,
          turnTtftMs: null,
          lastFrameAt: 0,
          maxInterFrameGapMs: 0,
          turnStreamFrames: 0,
          turnToolCalls: 0,
          turnToolErrors: 0,
          sawRunning: false,
          assistantFrames: 0,
          observedTail: createTailWindowBuffer(32_768),
          currentStepStreamText: '',
          lastAssistantMessageText: '',
          streamTail: '',
          settled: false,
          resolve,
          touchActivity: armStallTimer,
        }
        capturedTurnState = turnState
        activeTurn = turnState
        stateGuard.onTurnStart()

        const armTurnTimer = () => {
          if (turnState.settled) return
          if (turnTimer) clearTimeout(turnTimer)
          turnTimer = setTimeout(() => {
            turnTimer = undefined
            const evRes = evaluateTurnState(turnState)
            const idleHint = turn.estimatedIdleSec !== undefined ? `, estIdle=${turn.estimatedIdleSec}s` : ''
            settleActiveTurn({
              passed: evRes.ready && evRes.passed,
              integrityOk: evRes.integrityOk,
              error:
                evRes.ready && evRes.passed
                  ? undefined
                  : `Turn ${turnNumber}/${turnsTotal} timeout after ${turnTimeoutMs}ms (frames=${streamFramesObserved}, tools=${toolCallsObserved}, turnEnd=${turnState.turnEndKind ?? 'none'}${idleHint})`,
            })
          }, turnTimeoutMs)
          turnTimer.unref()
        }
        armTurnTimer()
        armStallTimer()

        void (async () => {
          try {
            const promptText =
              opts.stressMode === 'stateful-project'
                ? turnIdx === 0
                  ? `[STRESS|stateful-project|${runId}]\nBootstrap stateful project turn 1/${turnsTotal}.`
                  : `[STRESS|stateful-project|${runId}]\nContinue stateful project evolution turn ${turnNumber}/${turnsTotal}.`
                : turn.buildPrompt(runId, opts.username)
            const pRes = await rpcWith503Retry(
              'session/prompt',
              {
                request: {
                  requestId: crypto.randomUUID(),
                  sessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: promptText }],
                },
              },
              {
                onBeforeAttempt: () => {
                  turnState.promptSentAt = performance.now()
                },
                onRetry: () => {
                  armTurnTimer()
                  armStallTimer()
                },
                shouldAbort: () => turnState.settled || Boolean(wsFatalError),
              },
            )
            if (turnState.settled) return
            if (pRes.ok) {
              armTurnTimer()
              armStallTimer()
            } else {
              settleActiveTurn({
                passed: false,
                integrityOk: false,
                error: `session/prompt rejected: ${pRes.error?.code ?? ''} ${pRes.error?.message ?? ''}`,
              })
            }
          } catch (err) {
            settleActiveTurn({
              passed: false,
              integrityOk: false,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        })()
      })

      const turnElapsedMs = performance.now() - turnStartedAt
      if (capturedTurnState.maxInterFrameGapMs > sessionMaxInterFrameGapMs) {
        sessionMaxInterFrameGapMs = capturedTurnState.maxInterFrameGapMs
      }
      if (opts.verifySseIntegrity) {
        sseIntegrityChecked++
        if (turnOutcome.integrityOk) sseIntegrityPassed++
      }
      turnSamples.push({
        turnNumber,
        ttftMs: capturedTurnState.turnTtftMs,
        turnMs: turnElapsedMs,
        maxInterFrameGapMs: capturedTurnState.maxInterFrameGapMs,
        streamFrames: capturedTurnState.turnStreamFrames,
        toolCalls: capturedTurnState.turnToolCalls,
        toolErrors: capturedTurnState.turnToolErrors,
        ...(opts.verifySseIntegrity ? { sseIntegrityOk: turnOutcome.integrityOk } : {}),
        workerRssMb: opts.getCurrentWorkerRssMb?.(),
      })

      if (!turnOutcome.passed) {
        const errLower = (turnOutcome.error ?? '').toLowerCase()
        if (errLower.includes('timeout') || errLower.includes('stalled')) {
          // INV-H5: Explicitly cancel abandoned server-side turn before tearing down WS so Worker
          // releases `activeTurns` and stops wasted LLM/sandbox loops instead of creating orphan turns.
          await Promise.race([
            callDshRpc(opts.gatewayUrl, opts.token, 'session/cancel', {
              request: { sessionId },
            }).catch(() => undefined),
            sleep(2_000),
          ])
        }
        lastError = `Turn ${turnNumber}/${turnsTotal} (${turn.title}): ${turnOutcome.error ?? 'failed'}`
        break
      }
      turnsCompleted++
    }

    const allPassed = turnsCompleted === turnsTotal && !lastError
    const diffLabel = opts.workload.depthTier ? `${opts.workload.depthTier}/${turnsTotal}T` : `${turnsTotal}-turn`
    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.workload.id,
      officialId: opts.workload.officialId ?? opts.workload.id,
      suite: opts.workload.category,
      language: opts.workload.language,
      verifierType: opts.workload.datasetId ? `mock-llm:${opts.workload.datasetId}` : 'native-dsh-v2',
      sourceUrl: opts.workload.sourceUrl ?? 'https://github.com/DinkerLay/mock-llm',
      category: opts.workload.category,
      difficulty: diffLabel,
      execMode: 'live-exec',
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      estimatedPureLlmSec: opts.workload.estimatedPureLlmSec,
      estimatedIdleSec: opts.workload.estimatedIdleSec,
      turnEstimatedIdleSecs: opts.workload.turns.map((tn) => tn.estimatedIdleSec),
      toolCallsObserved,
      toolErrorsObserved,
      streamFramesObserved,
      maxInterFrameGapMs: Math.round(sessionMaxInterFrameGapMs * 10) / 10,
      sseIntegrityChecked,
      sseIntegrityPassed,
      wsReconnectsCompleted,
      wsReconnectMaxSnapshotMs: Math.round(wsReconnectMaxSnapshotMs * 10) / 10,
      turnSamples,
      gateway503Retries,
      turnsCompleted,
      turnsTotal,
      passed: allPassed,
      failureKind: classifyFailureKind(allPassed, lastError),
      verifiedMarker: allPassed,
      error: lastError,
    }
  } catch (err) {
    const diffLabel = opts.workload.depthTier ? `${opts.workload.depthTier}/${turnsTotal}T` : `${turnsTotal}-turn`
    const errMsg = err instanceof Error ? err.message : String(err)
    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.workload.id,
      officialId: opts.workload.officialId ?? opts.workload.id,
      suite: opts.workload.category,
      language: opts.workload.language,
      verifierType: opts.workload.datasetId ? `mock-llm:${opts.workload.datasetId}` : 'native-dsh-v2',
      sourceUrl: opts.workload.sourceUrl ?? 'https://github.com/DinkerLay/mock-llm',
      category: opts.workload.category,
      difficulty: diffLabel,
      execMode: 'live-exec',
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      estimatedPureLlmSec: opts.workload.estimatedPureLlmSec,
      estimatedIdleSec: opts.workload.estimatedIdleSec,
      turnEstimatedIdleSecs: opts.workload.turns.map((tn) => tn.estimatedIdleSec),
      toolCallsObserved,
      toolErrorsObserved,
      streamFramesObserved,
      maxInterFrameGapMs: Math.round(sessionMaxInterFrameGapMs * 10) / 10,
      sseIntegrityChecked,
      sseIntegrityPassed,
      wsReconnectsCompleted,
      wsReconnectMaxSnapshotMs: Math.round(wsReconnectMaxSnapshotMs * 10) / 10,
      turnSamples,
      gateway503Retries,
      turnsCompleted,
      turnsTotal,
      passed: false,
      failureKind: classifyFailureKind(false, errMsg),
      verifiedMarker: false,
      error: errMsg,
    }
  } finally {
    clearAllTimers()
    const closingWs = ws as WebSocket | null
    if (closingWs) {
      ws = null
      try {
        closingWs.close()
      } catch {
        // ignore
      }
    }
    opts.onSessionActiveDelta(-1)
  }
}

interface MockHealth {
  ok?: boolean
  service?: string
  version?: string
  architecture?: string
  model?: string
  profile?: string
  sseIntegrityMarker?: boolean
  loadedTracesTotal?: number
  tracesByCategory?: Record<string, number>
  tracesByDataset?: Record<string, number>
  loadedScenariosTotal?: number
  scenariosByCategory?: Record<string, number>
  scenariosByDataset?: Record<string, number>
  configuredTtftMs?: number
  configuredTokPerSec?: number
  actualAvgTokPerSec?: number
  pacedStreamsCompleted?: number
  requestsTotal?: number
  auxiliaryRequestsBypassed?: number
  compactionBypassedTotal?: number
  activeStreams?: number
  peakActiveStreams?: number
  totalPromptTokens?: number
  totalCompletionTokens?: number
  totalPacedTokens?: number
  toolCallsEmitted?: number
  activeSessions?: number
  maxSessions?: number
  sessionsCreated?: number
  sessionsEvicted?: number
  sessionChainsTotal?: number
  jobWaitPollsEmitted?: number
  undeclaredToolsFiltered?: number
  stepRollbacksTotal?: number
  maxTurnDepthObserved?: number
  rollingGcStepsEmitted?: number
  sseBackpressureEvents?: number
  sseBackpressureWaitMs?: number
  sessions?: {
    activeSessions?: number
    maxSessions?: number
    sessionsCreated?: number
    sessionsEvicted?: number
    sessionChainsTotal?: number
    jobWaitPollsEmitted?: number
    undeclaredToolsFiltered?: number
  } | null
}

interface RemoteSampledPlan {
  // v2 Native DSH fields
  primaryTraceId?: string
  depthTier?: string
  turnCount?: number
  estimatedPureLlmSec?: number
  estimatedIdleSec?: number
  maxTurnEstimatedIdleSec?: number
  // v1 fallback fields
  id?: string
  officialId?: string
  domain?: string
  language?: string
  difficulty?: string
  sourceUrl?: string
  // shared fields
  datasetId: string
  category: string
  title: string
  runId: string
  turns: Array<{
    turnIndex: number
    traceId?: string
    category?: string
    depthTier?: string
    title: string
    stepCount?: number
    toolCallCount?: number
    estimatedOutputTokens?: number
    estimatedPureLlmSec?: number
    estimatedIdleSec?: number
    prompt: string
    expectedMarker?: string
  }>
}

async function fetchMockHealth(mockUrl: string): Promise<MockHealth | null> {
  const healthUrl = mockUrl.replace(/\/v1\/?$/, '') + '/health'
  const res = await fetch(healthUrl).catch(() => null)
  if (!res || !res.ok) return null
  return (await res.json().catch(() => null)) as MockHealth | null
}

async function fetchRemoteMockScenarios(params: {
  mockUrl: string
  count: number
  seed: number
  mode: 'weighted' | 'drain-all'
  categories?: string
  datasets?: string
  depthTier?: '' | 'short' | 'medium' | 'long'
  minEstimatedIdleSec?: number
  maxEstimatedIdleSec?: number
  chainTurns?: number
  multiTurnRatio?: number
}): Promise<MultiTurnWorkloadAdapter[]> {
  const base = params.mockUrl.replace(/\/v1\/?$/, '')
  const res = await fetch(`${base}/v1/traces/sample`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      count: params.count,
      seed: params.seed,
      mode: params.mode,
      ...(params.categories ? { categories: params.categories } : {}),
      ...(params.datasets ? { datasets: params.datasets } : {}),
      ...(params.depthTier ? { depthTier: params.depthTier } : {}),
      ...(params.minEstimatedIdleSec !== undefined ? { minEstimatedIdleSec: params.minEstimatedIdleSec } : {}),
      ...(params.maxEstimatedIdleSec !== undefined ? { maxEstimatedIdleSec: params.maxEstimatedIdleSec } : {}),
      ...(params.chainTurns && params.chainTurns > 1 ? { chainTurns: params.chainTurns } : {}),
      ...(params.multiTurnRatio !== undefined ? { multiTurnRatio: params.multiTurnRatio } : {}),
      userTag: '__USER_TAG__',
    }),
  })
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '')
    throw new Error(`POST ${base}/v1/traces/sample failed (${res.status}): ${errTxt.slice(0, 240)}`)
  }
  const json = (await res.json()) as { items?: RemoteSampledPlan[] }
  const items = json.items ?? []
  if (items.length === 0) {
    throw new Error(`Remote mock-llm returned 0 traces from ${base}/v1/traces/sample`)
  }
  return items.map((plan) => {
    const traceId = plan.primaryTraceId ?? plan.id ?? `${plan.datasetId}:${plan.runId}`
    return {
      id: traceId,
      officialId: plan.officialId ?? traceId,
      datasetId: plan.datasetId,
      category: plan.category,
      depthTier: plan.depthTier ?? plan.turns[0]?.depthTier,
      title: plan.title,
      language: plan.language ?? 'dsh-native',
      sourceUrl: plan.sourceUrl ?? 'https://github.com/DinkerLay/mock-llm',
      estimatedPureLlmSec: plan.estimatedPureLlmSec,
      estimatedIdleSec: plan.estimatedIdleSec,
      turns: plan.turns.map((t) => ({
        turnIndex: t.turnIndex,
        title: t.title,
        stepCount: t.stepCount,
        estimatedPureLlmSec: t.estimatedPureLlmSec,
        estimatedIdleSec: t.estimatedIdleSec,
        buildPrompt: (sessionRunId: string, userTag: string) =>
          t.prompt
            .replaceAll(plan.runId, sessionRunId)
            .replaceAll('__USER_TAG__', userTag),
        expectedMarker: (sessionRunId: string) =>
          t.expectedMarker ? t.expectedMarker.replaceAll(plan.runId, sessionRunId) : '',
      })),
    }
  })
}

function buildSyntheticStatefulProjectPlans(count: number, chainTurns: number): MultiTurnWorkloadAdapter[] {
  const safeCount = Math.max(1, Math.floor(count))
  const safeTurns = Math.max(1, Math.floor(chainTurns))
  const out: MultiTurnWorkloadAdapter[] = []
  for (let i = 0; i < safeCount; i++) {
    const id = `stateful-project:plan-${String(i + 1).padStart(4, '0')}`
    out.push({
      id,
      officialId: id,
      datasetId: 'sandbox-executable',
      category: 'coding-terminal',
      depthTier: safeTurns >= 20 ? 'long' : 'medium',
      title: `[Stateful Project] ${safeTurns}-Turn Evolution #${i + 1}`,
      language: 'python',
      sourceUrl: 'https://github.com/DinkerLay/mock-llm',
      turns: Array.from({ length: safeTurns }, (_, idx) => ({
        turnIndex: idx + 1,
        title: `[Stateful Project] Turn ${idx + 1}/${safeTurns}`,
        stepCount: 5,
        buildPrompt: (sessionRunId: string) =>
          idx === 0
            ? `[STRESS|stateful-project|${sessionRunId}]\nBootstrap stateful project turn 1/${safeTurns}.`
            : `[STRESS|stateful-project|${sessionRunId}]\nContinue stateful project evolution turn ${idx + 1}/${safeTurns}.`,
        expectedMarker: () => '',
      })),
    })
  }
  return out
}

async function main() {
  const args = parseArgs()
  const rng = createRng(args.seed)
  const timeoutPolicy: AdaptiveTimeoutPolicy = {
    mode: args.taskTimeoutMode,
    fixedTimeoutMs: args.taskTimeoutMs,
    multiplier: args.timeoutMultiplier,
    minTimeoutMs: args.timeoutMinMs,
    maxTimeoutMs: args.timeoutMaxMs,
  }

  const mockBefore = await fetchMockHealth(args.mockUrl)
  if (!mockBefore?.ok) {
    throw new Error(
      `Standalone @dinkerlay/mock-llm is unreachable at ${args.mockUrl}. Start it via DinkerLay/mock-llm or docker-compose.bench*.yml.`,
    )
  }
  if (!args.explicitMockModel && mockBefore.model) {
    args.mockModel = mockBefore.model
  }
  const integrityPreflight = resolveSseIntegrityPreflight({
    verifySseIntegrity: args.verifySseIntegrity,
    explicitVerifyIntegrity: args.explicitVerifyIntegrity,
    mockSseIntegrityMarker: mockBefore.sseIntegrityMarker,
    mockProfile: mockBefore.profile,
  })
  if (integrityPreflight.warning) {
    console.warn(integrityPreflight.warning)
  }
  args.verifySseIntegrity = integrityPreflight.enabled

  const mockLoadedTotal = mockBefore.loadedTracesTotal ?? mockBefore.loadedScenariosTotal ?? 100
  const mockByCategory = mockBefore.tracesByCategory ?? mockBefore.scenariosByCategory ?? {}
  const mockByDataset = mockBefore.tracesByDataset ?? mockBefore.scenariosByDataset ?? {}

  const isSoak = args.mode === 'soak'
  const soakOnlineUsers = isSoak
    ? Math.min(args.users, Math.max(1, args.onlineUsers ?? Math.ceil(args.users / 2)))
    : args.users
  const soakSessionsMin = isSoak ? Math.max(1, args.sessionsMin ?? 1) : args.sessionsPerUser
  const soakSessionsMax = isSoak
    ? Math.max(soakSessionsMin, args.sessionsMax ?? Math.max(soakSessionsMin, args.sessionsPerUser))
    : args.sessionsPerUser
  const soakDurationSec = isSoak ? Math.max(10, args.durationSec ?? 7_200) : 0
  const soakChurnMin = Math.max(1, args.churnMinTasks)
  const soakChurnMax = Math.max(soakChurnMin, args.churnMaxTasks)
  const effectiveMaxSessionsPerUser = isSoak ? soakSessionsMax : args.sessionsPerUser

  const targetConcurrentSessions = isSoak
    ? Math.round(soakOnlineUsers * ((soakSessionsMin + soakSessionsMax) / 2))
    : args.users * args.sessionsPerUser
  const defaultDrainCount = Math.max(mockLoadedTotal, targetConcurrentSessions) * args.drainRounds
  const totalScheduledTasks = isSoak
    ? Math.min(2_000, Math.max(1_200, targetConcurrentSessions * 4))
    : args.mode === 'drain-pool'
      ? (args.drainTasks ?? defaultDrainCount)
      : targetConcurrentSessions * args.tasksPerSession

  const fetchMockBatch = async (count: number, seedOffset: number): Promise<MultiTurnWorkloadAdapter[]> =>
    args.stressMode === 'stateful-project'
      ? buildSyntheticStatefulProjectPlans(count, args.mockChainTurns)
      : fetchRemoteMockScenarios({
          mockUrl: args.mockUrl,
          count,
          seed: args.seed + seedOffset,
          mode: args.mockSampleMode,
          categories: args.mockCategories || undefined,
          datasets: args.mockDatasets || undefined,
          depthTier: args.mockDepthTier || undefined,
          minEstimatedIdleSec: args.mockMinIdleSec,
          maxEstimatedIdleSec: args.mockMaxIdleSec,
          chainTurns: args.mockChainTurns,
          multiTurnRatio: args.mockMultiTurnRatio,
        })

  const remoteMockPlans = await fetchMockBatch(totalScheduledTasks, 0)

  const idleRangeDesc =
    args.mockMinIdleSec !== undefined || args.mockMaxIdleSec !== undefined
      ? `${args.mockMinIdleSec ?? 0}..${args.mockMaxIdleSec ?? 'inf'}s`
      : 'all'
  const timeoutDesc =
    timeoutPolicy.mode === 'adaptive'
      ? `adaptive(${timeoutPolicy.multiplier}x idle, ${Math.round(timeoutPolicy.minTimeoutMs / 1000)}s..${Math.round(timeoutPolicy.maxTimeoutMs / 1000)}s, fallback=${timeoutPolicy.fixedTimeoutMs}ms)`
      : `fixed(${timeoutPolicy.fixedTimeoutMs}ms)`
  const preSampledIdles = remoteMockPlans
    .map((p) => p.estimatedIdleSec)
    .filter((v): v is number => typeof v === 'number' && v > 0)

  console.log('=== DSH Server v2 Multi-User × Multi-Session Live Cluster Simulator ===')
  console.log(
    `Standalone @dinkerlay/mock-llm Remote Catalog: arch=${mockBefore.architecture ?? 'v1'} | profile=${mockBefore.profile ?? 'unknown'} | sseIntegrity=${mockBefore.sseIntegrityMarker ?? 'unknown'} | loaded=${mockLoadedTotal} | sampled=${remoteMockPlans.length} (mode=${args.mockSampleMode}, stressMode=${args.stressMode}, categories=${args.mockCategories || 'all'}, datasets=${args.mockDatasets || 'all'}, depth=${args.mockDepthTier || 'all'}, idleRange=${idleRangeDesc}, multiTurnRatio=${args.mockMultiTurnRatio ?? 0}) | ByCategory=${JSON.stringify(mockByCategory)}`,
  )
  if (preSampledIdles.length > 0) {
    console.log(
      `Sampled Baseline Duration (idle @ ${mockBefore.configuredTokPerSec ?? 200} tok/s): p50=${percentile(preSampledIdles, 50)}s | p95=${percentile(preSampledIdles, 95)}s | max=${Math.round(Math.max(...preSampledIdles) * 10) / 10}s`,
    )
  }
  if (isSoak) {
    console.log(
      `Workload [mock-llm/soak]: ${args.users} total users (${soakOnlineUsers} randomly online) × ${soakSessionsMin}..${soakSessionsMax} sessions/user (~${targetConcurrentSessions} target parallel slots) | duration=${soakDurationSec}s | churn=${soakChurnMin}..${soakChurnMax} tasks/visit | seed=${args.seed}`,
    )
  } else {
    console.log(
      `Workload [mock-llm/${args.mode}]: ${args.users} users × ${args.sessionsPerUser} concurrent sessions/user = ${targetConcurrentSessions} parallel slots (${totalScheduledTasks} total sessions, seed=${args.seed})`,
    )
  }
  const resolvedMax503 = resolveEffectiveMax503Retries(args.mode, args.max503Retries)
  console.log(
    `Pacing: userStagger=${args.userStaggerMs}ms | sessionStagger=${args.sessionStaggerMs}ms | thinkTime=${args.thinkMs}ms | turnThinkTime=${args.turnThinkMs}ms | refillJitter=${args.refillJitterMs}ms | timeout=${timeoutDesc} | stall=${args.stallTimeoutMs}ms | max503Retries=${resolvedMax503}`,
  )
  console.log(
    `Mock LLM: ${args.mockUrl} (service=${mockBefore.service ?? 'mock-llm'}, ver=${mockBefore.version ?? 'unknown'}, model=${mockBefore.model}, speed=${mockBefore.configuredTokPerSec} tok/s, ttft=${mockBefore.configuredTtftMs}ms, loaded=${mockLoadedTotal})`,
  )

  const runBatched = async <T>(items: readonly T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) => {
    let cursor = 0
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
      while (true) {
        const idx = cursor++
        if (idx >= items.length) return
        await fn(items[idx]!, idx)
      }
    })
    await Promise.all(workers)
  }

  // 1. Admin login on Control Plane
  const adminLogin = await fetch(`${args.opsUrl}/api/ops/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: args.adminUser, password: args.adminPass }),
  })
  if (!adminLogin.ok) throw new Error(`Admin /ops login failed: HTTP ${adminLogin.status}`)
  const adminToken = extractCookieToken(adminLogin.headers.get('set-cookie'))
  if (!adminToken) throw new Error('Missing admin cookie from /api/ops/auth/login')

  // Guard ENTIRE setup + simulation lifecycle in `try / finally` so any setup failure, login failure,
  // or unexpected abort ALWAYS restores lifted user quotas and deletes temp mock key / ephemeral accounts (P0-1)!
  let createdKeyId: string | null = null
  const ephemeralUserIds: string[] = []
  const originalQuotas = new Map<
    string,
    {
      maxActiveSessions: number
      maxTotalActiveAgents: number
      dailyRequestLimit: number
      dailyTokenLimit: number
      workspaceQuotaMb?: number
    }
  >()
  let latestWorkerRssTotalMb = 0
  const loginLatencies: number[] = []
  const allResults: SessionTaskResult[] = []
  const userInitErrors: string[] = []
  const steadyStateConcurrencySamples: number[] = []
  const timeSeries: Array<{
    elapsedSec: number
    done: number
    passed: number
    liveRunning: number
    inBackoff: number
    queued: number
    onlineUsers: number
    rotations: number
    activeTurnsCluster: number
    workerRssTotalMb: number
    gateway503Events: number
    hostCpuPct: number
    hostMemPct: number
    appHostCpuPct: number
    appHostMemPct: number
    sandboxHostCpuPct: number
    sandboxHostMemPct: number
    gwContainerCpuPct: number
    gwElP99Ms: number
    workerElP99Ms: number
    sbxRunning: number
    sbxQueued: number
  }> = []

  const effectiveMax503Retries = resolveEffectiveMax503Retries(args.mode, args.max503Retries)
  let liveConcurrentSessions = 0
  let inBackoffSessions = 0
  let peakConcurrentSessions = 0
  let totalGateway503Events = 0
  let activeOnlineUsersNow = 0
  let totalUserRotations = 0
  let soakStopAt = 0
  let simStart = performance.now()
  let polling = false
  let pollLoop: Promise<void> = Promise.resolve()

  const zeroSbxSnapshot = (): SandboxCounterSnapshot => ({
    admitted: 0,
    completed: 0,
    exitedNonZero: 0,
    execInfraFailed: 0,
    infraFailed: 0,
    timedOut: 0,
    rejectedFull: 0,
    rejectedPressure: 0,
  })
  const readSandboxOutcomeSnapshot = async (): Promise<SandboxCounterSnapshot> => {
    try {
      interface PoolCounterShape {
        totalAdmitted?: number
        totalCompleted?: number
        totalExitedNonZero?: number
        totalExecInfraFailed?: number
        totalInfraFailed?: number
        totalTimedOut?: number
        totalRejectedFull?: number
        totalRejectedPressure?: number
      }
      const sbx = await opsApi<{
        pools?: {
          light?: PoolCounterShape
          heavy?: PoolCounterShape
          unified?: PoolCounterShape
        }
      }>(args.opsUrl, adminToken, 'sandboxes')
      const tiers = [sbx.pools?.light, sbx.pools?.heavy, sbx.pools?.unified].filter(
        (t): t is PoolCounterShape => Boolean(t),
      )
      const sum = (pick: (t: PoolCounterShape) => number | undefined): number =>
        tiers.reduce((acc, t) => acc + (pick(t) ?? 0), 0)
      const timedOut = sum((t) => t.totalTimedOut)
      const infraFailed = sum((t) => t.totalInfraFailed)
      const execInfraFailed = tiers.reduce(
        (acc, t) => acc + (t.totalExecInfraFailed ?? Math.max(0, (t.totalInfraFailed ?? 0) - (t.totalTimedOut ?? 0))),
        0,
      )
      return {
        admitted: sum((t) => t.totalAdmitted),
        completed: sum((t) => t.totalCompleted),
        exitedNonZero: sum((t) => t.totalExitedNonZero),
        execInfraFailed,
        infraFailed,
        timedOut,
        rejectedFull: sum((t) => t.totalRejectedFull),
        rejectedPressure: sum((t) => t.totalRejectedPressure),
      }
    } catch {
      return zeroSbxSnapshot()
    }
  }
  let sbxCountersBefore = zeroSbxSnapshot()
  let sbxCountersAfter = zeroSbxSnapshot()

  const emptyPoolTotal = () => ({
    nodes: 0,
    capacity: 0,
    admitted: 0,
    completed: 0,
    exitedNonZero: 0,
    execInfraFailed: 0,
    infraFailed: 0,
    queuedTotal: 0,
    timedOut: 0,
    rejectedFull: 0,
    rejectedPressure: 0,
  })
  const emptyExecClassTotal = () => ({
    capacity: 0,
    peakRunning: 0,
    peakQueued: 0,
    peakQueueWaitP95Ms: 0,
    admitted: 0,
    timedOut: 0,
    rejectedFull: 0,
  })

  const telemetry = {
    samples: 0,
    peakCpuPct: 0,
    peakMemPct: 0,
    peakAppHostCpuPct: 0,
    peakAppHostMemPct: 0,
    peakSandboxHostCpuPct: 0,
    peakSandboxHostMemPct: 0,
    peakWorkerRssMb: 0,
    peakWorkerRssTotalMb: 0,
    peakActiveTurns: 0,
    peakSandboxRssMb: 0,
    peakEventLoopP99Ms: 0,
    peakGatewayElP99Ms: 0,
    peakGatewayRssMb: 0,
    peakGatewayContainerCpuPct: 0,
    peakGatewayContainerCpuCores: 0,
    peakControlPlaneElP99Ms: 0,
    peakControlPlaneContainerCpuPct: 0,
    peakActiveWs: 0,
    peakRunningSandboxes: 0,
    peakQueuedSandboxes: 0,
    peakLightRunning: 0,
    peakLightQueued: 0,
    peakHeavyRunning: 0,
    peakHeavyQueued: 0,
    seenUnifiedPool: false,
    peakUnifiedRunning: 0,
    peakUnifiedQueued: 0,
    peakLightQueueWaitP95Ms: 0,
    peakHeavyQueueWaitP95Ms: 0,
    peakUnifiedQueueWaitP95Ms: 0,
    sandboxPoolTotals: {
      light: emptyPoolTotal(),
      heavy: emptyPoolTotal(),
      unified: emptyPoolTotal(),
    },
    sandboxExecClassTotals: {
      fast: emptyExecClassTotal(),
      batch: emptyExecClassTotal(),
      background: emptyExecClassTotal(),
    },
    peakMockActiveStreams: 0,
    workerRssByNode: {} as Record<string, number>,
  }

  try {
    // 2. Provision temporary platform key for `openai-compatible` (never alters existing DeepSeek key!)
    const existingKeys = await opsApi<{ keys: Array<{ id: string; provider: string; label: string }> }>(
      args.opsUrl,
      adminToken,
      'platform-keys',
    )
    const existingMockKey = existingKeys.keys.find((k) => k.provider === 'openai-compatible')
    if (!existingMockKey) {
      const created = await opsApi<{ key: { id: string } }>(args.opsUrl, adminToken, 'platform-keys', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'openai-compatible',
          label: `mock-llm-200tps-${Date.now()}`,
          apiKey: 'sk-mock-llm-200tps-key',
          baseUrl: args.mockUrl,
          defaultModel: args.mockModel,
          allowedModels: [args.mockModel],
          isDefault: true,
        }),
      })
      createdKeyId = created.key.id
      console.log(`[setup] Registered temporary platform mock key id=${createdKeyId} (model=${args.mockModel})`)
    } else {
      console.log(`[setup] Reusing existing openai-compatible platform key id=${existingMockKey.id}`)
    }

    // 3. Prepare test user accounts & temporarily ensure per-user quota admits `sessionsPerUser` concurrent sessions
    interface OpsUserEntry {
      id: string
      username: string
      role: string
      quota?: {
        maxActiveSessions?: number
        maxTotalActiveAgents?: number
        maxSubagentsPerTree?: number
        dailyRequestLimit?: number
        dailyTokenLimit?: number
        workspaceQuotaMb?: number
      }
    }
    const allUsersResp = await opsApi<{ users: OpsUserEntry[] }>(args.opsUrl, adminToken, 'users')
    const byName = new Map(allUsersResp.users.map((u) => [u.username, u]))
    const testUsers: Array<{ id: string; username: string; password: string; ephemeral: boolean }> = []

    const isLongHorizonRun = args.mode === 'long-horizon' || args.mockChainTurns >= 20
    const requiredActiveSessions = Math.max(3, effectiveMaxSessionsPerUser + 1)
    const requiredTotalAgents = Math.max(6, effectiveMaxSessionsPerUser * 2 + 2)
    const requiredDailyRequests = 100_000
    const requiredDailyTokens = isLongHorizonRun
      ? Math.max(5_000_000_000, effectiveMaxSessionsPerUser * args.mockChainTurns * 5_000_000)
      : 500_000_000
    const requiredWorkspaceQuotaMb = isLongHorizonRun ? 4_096 : undefined

    const toCreateIndices: number[] = []
    for (let i = 0; i < args.users; i++) {
      const uname = `${args.userPrefix}${i}`
      const found = byName.get(uname)
      if (found) {
        testUsers.push({ id: found.id, username: found.username, password: args.userPass, ephemeral: false })
        const origActive = found.quota?.maxActiveSessions ?? 2
        const origTotal = found.quota?.maxTotalActiveAgents ?? 4
        const origDailyReq = found.quota?.dailyRequestLimit ?? 500
        const origDailyTok = found.quota?.dailyTokenLimit ?? 2_000_000
        const origWsQuotaMb = found.quota?.workspaceQuotaMb ?? 1_024
        if (
          origActive < requiredActiveSessions ||
          origTotal < requiredTotalAgents ||
          origDailyReq < requiredDailyRequests ||
          origDailyTok < requiredDailyTokens ||
          (requiredWorkspaceQuotaMb !== undefined && origWsQuotaMb < requiredWorkspaceQuotaMb)
        ) {
          originalQuotas.set(found.id, {
            maxActiveSessions: origActive,
            maxTotalActiveAgents: origTotal,
            dailyRequestLimit: origDailyReq,
            dailyTokenLimit: origDailyTok,
            ...(requiredWorkspaceQuotaMb !== undefined ? { workspaceQuotaMb: origWsQuotaMb } : {}),
          })
        }
      } else {
        toCreateIndices.push(i)
      }
    }

    if (toCreateIndices.length > 0) {
      const runTag = Date.now().toString(36).slice(-4)
      await runBatched(toCreateIndices, 12, async (i) => {
        const eName = `sim_u_${runTag}_${i}`
        const created = await opsApi<{ user: { id: string; username: string } }>(args.opsUrl, adminToken, 'users', {
          method: 'POST',
          body: JSON.stringify({
            username: eName,
            displayName: `Sim User ${i}`,
            password: args.userPass,
            role: 'user',
          }),
        })
        ephemeralUserIds.push(created.user.id)
        testUsers.push({ id: created.user.id, username: eName, password: args.userPass, ephemeral: true })
        originalQuotas.set(created.user.id, {
          maxActiveSessions: 2,
          maxTotalActiveAgents: 4,
          dailyRequestLimit: 500,
          dailyTokenLimit: 2_000_000,
          ...(requiredWorkspaceQuotaMb !== undefined ? { workspaceQuotaMb: 1_024 } : {}),
        })
      })
      console.log(`[setup] Provisioned ${toCreateIndices.length} ephemeral user accounts (total pool=${testUsers.length})`)
    }

    // Temporarily lift per-user concurrency, daily billing, and (for long-horizon) workspace disk caps during benchmark runs (restored verbatim in finally)
    if (originalQuotas.size > 0) {
      await runBatched([...originalQuotas.entries()], 12, async ([uid, orig]) => {
        await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            quota: {
              maxActiveSessions: Math.max(orig.maxActiveSessions, requiredActiveSessions),
              maxTotalActiveAgents: Math.max(orig.maxTotalActiveAgents, requiredTotalAgents),
              dailyRequestLimit: Math.max(orig.dailyRequestLimit, requiredDailyRequests),
              dailyTokenLimit: Math.max(orig.dailyTokenLimit, requiredDailyTokens),
              ...(requiredWorkspaceQuotaMb !== undefined
                ? { workspaceQuotaMb: Math.max(orig.workspaceQuotaMb ?? 1_024, requiredWorkspaceQuotaMb) }
                : {}),
            },
          }),
        })
      })
      console.log(
        `[setup] Temporarily lifted concurrency (S=${requiredActiveSessions}, A=${requiredTotalAgents}), daily budget (req=${requiredDailyRequests}, tok=${requiredDailyTokens})${requiredWorkspaceQuotaMb !== undefined ? `, wsQuota=${requiredWorkspaceQuotaMb}MB` : ''} for ${originalQuotas.size} users (will restore on cleanup)`,
      )
    }

    // 4. Build per-user fixed task plans, shared `drain-pool` queue, OR auto-refilling `soak` deck
    type ScheduledWorkItem = { kind: 'mock-llm'; workload: MultiTurnWorkloadAdapter }

    let remoteFixedCursor = 0
    const drawNextWorkItem = (): ScheduledWorkItem => ({
      kind: 'mock-llm',
      workload: remoteMockPlans[remoteFixedCursor++ % remoteMockPlans.length]!,
    })

    const drainQueue: ScheduledWorkItem[] = []
    if (args.mode === 'drain-pool') {
      for (const wl of remoteMockPlans) {
        if (drainQueue.length >= totalScheduledTasks) break
        drainQueue.push({ kind: 'mock-llm', workload: wl })
      }
    }
    let drainCursor = 0
    const popNextDrainTask = (): ScheduledWorkItem | null => {
      if (drainCursor >= drainQueue.length) return null
      return drainQueue[drainCursor++]!
    }

    const soakDeck: ScheduledWorkItem[] = isSoak
      ? remoteMockPlans.map((wl) => ({ kind: 'mock-llm' as const, workload: wl }))
      : []
    let soakDeckCursor = 0
    let soakRefillGen = 1
    let soakRefillPromise: Promise<void> | null = null
    const drawSoakWorkItem = async (): Promise<ScheduledWorkItem> => {
      const remaining = soakDeck.length - soakDeckCursor
      if (remaining < Math.max(100, targetConcurrentSessions) && !soakRefillPromise) {
        const gen = soakRefillGen++
        soakRefillPromise = fetchMockBatch(Math.min(2_000, Math.max(1_000, targetConcurrentSessions * 3)), gen * 1_009)
          .then((batch) => {
            if (batch.length > 0) {
              // Trim consumed prefix to keep soak memory bounded over multi-hour runs
              if (soakDeckCursor > 500) {
                soakDeck.splice(0, soakDeckCursor)
                soakDeckCursor = 0
              }
              for (const wl of batch) soakDeck.push({ kind: 'mock-llm', workload: wl })
            }
          })
          .catch(() => {})
          .finally(() => {
            soakRefillPromise = null
          })
      }
      if (soakDeckCursor >= soakDeck.length && soakRefillPromise) {
        await soakRefillPromise
      }
      if (soakDeckCursor < soakDeck.length) {
        return soakDeck[soakDeckCursor++]!
      }
      return drawNextWorkItem()
    }

    const userTaskPlans = isSoak
      ? []
      : testUsers.map((u) => {
          if (args.mode === 'drain-pool') {
            return { user: u, sessions: Array.from({ length: args.sessionsPerUser }, () => [] as ScheduledWorkItem[]) }
          }
          const sessions: ScheduledWorkItem[][] = []
          for (let s = 0; s < args.sessionsPerUser; s++) {
            const seq: ScheduledWorkItem[] = []
            for (let t = 0; t < args.tasksPerSession; t++) {
              seq.push(drawNextWorkItem())
            }
            sessions.push(seq)
          }
          return { user: u, sessions }
        })

    // Snapshot sandbox counters immediately before simulation starts so we measure exact delta health (INV-T5)
    sbxCountersBefore = await readSandboxOutcomeSnapshot()

    // 5. Live Cluster, Protected Tier (Gateway / Control Plane) & Sandbox Telemetry Poller
    simStart = performance.now()
    if (isSoak) {
      soakStopAt = Date.now() + soakDurationSec * 1_000
    }
    const onStopSignal = (sig: string) => {
      console.warn(`\n[sim] Received ${sig} — stopping new soak tasks and draining in-flight sessions so cleanup runs...`)
      soakStopAt = 0
    }
    process.once('SIGINT', () => onStopSignal('SIGINT'))
    process.once('SIGTERM', () => onStopSignal('SIGTERM'))

    const timeSeriesIntervalMs = isSoak && soakDurationSec >= 1_800 ? 15_000 : 5_000
    const progressLogIntervalMs = isSoak ? 30_000 : 15_000
    const pollSleepMs = isSoak ? 1_000 : 500
    polling = true
    let lastProgressLogAt = simStart
    let lastTimeSeriesAt = simStart
    pollLoop = (async () => {
      while (polling) {
        try {
          const [cl, sbx, mh] = await Promise.all([
            opsApi<{
              summary: { totalActiveWs: number; runningSandboxes: number; totalActiveAgents?: number }
              nodes: Array<{
                nodeId: string
                nodeRole: string
                cpuPct: number
                containerCpuPct?: number
                containerCpuCores?: number
                memPct: number
                nodeRssMb: number
                eventLoopP99Ms: number
              }>
            }>(args.opsUrl, adminToken, 'cluster'),
            opsApi<{
              pools?: {
                light?: {
                  onlineNodes: number
                  running: number
                  capacity: number
                  queued: number
                  queueWaitP95Ms: number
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
                heavy?: {
                  onlineNodes: number
                  running: number
                  capacity: number
                  queued: number
                  queueWaitP95Ms: number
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
                unified?: {
                  onlineNodes: number
                  running: number
                  capacity: number
                  queued: number
                  queueWaitP95Ms: number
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
                execClasses?: Record<
                  'fast' | 'batch' | 'background',
                  {
                    running: number
                    capacity: number
                    queued: number
                    queueWaitP95Ms: number
                    totalAdmitted?: number
                    totalTimedOut?: number
                    totalRejectedFull?: number
                  }
                >
              }
              nodes: Array<{ activeSandboxes: number; sandboxQueued: number; sandboxProfile?: string }>
            }>(
              args.opsUrl,
              adminToken,
              'sandboxes',
            ),
            fetchMockHealth(args.mockUrl),
          ])
          const nowMs = performance.now()
          const elapsedMs = nowMs - simStart
          const liveRunning = Math.max(0, liveConcurrentSessions - inBackoffSessions)
          const activeTurnsCluster = Number(cl.summary.totalActiveAgents) || 0
          telemetry.samples++
          telemetry.peakActiveWs = Math.max(telemetry.peakActiveWs, cl.summary.totalActiveWs)
          telemetry.peakActiveTurns = Math.max(telemetry.peakActiveTurns, activeTurnsCluster)
          telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, cl.summary.runningSandboxes)

          // Steady-state concurrency excludes initial user ramp-up, final drain tail, and 503-backoff sleep (P2-4, P2-6)
          if (
            shouldRecordSteadyStateConcurrencySample({
              mode: args.mode,
              elapsedMs,
              userStaggerMs: args.userStaggerMs,
              nowMs: Date.now(),
              soakStopAt,
              drainCursor,
              drainQueueLen: drainQueue.length,
              liveRunning,
            })
          ) {
            steadyStateConcurrencySamples.push(liveRunning)
          }

          let curGwCpu = 0
          let curGwEl99 = 0
          let curHostCpu = 0
          let curHostMem = 0
          let curAppHostCpu = 0
          let curAppHostMem = 0
          let curSbxHostCpu = 0
          let curSbxHostMem = 0
          let curWorkerEl99 = 0
          let curWorkerRssTotal = 0
          let curSbxRun = 0
          let curSbxQ = 0
          let curLightRun = 0
          let curLightQ = 0
          let curHeavyRun = 0
          let curHeavyQ = 0
          let curUnifiedRun = 0
          let curUnifiedQ = 0
          let curFastRun = 0
          let curBatchRun = 0
          let curBgRun = 0
          for (const n of cl.nodes) {
            const hostCpu = Number(n.cpuPct) || 0
            const hostMem = Number(n.memPct) || 0
            curHostCpu = Math.max(curHostCpu, hostCpu)
            curHostMem = Math.max(curHostMem, hostMem)
            telemetry.peakCpuPct = Math.max(telemetry.peakCpuPct, hostCpu)
            telemetry.peakMemPct = Math.max(telemetry.peakMemPct, hostMem)
            const el99 = Number(n.eventLoopP99Ms) || 0
            const rss = Number(n.nodeRssMb) || 0
            if (n.nodeRole === 'sandbox') {
              curSbxHostCpu = Math.max(curSbxHostCpu, hostCpu)
              curSbxHostMem = Math.max(curSbxHostMem, hostMem)
              telemetry.peakSandboxHostCpuPct = Math.max(telemetry.peakSandboxHostCpuPct, hostCpu)
              telemetry.peakSandboxHostMemPct = Math.max(telemetry.peakSandboxHostMemPct, hostMem)
              telemetry.peakSandboxRssMb = Math.max(telemetry.peakSandboxRssMb, rss)
            } else {
              curAppHostCpu = Math.max(curAppHostCpu, hostCpu)
              curAppHostMem = Math.max(curAppHostMem, hostMem)
              telemetry.peakAppHostCpuPct = Math.max(telemetry.peakAppHostCpuPct, hostCpu)
              telemetry.peakAppHostMemPct = Math.max(telemetry.peakAppHostMemPct, hostMem)
            }
            if (n.nodeRole === 'worker') {
              curWorkerEl99 = Math.max(curWorkerEl99, el99)
              curWorkerRssTotal += rss
              telemetry.peakEventLoopP99Ms = Math.max(telemetry.peakEventLoopP99Ms, el99)
              telemetry.peakWorkerRssMb = Math.max(telemetry.peakWorkerRssMb, rss)
              telemetry.workerRssByNode[n.nodeId] = Math.max(telemetry.workerRssByNode[n.nodeId] ?? 0, rss)
            } else if (n.nodeRole === 'gateway') {
              telemetry.peakGatewayElP99Ms = Math.max(telemetry.peakGatewayElP99Ms, el99)
              telemetry.peakGatewayRssMb = Math.max(telemetry.peakGatewayRssMb, rss)
              curGwEl99 = Math.max(curGwEl99, el99)
              if (typeof n.containerCpuPct === 'number') {
                telemetry.peakGatewayContainerCpuPct = Math.max(telemetry.peakGatewayContainerCpuPct, n.containerCpuPct)
                curGwCpu = Math.max(curGwCpu, n.containerCpuPct)
              }
              if (typeof n.containerCpuCores === 'number') {
                telemetry.peakGatewayContainerCpuCores = Math.max(
                  telemetry.peakGatewayContainerCpuCores,
                  n.containerCpuCores,
                )
              }
            } else if (n.nodeRole === 'control-plane') {
              telemetry.peakControlPlaneElP99Ms = Math.max(telemetry.peakControlPlaneElP99Ms, el99)
              if (typeof n.containerCpuPct === 'number') {
                telemetry.peakControlPlaneContainerCpuPct = Math.max(
                  telemetry.peakControlPlaneContainerCpuPct,
                  n.containerCpuPct,
                )
              }
            }
          }
          curWorkerRssTotal = Math.round(curWorkerRssTotal)
          latestWorkerRssTotalMb = curWorkerRssTotal
          telemetry.peakWorkerRssTotalMb = Math.max(telemetry.peakWorkerRssTotalMb, curWorkerRssTotal)
          for (const sn of sbx.nodes) {
            curSbxRun += sn.activeSandboxes
            curSbxQ += sn.sandboxQueued
            telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, curSbxRun)
            telemetry.peakQueuedSandboxes = Math.max(telemetry.peakQueuedSandboxes, curSbxQ)
          }
          if (sbx.pools?.light) {
            curLightRun = sbx.pools.light.running
            curLightQ = sbx.pools.light.queued
            telemetry.peakLightRunning = Math.max(telemetry.peakLightRunning, curLightRun)
            telemetry.peakLightQueued = Math.max(telemetry.peakLightQueued, curLightQ)
            telemetry.peakLightQueueWaitP95Ms = Math.max(
              telemetry.peakLightQueueWaitP95Ms,
              sbx.pools.light.queueWaitP95Ms || 0,
            )
            const prevLight = telemetry.sandboxPoolTotals.light
            telemetry.sandboxPoolTotals.light =
              sbx.pools.light.onlineNodes > 0
                ? {
                    nodes: sbx.pools.light.onlineNodes,
                    capacity: sbx.pools.light.capacity,
                    admitted: sbx.pools.light.totalAdmitted ?? 0,
                    completed: sbx.pools.light.totalCompleted ?? 0,
                    exitedNonZero: sbx.pools.light.totalExitedNonZero ?? 0,
                    execInfraFailed:
                      sbx.pools.light.totalExecInfraFailed ??
                      Math.max(0, (sbx.pools.light.totalInfraFailed ?? 0) - sbx.pools.light.totalTimedOut),
                    infraFailed: sbx.pools.light.totalInfraFailed ?? 0,
                    queuedTotal: sbx.pools.light.totalQueued ?? 0,
                    timedOut: sbx.pools.light.totalTimedOut,
                    rejectedFull: sbx.pools.light.totalRejectedFull,
                    rejectedPressure: sbx.pools.light.totalRejectedPressure ?? 0,
                  }
                : { ...prevLight, nodes: 0, capacity: 0 }
          }
          if (sbx.pools?.heavy) {
            curHeavyRun = sbx.pools.heavy.running
            curHeavyQ = sbx.pools.heavy.queued
            telemetry.peakHeavyRunning = Math.max(telemetry.peakHeavyRunning, curHeavyRun)
            telemetry.peakHeavyQueued = Math.max(telemetry.peakHeavyQueued, curHeavyQ)
            telemetry.peakHeavyQueueWaitP95Ms = Math.max(
              telemetry.peakHeavyQueueWaitP95Ms,
              sbx.pools.heavy.queueWaitP95Ms || 0,
            )
            const prevHeavy = telemetry.sandboxPoolTotals.heavy
            telemetry.sandboxPoolTotals.heavy =
              sbx.pools.heavy.onlineNodes > 0
                ? {
                    nodes: sbx.pools.heavy.onlineNodes,
                    capacity: sbx.pools.heavy.capacity,
                    admitted: sbx.pools.heavy.totalAdmitted ?? 0,
                    completed: sbx.pools.heavy.totalCompleted ?? 0,
                    exitedNonZero: sbx.pools.heavy.totalExitedNonZero ?? 0,
                    execInfraFailed:
                      sbx.pools.heavy.totalExecInfraFailed ??
                      Math.max(0, (sbx.pools.heavy.totalInfraFailed ?? 0) - sbx.pools.heavy.totalTimedOut),
                    infraFailed: sbx.pools.heavy.totalInfraFailed ?? 0,
                    queuedTotal: sbx.pools.heavy.totalQueued ?? 0,
                    timedOut: sbx.pools.heavy.totalTimedOut,
                    rejectedFull: sbx.pools.heavy.totalRejectedFull,
                    rejectedPressure: sbx.pools.heavy.totalRejectedPressure ?? 0,
                  }
                : { ...prevHeavy, nodes: 0, capacity: 0 }
          }
          if (sbx.pools?.unified) {
            curUnifiedRun = sbx.pools.unified.running
            curUnifiedQ = sbx.pools.unified.queued
            if (sbx.pools.unified.onlineNodes > 0 || (sbx.pools.unified.totalAdmitted ?? 0) > 0 || curUnifiedRun > 0) {
              telemetry.seenUnifiedPool = true
            }
            telemetry.peakUnifiedRunning = Math.max(telemetry.peakUnifiedRunning, curUnifiedRun)
            telemetry.peakUnifiedQueued = Math.max(telemetry.peakUnifiedQueued, curUnifiedQ)
            telemetry.peakUnifiedQueueWaitP95Ms = Math.max(
              telemetry.peakUnifiedQueueWaitP95Ms,
              sbx.pools.unified.queueWaitP95Ms || 0,
            )
            const prevUnified = telemetry.sandboxPoolTotals.unified
            telemetry.sandboxPoolTotals.unified =
              sbx.pools.unified.onlineNodes > 0
                ? {
                    nodes: sbx.pools.unified.onlineNodes,
                    capacity: sbx.pools.unified.capacity,
                    admitted: sbx.pools.unified.totalAdmitted ?? 0,
                    completed: sbx.pools.unified.totalCompleted ?? 0,
                    exitedNonZero: sbx.pools.unified.totalExitedNonZero ?? 0,
                    execInfraFailed:
                      sbx.pools.unified.totalExecInfraFailed ??
                      Math.max(0, (sbx.pools.unified.totalInfraFailed ?? 0) - sbx.pools.unified.totalTimedOut),
                    infraFailed: sbx.pools.unified.totalInfraFailed ?? 0,
                    queuedTotal: sbx.pools.unified.totalQueued ?? 0,
                    timedOut: sbx.pools.unified.totalTimedOut,
                    rejectedFull: sbx.pools.unified.totalRejectedFull,
                    rejectedPressure: sbx.pools.unified.totalRejectedPressure ?? 0,
                  }
                : { ...prevUnified, nodes: 0, capacity: 0 }
          }
          if (sbx.pools?.execClasses) {
            curFastRun = sbx.pools.execClasses.fast?.running ?? 0
            curBatchRun = sbx.pools.execClasses.batch?.running ?? 0
            curBgRun = sbx.pools.execClasses.background?.running ?? 0
            const unifiedOnline = (sbx.pools.unified?.onlineNodes ?? 0) > 0
            for (const cls of ['fast', 'batch', 'background'] as const) {
              const lane = sbx.pools.execClasses[cls]
              if (!lane) continue
              const dst = telemetry.sandboxExecClassTotals[cls]
              dst.capacity = lane.capacity
              dst.peakRunning = Math.max(dst.peakRunning, lane.running)
              dst.peakQueued = Math.max(dst.peakQueued, lane.queued)
              dst.peakQueueWaitP95Ms = Math.max(dst.peakQueueWaitP95Ms, lane.queueWaitP95Ms || 0)
              if (unifiedOnline) {
                dst.admitted = lane.totalAdmitted ?? 0
                dst.timedOut = lane.totalTimedOut ?? 0
                dst.rejectedFull = lane.totalRejectedFull ?? 0
              }
            }
          }
          if (mh) {
            telemetry.peakMockActiveStreams = Math.max(
              telemetry.peakMockActiveStreams,
              mh.activeStreams ?? 0,
              mh.peakActiveStreams ?? 0,
            )
          }
          if (nowMs - lastTimeSeriesAt >= timeSeriesIntervalMs) {
            lastTimeSeriesAt = nowMs
            timeSeries.push({
              elapsedSec: Math.round(elapsedMs / 100) / 10,
              done: allResults.length,
              passed: allResults.filter((r) => r.passed).length,
              liveRunning,
              inBackoff: inBackoffSessions,
              queued: isSoak ? Math.max(0, soakDeck.length - soakDeckCursor) : Math.max(0, drainQueue.length - drainCursor),
              onlineUsers: isSoak ? activeOnlineUsersNow : args.users,
              rotations: totalUserRotations,
              activeTurnsCluster,
              workerRssTotalMb: curWorkerRssTotal,
              gateway503Events: totalGateway503Events,
              hostCpuPct: curHostCpu,
              hostMemPct: curHostMem,
              appHostCpuPct: curAppHostCpu,
              appHostMemPct: curAppHostMem,
              sandboxHostCpuPct: curSbxHostCpu,
              sandboxHostMemPct: curSbxHostMem,
              gwContainerCpuPct: curGwCpu,
              gwElP99Ms: curGwEl99,
              workerElP99Ms: curWorkerEl99,
              sbxRunning: curSbxRun,
              sbxQueued: curSbxQ,
            })
          }
          if (nowMs - lastProgressLogAt >= progressLogIntervalMs) {
            lastProgressLogAt = nowMs
            const passNow = allResults.filter((r) => r.passed).length
            const pctNow = allResults.length > 0 ? Math.round((passNow / allResults.length) * 1000) / 10 : 100
            const hasUnified =
              telemetry.seenUnifiedPool ||
              telemetry.sandboxPoolTotals.unified.nodes > 0 ||
              telemetry.sandboxPoolTotals.unified.admitted > 0 ||
              telemetry.peakUnifiedRunning > 0
            const sbxPoolParts: string[] = []
            if (hasUnified) {
              sbxPoolParts.push(`U:${curUnifiedRun}q${curUnifiedQ}[F:${curFastRun} B:${curBatchRun} BG:${curBgRun}]`)
              if (telemetry.sandboxPoolTotals.light.nodes > 0) sbxPoolParts.push(`L:${curLightRun}q${curLightQ}`)
              if (telemetry.sandboxPoolTotals.heavy.nodes > 0) sbxPoolParts.push(`H:${curHeavyRun}q${curHeavyQ}`)
            } else {
              sbxPoolParts.push(`L:${curLightRun}q${curLightQ}`, `H:${curHeavyRun}q${curHeavyQ}`)
            }
            const sbxPoolSummary = sbxPoolParts.join(' ')
            if (isSoak) {
              const elSec = Math.round(elapsedMs / 1000)
              const execInfraErrDelta = Math.max(
                0,
                telemetry.sandboxPoolTotals.light.execInfraFailed +
                  telemetry.sandboxPoolTotals.heavy.execInfraFailed +
                  telemetry.sandboxPoolTotals.unified.execInfraFailed -
                  sbxCountersBefore.execInfraFailed,
              )
              console.log(
                `[soak] t=${elSec}/${soakDurationSec}s | done=${allResults.length} (pass=${passNow}/${pctNow}%, 503s=${totalGateway503Events}) | online=${activeOnlineUsersNow}/${soakOnlineUsers} rot=${totalUserRotations} | live=${liveRunning} turns=${activeTurnsCluster} (backoff=${inBackoffSessions}) | wRss=${curWorkerRssTotal}MB wEL99=${curWorkerEl99}ms | gwEL99=${curGwEl99}ms | appVM=${curAppHostCpu}%/${curAppHostMem}% | sbxVM=${curSbxHostCpu}%/${curSbxHostMem}% (${sbxPoolSummary} execInfraErr=${execInfraErrDelta})`,
              )
            } else {
              console.log(
                `[progress] done=${allResults.length}/${totalScheduledTasks} (pass=${passNow}, 503s=${totalGateway503Events}) | live=${liveRunning} turns=${activeTurnsCluster} (backoff=${inBackoffSessions}) | gwCpu=${curGwCpu}% gwEL99=${curGwEl99}ms | appVM=${curAppHostCpu}%/${curAppHostMem}% | sbxVM=${curSbxHostCpu}%/${curSbxHostMem}% (${sbxPoolSummary})`,
              )
            }
          }
        } catch {
          // ignore transient poll blip
        }
        await sleep(pollSleepMs)
      }
    })()

    const executeWorkItem = (
      item: ScheduledWorkItem,
      ctx: { username: string; token: string; workspaceId: string; sessionSlot: number; taskIndex: number },
    ): Promise<SessionTaskResult> =>
      runRealisticMultiTurnSession({
        gatewayUrl: args.url,
        username: ctx.username,
        token: ctx.token,
        workspaceId: ctx.workspaceId,
        sessionSlot: ctx.sessionSlot,
        taskIndex: ctx.taskIndex,
        workload: item.workload,
        mockModel: args.mockModel,
        timeoutPolicy,
        stallTimeoutMs: args.stallTimeoutMs,
        turnThinkMs: args.turnThinkMs,
        max503Retries: effectiveMax503Retries,
        stressMode: args.stressMode,
        verifySseIntegrity: args.verifySseIntegrity,
        wsReconnectEvery: args.wsReconnectEvery,
        getCurrentWorkerRssMb: () => latestWorkerRssTotalMb,
        rng,
        onSessionActiveDelta: (d: 1 | -1) => {
          liveConcurrentSessions += d
          const liveRunning = Math.max(0, liveConcurrentSessions - inBackoffSessions)
          if (liveRunning > peakConcurrentSessions) {
            peakConcurrentSessions = liveRunning
          }
        },
        onBackoffDelta: (d: 1 | -1) => {
          inBackoffSessions = Math.max(0, inBackoffSessions + d)
        },
        onGateway503: () => {
          totalGateway503Events++
        },
      })

    const loginAndInitUser = async (user: {
      id: string
      username: string
      password: string
      ephemeral: boolean
    }): Promise<{ ok: true; token: string; workspaceId: string } | { ok: false; runIdTag: string; error: string }> => {
      let token: string | undefined
      try {
        const tLogin = performance.now()
        let loginRes!: Response
        for (let attempt = 0; attempt < 8; attempt++) {
          loginRes = await fetch(`${args.url}/api/dsh-server/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: user.username, password: user.password }),
          })
          if (loginRes.status !== 429 && loginRes.status !== 503) break
          const retryAfterSec = Number(loginRes.headers.get('retry-after') ?? 2)
          const waitMs =
            (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 2000) +
            Math.round(rng() * 500)
          await sleep(waitMs)
        }
        loginLatencies.push(performance.now() - tLogin)
        if (!loginRes.ok) {
          return { ok: false, runIdTag: 'login-err', error: `Login failed HTTP ${loginRes.status}` }
        }
        const loginJson = (await loginRes.json().catch(() => ({}))) as { sessionToken?: string }
        token = extractCookieToken(loginRes.headers.get('set-cookie')) ?? loginJson.sessionToken
        if (!token) {
          return { ok: false, runIdTag: 'login-err', error: `Missing session token for ${user.username}` }
        }
      } catch (err) {
        return {
          ok: false,
          runIdTag: 'login-err',
          error: `Login network error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      // Initialize user's default workspace ONCE before opening K parallel sessions (retry transient 502/503)
      try {
        let wsInit!: Awaited<ReturnType<typeof callDshRpc>>
        for (let attempt = 0; attempt < 6; attempt++) {
          wsInit = await callDshRpc(args.url, token, 'workspace/initializeDefault', {})
          if (wsInit.ok || (wsInit.status !== 502 && wsInit.status !== 503)) break
          await sleep(1_500 + Math.round(rng() * 1_000))
        }
        if (!wsInit.ok) {
          return {
            ok: false,
            runIdTag: 'init-err',
            error: `workspace/initializeDefault failed: ${JSON.stringify(wsInit.error)}`,
          }
        }
        const workspaceId = (wsInit.value as { workspace?: { workspaceId?: string } })?.workspace?.workspaceId
        if (!workspaceId) return { ok: false, runIdTag: 'init-err', error: 'Missing workspaceId' }
        return { ok: true, token, workspaceId }
      } catch (err) {
        return { ok: false, runIdTag: 'init-err', error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (isSoak) {
      console.log(
        `\n--- Launching realistic rotating-user soak [mock-llm/soak]: ${args.users} total users (${soakOnlineUsers} randomly online) × ${soakSessionsMin}..${soakSessionsMax} sessions/user for ${soakDurationSec}s (max503Retries=${effectiveMax503Retries}) ---`,
      )
      // Deterministic Fisher-Yates shuffle of full user pool so initial online & offline cohorts are randomized
      const shuffledUsers = [...testUsers]
      for (let i = shuffledUsers.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        const tmp = shuffledUsers[i]!
        shuffledUsers[i] = shuffledUsers[j]!
        shuffledUsers[j] = tmp
      }
      const initialOnline = shuffledUsers.slice(0, soakOnlineUsers)
      const offlinePool = shuffledUsers.slice(soakOnlineUsers)
      const cachedTokens = new Map<string, string>()

      await Promise.all(
        initialOnline.map(async (initialUser, slotIdx) => {
          const arrivalDelay = Math.round(
            args.userStaggerMs > 0
              ? ((slotIdx / Math.max(1, soakOnlineUsers)) * 0.7 + rng() * 0.3) * args.userStaggerMs
              : 0,
          )
          await sleep(arrivalDelay)

          let currentUser = initialUser
          let visitNum = 0
          while (Date.now() < soakStopAt) {
            visitNum++
            let token = cachedTokens.get(currentUser.id)
            let workspaceId: string | undefined
            if (token) {
              // Returning browser user reuses existing session cookie and re-initializes workspace
              // (exercises real sticky re-routing after idle UserHost eviction!)
              let transientWsErr: string | null = null
              try {
                let wsInit!: Awaited<ReturnType<typeof callDshRpc>>
                for (let attempt = 0; attempt < 6; attempt++) {
                  wsInit = await callDshRpc(args.url, token, 'workspace/initializeDefault', {})
                  if (wsInit.ok || (wsInit.status !== 502 && wsInit.status !== 503)) break
                  await sleep(1_500 + Math.round(rng() * 1_000))
                }
                if (wsInit.ok) {
                  workspaceId = (wsInit.value as { workspace?: { workspaceId?: string } })?.workspace?.workspaceId
                } else if (wsInit.status === 401 || wsInit.status === 403) {
                  cachedTokens.delete(currentUser.id)
                  token = undefined
                } else {
                  transientWsErr = `workspace/initializeDefault failed (${wsInit.status})`
                }
              } catch (err) {
                transientWsErr = err instanceof Error ? err.message : String(err)
              }
              // On transient 502/503 with a still-valid cookie, back off & rotate instead of forcing redundant re-login (P1-8)
              if (token && !workspaceId) {
                userInitErrors.push(`${currentUser.username}[visit ${visitNum}]: ${transientWsErr ?? 'missing workspaceId'}`)
                await sleep(2_000 + Math.round(rng() * 1_500))
                if (offlinePool.length > 0 && Date.now() < soakStopAt) {
                  const pickIdx = Math.floor(rng() * offlinePool.length)
                  const nextUser = offlinePool[pickIdx]!
                  offlinePool[pickIdx] = currentUser
                  currentUser = nextUser
                  totalUserRotations++
                }
                continue
              }
            }
            if (!token || !workspaceId) {
              const initRes = await loginAndInitUser(currentUser)
              if (initRes.ok === false) {
                userInitErrors.push(`${currentUser.username}[visit ${visitNum}]: ${initRes.error}`)
                await sleep(2_000 + Math.round(rng() * 1_500))
                if (offlinePool.length > 0 && Date.now() < soakStopAt) {
                  const pickIdx = Math.floor(rng() * offlinePool.length)
                  const nextUser = offlinePool[pickIdx]!
                  offlinePool[pickIdx] = currentUser
                  currentUser = nextUser
                  totalUserRotations++
                }
                continue
              }
              token = initRes.token
              workspaceId = initRes.workspaceId
              cachedTokens.set(currentUser.id, token)
            }

            const slotSessions =
              soakSessionsMin + Math.floor(rng() * (soakSessionsMax - soakSessionsMin + 1))
            const visitBudget = Math.max(
              slotSessions,
              soakChurnMin + Math.floor(rng() * (soakChurnMax - soakChurnMin + 1)),
            )
            let visitStarted = 0

            activeOnlineUsersNow++
            try {
              await Promise.all(
                Array.from({ length: slotSessions }, async (_, sessionSlot) => {
                  if (sessionSlot > 0 && args.sessionStaggerMs > 0) {
                    await sleep(Math.round(rng() * args.sessionStaggerMs))
                  }
                  let slotTaskIdx = 0
                  while (Date.now() < soakStopAt && visitStarted < visitBudget) {
                    visitStarted++
                    if (slotTaskIdx > 0 && args.refillJitterMs > 0) {
                      await sleep(Math.round(args.refillJitterMs * (0.3 + rng())))
                    }
                    if (Date.now() >= soakStopAt) break
                    const item = await drawSoakWorkItem()
                    const res = await executeWorkItem(item, {
                      username: currentUser.username,
                      token: token!,
                      workspaceId: workspaceId!,
                      sessionSlot,
                      taskIndex: slotTaskIdx++,
                    })
                    allResults.push(res)
                  }
                }),
              )
            } finally {
              activeOnlineUsersNow = Math.max(0, activeOnlineUsersNow - 1)
            }

            if (Date.now() >= soakStopAt) break
            // User goes offline (all WS closed -> eligible for Worker idle eviction) and swaps with an offline user
            if (offlinePool.length > 0) {
              const pickIdx = Math.floor(rng() * offlinePool.length)
              const nextUser = offlinePool[pickIdx]!
              offlinePool[pickIdx] = currentUser
              currentUser = nextUser
              totalUserRotations++
            }
            if (args.thinkMs > 0) {
              await sleep(Math.round(args.thinkMs * (0.5 + rng())))
            }
          }
        }),
      )
      console.log(
        `[soak] Duration window complete and all in-flight sessions drained (total=${allResults.length}, rotations=${totalUserRotations}).`,
      )
    } else {
      console.log(
        `\n--- Launching realistic simulation [mock-llm/${args.mode}]: ${args.users} users × ${args.sessionsPerUser} concurrent sessions (${totalScheduledTasks} sessions, max503Retries=${effectiveMax503Retries}) ---`,
      )

      await Promise.all(
        userTaskPlans.map(async (plan, userIdx) => {
          // Realistic staggered user arrival (0..userStaggerMs)
          const userDelay = Math.round(
            args.userStaggerMs > 0 ? ((userIdx / Math.max(1, args.users)) * 0.6 + rng() * 0.4) * args.userStaggerMs : 0,
          )
          await sleep(userDelay)

          // Single realistic login per user wrapped in try/catch so one user's network error never aborts Promise.all (P0-1)
          const recordUserFailure = (runIdTag: string, msg: string) => {
            userInitErrors.push(`${plan.user.username}: ${msg}`)
            for (let s = 0; s < plan.sessions.length; s++) {
              for (let t = 0; t < plan.sessions[s]!.length; t++) {
                const item = plan.sessions[s]![t]!
                allResults.push({
                  username: plan.user.username,
                  sessionSlot: s,
                  taskIndex: t,
                  taskId: item.workload.id,
                  officialId: item.workload.officialId ?? item.workload.id,
                  suite: item.workload.category,
                  language: item.workload.language,
                  verifierType: item.workload.datasetId ? `mock-llm:${item.workload.datasetId}` : 'mock-llm',
                  sourceUrl: item.workload.sourceUrl ?? 'https://github.com/DinkerLay/mock-llm',
                  category: item.workload.category,
                  difficulty: `${item.workload.turns.length}-turn`,
                  execMode: 'live-exec',
                  runId: runIdTag,
                  workerNode: null,
                  sessionCreateMs: 0,
                  wsReadyMs: 0,
                  ttftMs: null,
                  totalTaskMs: 0,
                  estimatedPureLlmSec: item.workload.estimatedPureLlmSec,
                  estimatedIdleSec: item.workload.estimatedIdleSec,
                  turnEstimatedIdleSecs: item.workload.turns.map((tn) => tn.estimatedIdleSec),
                  toolCallsObserved: 0,
                  streamFramesObserved: 0,
                  gateway503Retries: 0,
                  turnsCompleted: 0,
                  turnsTotal: item.workload.turns.length,
                  passed: false,
                  failureKind: classifyFailureKind(false, msg),
                  verifiedMarker: false,
                  error: msg,
                })
              }
            }
          }

          const initRes = await loginAndInitUser(plan.user)
          if (initRes.ok === false) {
            recordUserFailure(initRes.runIdTag, initRes.error)
            return
          }
          const { token, workspaceId } = initRes

          // Launch K concurrent parallel session slots for this user with random staggered startup
          await Promise.all(
            plan.sessions.map(async (taskSeq, sessionSlot) => {
              const tabDelay =
                sessionSlot === 0
                  ? Math.round(args.mode === 'drain-pool' ? rng() * Math.min(1_000, args.sessionStaggerMs) : 0)
                  : Math.round(args.sessionStaggerMs * ((sessionSlot / args.sessionsPerUser) * 0.5 + rng() * 0.5))
              await sleep(tabDelay)

              if (args.mode === 'drain-pool') {
                // Continuous refill loop: keeps K sessions actively running per user until entire queue is drained!
                let taskIndex = 0
                while (true) {
                  const item = popNextDrainTask()
                  if (!item) break
                  if (taskIndex > 0 && args.refillJitterMs > 0) {
                    await sleep(Math.round(args.refillJitterMs * (0.25 + rng())))
                  }
                  const res = await executeWorkItem(item, {
                    username: plan.user.username,
                    token,
                    workspaceId,
                    sessionSlot,
                    taskIndex,
                  })
                  allResults.push(res)
                  taskIndex++
                }
                return
              }

              for (let taskIndex = 0; taskIndex < taskSeq.length; taskIndex++) {
                if (taskIndex > 0 && args.thinkMs > 0) {
                  await sleep(Math.round(args.thinkMs * (0.6 + rng() * 0.8)))
                }
                const item = taskSeq[taskIndex]!
                const res = await executeWorkItem(item, {
                  username: plan.user.username,
                  token,
                  workspaceId,
                  sessionSlot,
                  taskIndex,
                })
                allResults.push(res)
              }
            }),
          )
        }),
      )
    }

    // Allow one sandbox heartbeat tick (5s) so final sandbox outcome counters settle before delta snapshot (P2-6)
    if (allResults.length > 0) {
      await sleep(5_500)
    }
    sbxCountersAfter = await readSandboxOutcomeSnapshot()
  } finally {
    polling = false
    await pollLoop

    if (args.cleanup) {
      console.log('\n[cleanup] Restoring original user quotas & removing temporary mock key / ephemeral accounts...')
      const ephemeralSet = new Set(ephemeralUserIds)
      const restoreEntries = [...originalQuotas.entries()].filter(([uid]) => !ephemeralSet.has(uid))
      let restoreErrors = 0
      let deleteErrors = 0
      let deletedCount = 0
      await runBatched(restoreEntries, 12, async ([uid, orig]) => {
        try {
          await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, {
            method: 'PATCH',
            body: JSON.stringify({ quota: orig }),
          })
        } catch (err) {
          restoreErrors++
          console.warn(`[cleanup] Failed restoring quota for ${uid}: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      await runBatched(ephemeralUserIds, 12, async (uid) => {
        try {
          await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, { method: 'DELETE' })
          deletedCount++
        } catch (err) {
          deleteErrors++
          console.warn(`[cleanup] Failed deleting ephemeral user ${uid}: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      if (createdKeyId) {
        try {
          await opsApi(args.opsUrl, adminToken, `platform-keys/${encodeURIComponent(createdKeyId)}`, {
            method: 'DELETE',
          })
        } catch (err) {
          console.warn(`[cleanup] Failed deleting mock key ${createdKeyId}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      console.log(
        `[cleanup] Done (restoredQuotas=${restoreEntries.length - restoreErrors}/${restoreEntries.length}, deletedEphemeral=${deletedCount}/${ephemeralUserIds.length}, errors=${restoreErrors + deleteErrors}).`,
      )
    }
  }

  const wallTimeSec = Math.round(((performance.now() - simStart) / 1000) * 100) / 100
  const mockAfter = await fetchMockHealth(args.mockUrl)

  const deltaCompletionTokens =
    (mockAfter?.totalCompletionTokens ?? 0) - (mockBefore?.totalCompletionTokens ?? 0)
  const deltaPromptTokens = (mockAfter?.totalPromptTokens ?? 0) - (mockBefore?.totalPromptTokens ?? 0)
  const deltaToolCalls = (mockAfter?.toolCallsEmitted ?? 0) - (mockBefore?.toolCallsEmitted ?? 0)
  const deltaLlmCalls = (mockAfter?.requestsTotal ?? 0) - (mockBefore?.requestsTotal ?? 0)
  const deltaAuxBypassed =
    (mockAfter?.auxiliaryRequestsBypassed ?? 0) - (mockBefore?.auxiliaryRequestsBypassed ?? 0)
  const deltaCompactionsBypassed =
    (mockAfter?.compactionBypassedTotal ?? 0) - (mockBefore?.compactionBypassedTotal ?? 0)
  const deltaJobWaitPolls =
    (mockAfter?.jobWaitPollsEmitted ?? mockAfter?.sessions?.jobWaitPollsEmitted ?? 0) -
    (mockBefore?.jobWaitPollsEmitted ?? mockBefore?.sessions?.jobWaitPollsEmitted ?? 0)
  const deltaSessionChains =
    (mockAfter?.sessionChainsTotal ?? mockAfter?.sessions?.sessionChainsTotal ?? 0) -
    (mockBefore?.sessionChainsTotal ?? mockBefore?.sessions?.sessionChainsTotal ?? 0)
  const deltaUndeclaredFiltered =
    (mockAfter?.undeclaredToolsFiltered ?? mockAfter?.sessions?.undeclaredToolsFiltered ?? 0) -
    (mockBefore?.undeclaredToolsFiltered ?? mockBefore?.sessions?.undeclaredToolsFiltered ?? 0)
  const deltaStepRollbacks =
    (mockAfter?.stepRollbacksTotal ?? 0) - (mockBefore?.stepRollbacksTotal ?? 0)
  const deltaRollingGcSteps =
    (mockAfter?.rollingGcStepsEmitted ?? 0) - (mockBefore?.rollingGcStepsEmitted ?? 0)
  const deltaBackpressureEvents =
    (mockAfter?.sseBackpressureEvents ?? 0) - (mockBefore?.sseBackpressureEvents ?? 0)
  const deltaBackpressureWaitMs =
    (mockAfter?.sseBackpressureWaitMs ?? 0) - (mockBefore?.sseBackpressureWaitMs ?? 0)
  const aggregateTokPerSec =
    wallTimeSec > 0 ? Math.round((deltaCompletionTokens / wallTimeSec) * 10) / 10 : 0

  const allTurnSamples: TurnLatencySample[] = []
  let totalToolErrorsObserved = 0
  let totalSseIntegrityChecked = 0
  let totalSseIntegrityPassed = 0
  let globalMaxInterFrameGapMs = 0
  let totalWsReconnectsCompleted = 0
  let maxWsReconnectSnapshotMs = 0
  for (const r of allResults) {
    if (r.turnSamples) {
      for (const s of r.turnSamples) allTurnSamples.push(s)
    }
    totalToolErrorsObserved += r.toolErrorsObserved ?? 0
    totalSseIntegrityChecked += r.sseIntegrityChecked ?? 0
    totalSseIntegrityPassed += r.sseIntegrityPassed ?? 0
    if ((r.maxInterFrameGapMs ?? 0) > globalMaxInterFrameGapMs) {
      globalMaxInterFrameGapMs = r.maxInterFrameGapMs ?? 0
    }
    totalWsReconnectsCompleted += r.wsReconnectsCompleted ?? 0
    if ((r.wsReconnectMaxSnapshotMs ?? 0) > maxWsReconnectSnapshotMs) {
      maxWsReconnectSnapshotMs = r.wsReconnectMaxSnapshotMs ?? 0
    }
  }
  const turnBuckets = computeTurnBucketDegradation(allTurnSamples)
  const sseIntegrityPassPct: number | null =
    totalSseIntegrityChecked > 0
      ? Math.round((totalSseIntegrityPassed / totalSseIntegrityChecked) * 10_000) / 100
      : null

  const passed = allResults.filter((r) => r.passed)
  const firstAttemptPassed = allResults.filter((r) => r.passed && r.gateway503Retries === 0)
  const failed = allResults.filter((r) => !r.passed)
  const totalTurnsScheduled = allResults.reduce((acc, r) => acc + r.turnsTotal, 0)
  const totalTurnsCompleted = allResults.reduce((acc, r) => acc + r.turnsCompleted, 0)
  const uniqueTasksRun = [...new Set(allResults.map((r) => r.taskId))].sort()
  const uniqueSuitesRun = [...new Set(allResults.map((r) => r.suite))].sort()
  const uniqueCategoriesRun = [...new Set(allResults.map((r) => r.category))].sort()

  const workerDist: Record<string, number> = {}
  const perUserSummary: Record<string, { passed: number; total: number; worker: string; tasks: string[] }> = {}
  const bySuite: Record<string, { passed: number; total: number; passRatePct: number; turnsPassed: number; turnsTotal: number }> = {}
  const byMode: Record<string, { passed: number; total: number }> = {}
  const byDifficulty: Record<string, { passed: number; total: number }> = {}

  for (const r of allResults) {
    if (r.workerNode) workerDist[r.workerNode] = (workerDist[r.workerNode] ?? 0) + 1
    const u = (perUserSummary[r.username] ??= { passed: 0, total: 0, worker: r.workerNode ?? '-', tasks: [] })
    u.total++
    if (r.passed) u.passed++
    if (r.workerNode) u.worker = r.workerNode
    u.tasks.push(r.taskId)

    const s = (bySuite[r.suite] ??= { passed: 0, total: 0, passRatePct: 0, turnsPassed: 0, turnsTotal: 0 })
    s.total++
    s.turnsPassed += r.turnsCompleted
    s.turnsTotal += r.turnsTotal
    if (r.passed) s.passed++

    const m = (byMode[r.execMode] ??= { passed: 0, total: 0 })
    m.total++
    if (r.passed) m.passed++

    const d = (byDifficulty[r.difficulty] ??= { passed: 0, total: 0 })
    d.total++
    if (r.passed) d.passed++
  }
  for (const s of Object.values(bySuite)) {
    s.passRatePct = Math.round((s.passed / Math.max(1, s.total)) * 1000) / 10
  }

  const ttfts = allResults.map((r) => r.ttftMs).filter((v): v is number => v !== null)
  const createMs = allResults.map((r) => r.sessionCreateMs).filter((v) => v > 0)
  const taskMs = allResults.map((r) => r.totalTaskMs).filter((v) => v > 0)
  const baselineSummary = computeBaselineSummary(
    allResults.map((r) => ({
      passed: r.passed,
      failureKind: r.failureKind,
      totalTaskMs: r.totalTaskMs,
      estimatedPureLlmSec: r.estimatedPureLlmSec,
      estimatedIdleSec: r.estimatedIdleSec,
      turnEstimatedIdleSecs: r.turnEstimatedIdleSecs,
    })),
    timeoutPolicy,
  )

  // 5-dimensional sandbox outcome separation aligned with /ops Panel 5 (P1-1 + P2-3):
  //   - `execInfraHealthPct` (`infraHealthPct`): genuine sandbox execution reliability (excludes 429 & queue timeouts)
  //   - `backpressureRatePct`: fraction of admission attempts rejected with HTTP 429 (queue full or pressure) or timed out in queue
  //   - `admissionHealthPct`: end-to-end strict ratio including 429 backpressure and queue timeouts
  const sandboxHealth = computeSandboxHealthDelta(sbxCountersBefore, sbxCountersAfter)

  const summary = {
    generatedAt: new Date().toISOString(),
    dataset: `mock-llm:${mockBefore.profile ?? 'remote'}`,
    catalog: {
      architecture: mockBefore.architecture ?? 'v1',
      version: mockBefore.version ?? 'unknown',
      remoteMockLoadedTotal: mockLoadedTotal,
      remoteMockByCategory: mockByCategory,
      remoteMockByDataset: mockByDataset,
      mockService: mockBefore.service ?? 'mock-llm',
    },
    catalogTotalTasks: mockLoadedTotal,
    config: {
      url: args.url,
      workload: 'mock-llm',
      mockCategories: args.mockCategories || 'all',
      mockDatasets: args.mockDatasets || 'all',
      mockDepthTier: args.mockDepthTier || 'all',
      mockMinIdleSec: args.mockMinIdleSec ?? null,
      mockMaxIdleSec: args.mockMaxIdleSec ?? null,
      mockChainTurns: args.mockChainTurns,
      mockMultiTurnRatio: args.mockMultiTurnRatio ?? 0,
      mockSampleMode: args.mockSampleMode,
      mode: args.mode,
      stressMode: args.stressMode,
      verifySseIntegrity: args.verifySseIntegrity,
      wsReconnectEvery: args.wsReconnectEvery,
      drainRounds: args.drainRounds,
      drainTasks: args.drainTasks,
      users: args.users,
      onlineUsers: isSoak ? soakOnlineUsers : args.users,
      sessionsPerUser: args.sessionsPerUser,
      sessionsMin: soakSessionsMin,
      sessionsMax: soakSessionsMax,
      durationSec: isSoak ? soakDurationSec : null,
      churnMinTasks: isSoak ? soakChurnMin : null,
      churnMaxTasks: isSoak ? soakChurnMax : null,
      tasksPerSession: args.tasksPerSession,
      targetConcurrentSessions,
      seed: args.seed,
      userStaggerMs: args.userStaggerMs,
      sessionStaggerMs: args.sessionStaggerMs,
      thinkMs: args.thinkMs,
      turnThinkMs: args.turnThinkMs,
      refillJitterMs: args.refillJitterMs,
      taskTimeoutMode: timeoutPolicy.mode,
      taskTimeoutMs: args.taskTimeoutMs,
      timeoutMultiplier: timeoutPolicy.multiplier,
      timeoutMinMs: timeoutPolicy.minTimeoutMs,
      timeoutMaxMs: timeoutPolicy.maxTimeoutMs,
      stallTimeoutMs: args.stallTimeoutMs,
      max503Retries: effectiveMax503Retries,
      configuredTokPerSec: mockAfter?.configuredTokPerSec ?? 200,
      configuredTtftMs: mockAfter?.configuredTtftMs ?? 320,
    },
    outcome: {
      totalTasks: allResults.length,
      passedTasks: passed.length,
      firstAttemptPassedTasks: firstAttemptPassed.length,
      failedTasks: failed.length,
      totalTurnsScheduled,
      totalTurnsCompleted,
      passRatePct: Math.round((passed.length / Math.max(1, allResults.length)) * 1000) / 10,
      firstAttemptPassRatePct: Math.round((firstAttemptPassed.length / Math.max(1, allResults.length)) * 1000) / 10,
      passRateVsAchievablePct: baselineSummary.passRateVsAchievablePct,
      theoreticalAchievableTasks: baselineSummary.theoreticalAchievableTasks,
      theoreticalAchievablePct: baselineSummary.theoreticalAchievablePct,
      failureBreakdown: baselineSummary.failureBreakdown,
      gateway503Events: totalGateway503Events,
      tasksRetriedOn503: allResults.filter((r) => r.gateway503Retries > 0).length,
      totalUserRotations,
      distinctUsersParticipated: Object.keys(perUserSummary).length,
      userInitErrors,
      wallTimeSec,
      peakConcurrentSessions,
      steadyStateConcurrencyP50: percentile(steadyStateConcurrencySamples, 50),
      steadyStateConcurrencyP95: percentile(steadyStateConcurrencySamples, 95),
      uniqueTasksSampled: uniqueTasksRun.length,
      uniqueSuitesCovered: uniqueSuitesRun.length,
      uniqueCategoriesCovered: uniqueCategoriesRun.length,
      bySuite,
      byMode,
      byDifficulty,
    },
    sandboxHealth,
    longHorizon: {
      totalTurnsSampled: allTurnSamples.length,
      sseIntegrityChecked: totalSseIntegrityChecked,
      sseIntegrityPassed: totalSseIntegrityPassed,
      sseIntegrityPassPct,
      totalToolErrorsObserved,
      maxInterFrameGapMs: globalMaxInterFrameGapMs,
      wsReconnectsCompleted: totalWsReconnectsCompleted,
      wsReconnectMaxSnapshotMs: maxWsReconnectSnapshotMs,
      mockMaxTurnDepthObserved: mockAfter?.maxTurnDepthObserved ?? 0,
      mockCompactionsBypassed: deltaCompactionsBypassed,
      mockStepRollbacks: deltaStepRollbacks,
      mockRollingGcSteps: deltaRollingGcSteps,
      mockSseBackpressureEvents: deltaBackpressureEvents,
      mockSseBackpressureWaitMs: deltaBackpressureWaitMs,
      turnBuckets,
    },
    baseline: baselineSummary,
    llmMetrics: {
      llmRequests: deltaLlmCalls,
      auxiliaryRequestsBypassed: deltaAuxBypassed,
      compactionsBypassed: deltaCompactionsBypassed,
      toolCallsExecuted: deltaToolCalls,
      jobWaitPollsEmitted: deltaJobWaitPolls,
      sessionChainsTotal: deltaSessionChains,
      undeclaredToolsFiltered: deltaUndeclaredFiltered,
      stepRollbacksTotal: deltaStepRollbacks,
      rollingGcStepsEmitted: deltaRollingGcSteps,
      sseBackpressureEvents: deltaBackpressureEvents,
      sseBackpressureWaitMs: deltaBackpressureWaitMs,
      promptTokens: deltaPromptTokens,
      completionTokens: deltaCompletionTokens,
      avgCompletionTokensPerTask: Math.round(deltaCompletionTokens / Math.max(1, allResults.length)),
      measuredPerStreamTokPerSec: mockAfter?.actualAvgTokPerSec ?? 0,
      aggregateClusterTokPerSec: aggregateTokPerSec,
      peakConcurrentLlmStreams: telemetry.peakMockActiveStreams,
      sessionsAfter: mockAfter?.sessions ?? null,
    },
    latencyMs: {
      loginP50: percentile(loginLatencies, 50),
      loginP95: percentile(loginLatencies, 95),
      sessionCreateP50: percentile(createMs, 50),
      sessionCreateP95: percentile(createMs, 95),
      ttftP50: percentile(ttfts, 50),
      ttftP95: percentile(ttfts, 95),
      taskE2eP50: percentile(taskMs, 50),
      taskE2eP95: percentile(taskMs, 95),
      taskE2eP99: percentile(taskMs, 99),
    },
    clusterPeak: {
      ...telemetry,
      workerDistribution: workerDist,
    },
    timeSeries,
    perUserSummary,
    sampledTasks: uniqueTasksRun.map((id) => {
      const first = allResults.find((r) => r.taskId === id)!
      return {
        id,
        officialId: first.officialId,
        suite: first.suite,
        language: first.language,
        verifierType: first.verifierType,
        execMode: first.execMode,
        category: first.category,
        difficulty: first.difficulty,
        sourceUrl: first.sourceUrl,
        ...(first.estimatedIdleSec !== undefined ? { estimatedIdleSec: first.estimatedIdleSec } : {}),
      }
    }),
    errors: failed.map((f) => `${f.username}[S${f.sessionSlot}]/${f.taskId}: ${f.error ?? 'unknown'}`).slice(0, 20),
  }

  if (args.reportOut) {
    await fsp.writeFile(args.reportOut, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    console.log(`\n[report] Saved detailed JSON report to ${args.reportOut}`)
  }

  console.log('\n=== REALISTIC NATIVE-DSH MULTI-USER SIMULATION SUMMARY ===')
  console.log(
    `Result [mock-llm/${args.mode}]: ${summary.outcome.passedTasks}/${summary.outcome.totalTasks} PASSED (${summary.outcome.passRatePct}%, vsAchievable=${baselineSummary.passRateVsAchievablePct}% of ${baselineSummary.theoreticalAchievableTasks}) | Turns=${totalTurnsCompleted}/${totalTurnsScheduled} | First-Attempt=${summary.outcome.firstAttemptPassedTasks}/${summary.outcome.totalTasks} (${summary.outcome.firstAttemptPassRatePct}%) | 503Backoffs=${summary.outcome.gateway503Events} (${summary.outcome.tasksRetriedOn503} sessions) | Wall=${summary.outcome.wallTimeSec}s | Concurrency p50/p95/Peak=${summary.outcome.steadyStateConcurrencyP50}/${summary.outcome.steadyStateConcurrencyP95}/${summary.outcome.peakConcurrentSessions} (target=${targetConcurrentSessions})${isSoak ? ` | Users=${summary.outcome.distinctUsersParticipated}/${args.users} Rotations=${totalUserRotations}` : ''}`,
  )
  console.log(
    `Sandbox Health (delta): execInfraHealth=${sandboxHealth.execInfraHealthPct}% (execInfraFailed=${sandboxHealth.execInfraFailed}, queueTimeout=${sandboxHealth.timedOut}, rejected429=${sandboxHealth.rejected429} [full=${sandboxHealth.rejectedFull}, pressure=${sandboxHealth.rejectedPressure}], backpressure=${sandboxHealth.backpressureRatePct}%, admissionHealth=${sandboxHealth.admissionHealthPct}%) | commandExitZero=${sandboxHealth.commandExitZeroPct}% (exit0=${sandboxHealth.completed}, exitNonZero=${sandboxHealth.exitedNonZero}, admitted=${sandboxHealth.admitted})`,
  )
  console.log(
    `Baseline & Failure Breakdown: idleSec p50/p95/max=${baselineSummary.baselineIdleSecP50}/${baselineSummary.baselineIdleSecP95}/${baselineSummary.baselineIdleSecMax}s | slowdown(actual/idle) p50/p95=${baselineSummary.slowdownRatioP50}x/${baselineSummary.slowdownRatioP95}x | failures=${JSON.stringify(baselineSummary.failureBreakdown)}`,
  )
  const poolMap = mockByCategory
  const totalPool = mockLoadedTotal
  console.log(
    `Native DSH Trace Coverage: ${summary.outcome.uniqueTasksSampled}/${totalPool} distinct traces across ${summary.outcome.uniqueSuitesCovered} categories | Depth/Turns=${JSON.stringify(byDifficulty)}`,
  )
  console.log('\n| Category | Pass | Total | Pass Rate | Turns | Pool |')
  console.log('|---|---:|---:|---:|---:|---:|')
  for (const [catName, st] of Object.entries(bySuite).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(
      `| ${catName} | ${st.passed} | ${st.total} | ${st.passRatePct}% | ${st.turnsPassed}/${st.turnsTotal} | ${poolMap[catName] ?? 0} |`,
    )
  }
  if (turnBuckets.length > 0 && (args.mode === 'long-horizon' || args.mockChainTurns > 1)) {
    const sseIntegritySummaryLabel = sseIntegrityPassPct !== null ? `${sseIntegrityPassPct}%` : 'N/A'
    console.log(
      `\nLong-Horizon Transport (${args.stressMode}): sseIntegrity=${totalSseIntegrityPassed}/${totalSseIntegrityChecked} (${sseIntegritySummaryLabel}) | maxInterFrameGap=${globalMaxInterFrameGapMs}ms | toolErrors=${totalToolErrorsObserved} | wsReconnects=${totalWsReconnectsCompleted} (maxSnap=${maxWsReconnectSnapshotMs}ms) | compactions=${deltaCompactionsBypassed} | rollbacks=${deltaStepRollbacks} | gcSteps=${deltaRollingGcSteps} | mockBP=${deltaBackpressureEvents} (${deltaBackpressureWaitMs}ms)`,
    )
    console.log('\n| Turn Bucket | Turns | TTFT p50/p95 (ms) | Turn p50/p95 (ms) | Max Gap (ms) | Tool Err % | SSE OK % | Worker RSS (MB) |')
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|')
    for (const b of turnBuckets) {
      const rssCol = b.peakWorkerRssMb !== undefined ? `${b.avgWorkerRssMb}/${b.peakWorkerRssMb}` : '-'
      const sseCol = b.sseIntegrityPassPct !== null ? `${b.sseIntegrityPassPct}%` : '-'
      console.log(
        `| ${b.bucket} | ${b.turns} | ${b.ttftP50Ms}/${b.ttftP95Ms} | ${b.turnP50Ms}/${b.turnP95Ms} | ${b.maxGapMs} | ${b.toolErrorRatePct}% | ${sseCol} | ${rssCol} |`,
      )
    }
  }
  console.log(
    `\nLLM Streaming (200 tok/s cap): per-stream measured=${summary.llmMetrics.measuredPerStreamTokPerSec} tok/s | aggregate cluster=${summary.llmMetrics.aggregateClusterTokPerSec} tok/s | completionTokens=${summary.llmMetrics.completionTokens} (~${summary.llmMetrics.avgCompletionTokensPerTask} tok/session) | llmCalls=${summary.llmMetrics.llmRequests} | auxBypass=${deltaAuxBypassed} (compact=${deltaCompactionsBypassed}) | toolCalls=${summary.llmMetrics.toolCallsExecuted} | jobWaitPolls=${deltaJobWaitPolls} | chains=${deltaSessionChains} | peakStreams=${summary.llmMetrics.peakConcurrentLlmStreams}`,
  )
  console.log(
    `Latencies: login p50/p95=${summary.latencyMs.loginP50}/${summary.latencyMs.loginP95}ms | create p50/p95=${summary.latencyMs.sessionCreateP50}/${summary.latencyMs.sessionCreateP95}ms | TTFT p50/p95=${summary.latencyMs.ttftP50}/${summary.latencyMs.ttftP95}ms | E2E p50/p95/p99=${summary.latencyMs.taskE2eP50}/${summary.latencyMs.taskE2eP95}/${summary.latencyMs.taskE2eP99}ms`,
  )
  console.log(
    `Cluster Peak: AppVM=${telemetry.peakAppHostCpuPct}%/${telemetry.peakAppHostMemPct}% | SandboxVM=${telemetry.peakSandboxHostCpuPct}%/${telemetry.peakSandboxHostMemPct}% | ProtectedTier(GW Cpu=${telemetry.peakGatewayContainerCpuPct}%/${telemetry.peakGatewayContainerCpuCores}c EL99=${telemetry.peakGatewayElP99Ms}ms RSS=${telemetry.peakGatewayRssMb}MB; CP Cpu=${telemetry.peakControlPlaneContainerCpuPct}% EL99=${telemetry.peakControlPlaneElP99Ms}ms) | WorkerRSS=${telemetry.peakWorkerRssMb}MB/total=${telemetry.peakWorkerRssTotalMb}MB (${JSON.stringify(telemetry.workerRssByNode)}) | WorkerEL99=${telemetry.peakEventLoopP99Ms}ms | ActiveTurns=${telemetry.peakActiveTurns} | SandboxRSS=${telemetry.peakSandboxRssMb}MB | WS=${telemetry.peakActiveWs} | SbxRun=${telemetry.peakRunningSandboxes} Q=${telemetry.peakQueuedSandboxes} | Workers=${JSON.stringify(workerDist)}`,
  )
  const formatPoolLine = (
    label: string,
    p: ReturnType<typeof emptyPoolTotal>,
    peakRun: number,
    peakQ: number,
    w95: number,
  ): string =>
    `${label}(nodes=${p.nodes}, cap=${p.capacity}, peakRun=${peakRun}, peakQ=${peakQ}, w95=${w95}ms, admitted=${p.admitted}, ok=${p.completed}, exitNZ=${p.exitedNonZero}, execInfraErr=${p.execInfraFailed}, queued=${p.queuedTotal}, to=${p.timedOut}, full=${p.rejectedFull}, pressure=${p.rejectedPressure})`
  const tierSummaryParts: string[] = []
  const reportUnifiedPool =
    telemetry.seenUnifiedPool ||
    telemetry.sandboxPoolTotals.unified.nodes > 0 ||
    telemetry.sandboxPoolTotals.unified.admitted > 0 ||
    telemetry.peakUnifiedRunning > 0
  if (reportUnifiedPool) {
    tierSummaryParts.push(
      formatPoolLine(
        'UNIFIED',
        telemetry.sandboxPoolTotals.unified,
        telemetry.peakUnifiedRunning,
        telemetry.peakUnifiedQueued,
        telemetry.peakUnifiedQueueWaitP95Ms,
      ),
    )
    const clsParts = (['fast', 'batch', 'background'] as const).map((cls) => {
      const c = telemetry.sandboxExecClassTotals[cls]
      return `${cls}(cap=${c.capacity}, peakRun=${c.peakRunning}, peakQ=${c.peakQueued}, w95=${c.peakQueueWaitP95Ms}ms, admitted=${c.admitted}, to=${c.timedOut}, full=${c.rejectedFull})`
    })
    tierSummaryParts.push(`CLASSES[${clsParts.join('; ')}]`)
    if (telemetry.sandboxPoolTotals.light.nodes > 0) {
      tierSummaryParts.push(
        formatPoolLine(
          'LIGHT',
          telemetry.sandboxPoolTotals.light,
          telemetry.peakLightRunning,
          telemetry.peakLightQueued,
          telemetry.peakLightQueueWaitP95Ms,
        ),
      )
    }
    if (telemetry.sandboxPoolTotals.heavy.nodes > 0) {
      tierSummaryParts.push(
        formatPoolLine(
          'HEAVY',
          telemetry.sandboxPoolTotals.heavy,
          telemetry.peakHeavyRunning,
          telemetry.peakHeavyQueued,
          telemetry.peakHeavyQueueWaitP95Ms,
        ),
      )
    }
  } else {
    tierSummaryParts.push(
      formatPoolLine(
        'LIGHT',
        telemetry.sandboxPoolTotals.light,
        telemetry.peakLightRunning,
        telemetry.peakLightQueued,
        telemetry.peakLightQueueWaitP95Ms,
      ),
      formatPoolLine(
        'HEAVY',
        telemetry.sandboxPoolTotals.heavy,
        telemetry.peakHeavyRunning,
        telemetry.peakHeavyQueued,
        telemetry.peakHeavyQueueWaitP95Ms,
      ),
    )
  }
  console.log(`Sandbox Tiers: ${tierSummaryParts.join(' | ')}`)
  const sortedUsers = Object.entries(perUserSummary).sort(([a], [b]) => a.localeCompare(b))
  const displayUsers = sortedUsers.length > 60 ? sortedUsers.slice(0, 40) : sortedUsers
  console.log(
    `\n| User | Worker | Pass | Sampled Tasks |${sortedUsers.length > 60 ? ` (showing 40 of ${sortedUsers.length} users)` : ''}`,
  )
  console.log('|---|---|---:|---|')
  for (const [uname, info] of displayUsers) {
    const taskPreview =
      info.tasks.length > 6 ? `${info.tasks.slice(0, 6).join(', ')} ... (+${info.tasks.length - 6})` : info.tasks.join(', ')
    console.log(`| ${uname} | ${info.worker} | ${info.passed}/${info.total} | ${taskPreview} |`)
  }
  if (summary.errors.length > 0) {
    console.log('\nErrors:')
    for (const e of summary.errors) console.log(`  - ${e}`)
  }

  if (summary.outcome.failedTasks > 0 || userInitErrors.length > 0) {
    process.exitCode = 1
  }
}

void main().catch((err) => {
  console.error('[sim] Fatal error:', err)
  process.exit(1)
})
