#!/usr/bin/env node
/**
 * Realistic Multi-User × Multi-Session Multi-Benchmark Live Simulator for `dsh-server` v2.
 *
 * Emulates realistic multi-user coding & terminal workflows backed by the Unified
 * 8-Benchmark Official Catalog (2,770 official tasks; 960 verified-native executable
 * tasks across 7 runnable suites: Alibaba Terminal-Bench Pro, Harbor Terminal-Bench 3.0 & 2.0,
 * EvalPlus HumanEval+ & MBPP+, Aider Polyglot Python+JS, BigCodeBench; + 1,819 heavy-sandbox
 * tasks indexed incl. SWE-bench Verified) and a 200 tokens/sec streaming reasoning+tool-calling Mock LLM:
 *
 *   - N real users (`user0..user9`), each logging in ONCE (reusing their own cookie)
 *   - Each user opens K concurrent parallel sessions (default: 10 users × 3 sessions = 30 active sessions)
 *   - Staggered human-like user arrival & session launch jitter + inter-task think time
 *   - Stratified balanced sampling across selected suites (`--suite=all` or comma-separated suites)
 *   - Real full-duplex WebSocket `/api/remote.mux` (`session/follow` + `assistantStream: true`)
 *   - Real `write`/`grep`/`bash` (`git`, `python3`, `pytest`, `node`) execution in isolated `bwrap` sandboxes
 *   - Strict 200 tokens/sec LLM streaming verification + golden output assertion + live `/api/ops/*` telemetry
 *   - Non-destructive: automatically restores modified test quotas and deletes temporary mock key on exit
 *
 * Usage:
 *   npx tsx benchmarks/cluster-e2e-load.ts \
 *     --url=http://gateway:3080 \
 *     --ops-url=http://control-plane:3090 \
 *     --mock-url=http://mock-llm:4900/v1 \
 *     --admin-user=admin --admin-pass=ding1032 \
 *     --user-prefix=user --user-pass=ding1032 \
 *     --users=10 --sessions-per-user=3 --tasks-per-session=2 \
 *     --suite=all \
 *     --user-stagger-ms=4000 --session-stagger-ms=1500 --think-ms=1800 \
 *     --seed=20261230 --cleanup
 */

import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import {
  TBENCH_TRAJECTORIES,
  UNIFIED_MANIFEST,
  VERIFIED_SUITE_COUNTS,
  type TrajectoryDefinition,
} from './tbench-trajectories.ts'
import {
  REALISTIC_BY_CATEGORY,
  REALISTIC_WORKLOADS,
  sampleRealisticWorkload,
  type RealisticCategory,
  type RealisticWorkloadDefinition,
} from './realistic-workloads.ts'

interface CliArgs {
  url: string
  opsUrl: string
  mockUrl: string
  mockModel: string
  adminUser: string
  adminPass: string
  userPrefix: string
  userPass: string
  users: number
  sessionsPerUser: number
  tasksPerSession: number
  mode: 'fixed' | 'drain-pool'
  workload: 'catalog' | 'realistic' | 'mock-llm'
  realisticCategory: 'all' | RealisticCategory
  mockCategories: string
  mockDatasets: string
  mockSampleMode: 'weighted' | 'drain-all'
  turnThinkMs: number
  drainRounds: number
  drainTasks?: number
  refillJitterMs: number
  max503Retries?: number
  userStaggerMs: number
  sessionStaggerMs: number
  thinkMs: number
  taskTimeoutMs: number
  seed: number
  suite: string
  execFilter: 'all' | 'live-exec' | 'script-verify'
  cleanup: boolean
  reportOut?: string
}

function parseArgs(): CliArgs {
  let explicitTimeout = false
  let explicitMockModel = Boolean(process.env.DSH_MOCK_LLM_MODEL)
  const args: CliArgs & { explicitMockModel?: boolean } = {
    url: process.env.BENCH_GATEWAY_URL ?? 'http://127.0.0.1:3080',
    opsUrl: process.env.BENCH_OPS_URL ?? 'http://127.0.0.1:3090',
    mockUrl: process.env.BENCH_MOCK_LLM_URL ?? 'http://mock-llm:4900/v1',
    mockModel: process.env.DSH_MOCK_LLM_MODEL ?? 'tbench-replay-v1',
    adminUser: process.env.BENCH_ADMIN_USER ?? 'admin',
    adminPass: process.env.BENCH_ADMIN_PASS ?? 'ding1032',
    userPrefix: process.env.BENCH_USER_PREFIX ?? 'user',
    userPass: process.env.BENCH_USER_PASS ?? 'ding1032',
    users: 10,
    sessionsPerUser: 3,
    tasksPerSession: 1,
    mode: 'fixed',
    workload: 'catalog',
    realisticCategory: 'all',
    mockCategories: '',
    mockDatasets: '',
    mockSampleMode: 'weighted',
    turnThinkMs: 3_500,
    drainRounds: 1,
    drainTasks: undefined,
    refillJitterMs: 800,
    max503Retries: undefined,
    userStaggerMs: 4_000,
    sessionStaggerMs: 1_500,
    thinkMs: 1_800,
    taskTimeoutMs: 120_000,
    seed: 20261230,
    suite: 'all',
    execFilter: 'all',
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
    const eq = raw.indexOf('=')
    if (eq === -1) continue
    const k = raw.slice(0, eq)
    const v = raw.slice(eq + 1)
    if (k === '--url') args.url = v.replace(/\/+$/, '')
    else if (k === '--ops-url') args.opsUrl = v.replace(/\/+$/, '')
    else if (k === '--mock-url') args.mockUrl = v.replace(/\/+$/, '')
    else if (k === '--mock-model') {
      explicitMockModel = true
      args.mockModel = v
    } else if (k === '--admin-user') args.adminUser = v
    else if (k === '--admin-pass') args.adminPass = v
    else if (k === '--user-prefix') args.userPrefix = v
    else if (k === '--user-pass') args.userPass = v
    else if (k === '--users') args.users = Math.max(1, Number(v) || 10)
    else if (k === '--sessions-per-user') args.sessionsPerUser = Math.max(1, Number(v) || 3)
    else if (k === '--tasks-per-session') args.tasksPerSession = Math.max(1, Number(v) || 1)
    else if (k === '--mode' && (v === 'fixed' || v === 'drain-pool')) args.mode = v
    else if (k === '--workload' && (v === 'catalog' || v === 'realistic' || v === 'mock-llm')) args.workload = v
    else if (k === '--mock-categories') args.mockCategories = v.trim()
    else if (k === '--mock-datasets') args.mockDatasets = v.trim()
    else if (k === '--mock-sample-mode' && (v === 'weighted' || v === 'drain-all')) args.mockSampleMode = v
    else if (
      k === '--realistic-category' &&
      (v === 'all' ||
        v === 'frontend-html' ||
        v === 'terminal-multistep' ||
        v === 'repo-debug-loop' ||
        v === 'data-analytics' ||
        v === 'coding-multiturn')
    ) {
      args.realisticCategory = v
    } else if (k === '--turn-think-ms') args.turnThinkMs = Math.max(0, Number(v) || 0)
    else if (k === '--drain-rounds') args.drainRounds = Math.max(1, Number(v) || 1)
    else if (k === '--drain-tasks') args.drainTasks = Math.max(1, Number(v) || 1)
    else if (k === '--refill-jitter-ms') args.refillJitterMs = Math.max(0, Number(v) || 0)
    else if (k === '--max-503-retries') args.max503Retries = Math.max(0, Number(v) || 0)
    else if (k === '--user-stagger-ms' || k === '--ramp-ms') args.userStaggerMs = Math.max(0, Number(v) || 0)
    else if (k === '--session-stagger-ms' || k === '--slot-ramp-ms') args.sessionStaggerMs = Math.max(0, Number(v) || 0)
    else if (k === '--think-ms') args.thinkMs = Math.max(0, Number(v) || 0)
    else if (k === '--timeout-ms') {
      explicitTimeout = true
      args.taskTimeoutMs = Math.max(15_000, Number(v) || 120_000)
    } else if (k === '--seed') args.seed = v === 'random' ? Date.now() : Number(v) || 20261230
    else if (k === '--suite') args.suite = v.trim() || 'all'
    else if (k === '--exec-filter' && (v === 'all' || v === 'live-exec' || v === 'script-verify')) args.execFilter = v
    else if (k === '--report-out') args.reportOut = v
  }
  args.explicitMockModel = explicitMockModel
  if (args.workload === 'mock-llm' && !explicitMockModel) {
    args.mockModel = 'mock-llm-v1'
  }
  if ((args.workload === 'realistic' || args.workload === 'mock-llm') && !explicitTimeout) {
    args.taskTimeoutMs = 180_000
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

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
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
  toolCallsObserved: number
  streamFramesObserved: number
  gateway503Retries: number
  turnsCompleted: number
  turnsTotal: number
  passed: boolean
  verifiedMarker: boolean
  error?: string
}

async function runSingleSessionTask(opts: {
  gatewayUrl: string
  username: string
  token: string
  workspaceId: string
  sessionSlot: number
  taskIndex: number
  trajectory: TrajectoryDefinition
  mockModel: string
  timeoutMs: number
  max503Retries: number
  rng: () => number
  onSessionActiveDelta: (delta: 1 | -1) => void
  onBackoffDelta?: (delta: 1 | -1) => void
  onGateway503?: () => void
}): Promise<SessionTaskResult> {
  const runId = crypto.randomBytes(4).toString('hex')
  const tStart = performance.now()
  let workerNode: string | null = null
  let sessionCreateMs = 0
  let wsReadyMs = 0
  let ttftMs: number | null = null
  let toolCallsObserved = 0
  let streamFramesObserved = 0
  let gateway503Retries = 0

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

  opts.onSessionActiveDelta(1)
  try {
    // 1. Create a fresh session inside the user's workspace (honoring Gateway 503 Retry-After backoff in drain-pool mode)
    let createRes!: Awaited<ReturnType<typeof callDshRpc>>
    for (let attempt = 0; attempt <= opts.max503Retries; attempt++) {
      const tCreate = performance.now()
      createRes = await callDshRpc(opts.gatewayUrl, opts.token, 'session/create', {
        request: { workspaceId: opts.workspaceId, agentPreset: 'standard' },
      })
      sessionCreateMs = performance.now() - tCreate
      if (createRes.status !== 503 || attempt >= opts.max503Retries) break
      gateway503Retries++
      opts.onGateway503?.()
      await sleepBackoff503(createRes.retryAfterSec)
    }
    if (!createRes.ok) throw new Error(`session/create failed: ${JSON.stringify(createRes.error)}`)
    const sessionId =
      (createRes.value as { sessionId?: string; session?: { id?: string } })?.sessionId ??
      (createRes.value as { session?: { id?: string } })?.session?.id
    if (!sessionId) throw new Error('Missing sessionId from session/create')
    workerNode = createRes.workerNode ?? workerNode

    // 2. Select Mock LLM (`openai-compatible` / `tbench-replay-v1`)
    const selRes = await callDshRpc(opts.gatewayUrl, opts.token, 'session/selectModel', {
      request: { sessionId, provider: 'openai-compatible', model: opts.mockModel },
    })
    if (!selRes.ok) throw new Error(`session/selectModel failed: ${JSON.stringify(selRes.error)}`)

    // 3. Open real WebSocket `/api/remote.mux` for this session
    const wsBase = opts.gatewayUrl.replace(/^http/i, 'ws')
    const wsUrl = `${wsBase}/api/remote.mux?dsh_session=${encodeURIComponent(opts.token)}`
    const expectedMarker = opts.trajectory.expectedMarker(runId)

    const wsOutcome = await new Promise<{ verifiedMarker: boolean; error?: string }>((resolve) => {
      const ws = new WebSocket(wsUrl)
      const tWs = performance.now()
      let promptSentAt = 0
      let settled = false
      let snapshotSeen = false
      let sawRunning = false
      let observedText = ''
      let sawErrorEvent: string | undefined

      let timer: NodeJS.Timeout | undefined
      const resetTimer = () => {
        if (settled) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          finish({
            verifiedMarker: observedText.includes(expectedMarker) && observedText.includes('VERIFIED_PASS'),
            error: `Timeout after ${opts.timeoutMs}ms (frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
          })
        }, opts.timeoutMs)
        timer.unref()
      }
      const finish = (res: { verifiedMarker: boolean; error?: string }) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolve(res)
      }
      resetTimer()

      ws.addEventListener('open', () => {
        ws.send(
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
        ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'state-1',
            endpoint: 'session/observeState',
            payload: { args: { request: { sessionId } } },
          }),
        )
      })

      ws.addEventListener('error', (ev) => {
        const detail =
          (ev as { message?: string; error?: { message?: string } })?.message ??
          (ev as { error?: { message?: string } })?.error?.message ??
          ''
        finish({ verifiedMarker: false, error: `WebSocket error${detail ? `: ${detail}` : ''}` })
      })

      ws.addEventListener('close', (ev) => {
        if (!settled) {
          finish({
            verifiedMarker: observedText.includes(expectedMarker) && observedText.includes('VERIFIED_PASS'),
            error: `WebSocket closed early (code=${ev.code}, snapshot=${snapshotSeen}, frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
          })
        }
      })

      ws.addEventListener('message', (ev) => {
        let msg: { type?: string; streamId?: string; value?: unknown; error?: { code?: string; message?: string } }
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg
        } catch {
          return
        }
        if (msg.type === 'error') {
          finish({
            verifiedMarker: false,
            error: `WS stream error (${msg.streamId}): ${msg.error?.code ?? ''} ${msg.error?.message ?? ''}`,
          })
          return
        }
        if (msg.type !== 'item') return
        streamFramesObserved++

        if (msg.streamId === 'state-1') {
          const st = msg.value as { running?: boolean } | undefined
          if (st?.running) sawRunning = true
          if (sawRunning && st && st.running === false) {
            const ok = observedText.includes(expectedMarker) && observedText.includes('VERIFIED_PASS')
            const failMatch = /VERIFIED_FAIL[^\n"]{0,240}/.exec(observedText)
            finish({
              verifiedMarker: ok,
              error: ok
                ? undefined
                : failMatch?.[0] ?? sawErrorEvent ?? `Turn finished without golden marker ${expectedMarker}`,
            })
          }
          return
        }

        const val = msg.value as Record<string, unknown> | undefined
        if (!val) return

        // On initial snapshot (`activate: true`), session is guaranteed live: set `workspace-auto` and submit prompt
        if (val.type === 'snapshot' && !snapshotSeen) {
          snapshotSeen = true
          wsReadyMs = performance.now() - tWs
          void (async () => {
            try {
              const permRes = await callDshRpc(opts.gatewayUrl, opts.token, 'permissionPresets/set', {
                request: { sessionId, preset: 'workspace-auto' },
              })
              if (settled) return
              if (!permRes.ok) {
                finish({
                  verifiedMarker: false,
                  error: `permissionPresets/set failed: ${JSON.stringify(permRes.error)}`,
                })
                return
              }
              const promptText = opts.trajectory.buildPrompt(runId, opts.username)
              let pRes!: Awaited<ReturnType<typeof callDshRpc>>
              for (let attempt = 0; attempt <= opts.max503Retries; attempt++) {
                if (settled) return
                promptSentAt = performance.now()
                pRes = await callDshRpc(opts.gatewayUrl, opts.token, 'session/prompt', {
                  request: {
                    requestId: crypto.randomUUID(),
                    sessionId,
                    mode: 'queue',
                    content: [{ type: 'text', text: promptText }],
                  },
                })
                if (settled) return
                if (pRes.status !== 503 || attempt >= opts.max503Retries) break
                gateway503Retries++
                opts.onGateway503?.()
                resetTimer()
                await sleepBackoff503(pRes.retryAfterSec)
              }
              if (settled) return
              if (pRes.ok) {
                resetTimer()
              } else {
                finish({
                  verifiedMarker: false,
                  error: `session/prompt rejected: ${pRes.error?.code ?? ''} ${pRes.error?.message ?? ''}`,
                })
              }
            } catch (err) {
              finish({
                verifiedMarker: false,
                error: err instanceof Error ? err.message : String(err),
              })
            }
          })()
          return
        }

        if (val.type === 'assistant-stream') {
          if (ttftMs === null && promptSentAt > 0) {
            ttftMs = performance.now() - promptSentAt
          }
          const frame = val.frame as Record<string, unknown> | undefined
          if (frame) observedText += '\n' + JSON.stringify(frame)
          return
        }

        const evObj = (val.event ?? val) as Record<string, unknown>
        const evType = String(evObj.type ?? '')
        if (evType.includes('tool') && (evType.includes('call') || evType.includes('start'))) {
          toolCallsObserved++
        }
        if (evType.includes('error') || evType.includes('fail')) {
          sawErrorEvent = JSON.stringify(evObj).slice(0, 240)
        }
        observedText += '\n' + JSON.stringify(evObj)
        if (observedText.includes('VERIFIED_PASS') && observedText.includes(expectedMarker)) {
          if (evType.includes('turn/end') || evType.includes('turn/complete') || evType === 'assistant') {
            finish({ verifiedMarker: true })
          }
        }
      })
    })

    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.trajectory.id,
      officialId: opts.trajectory.officialId,
      suite: opts.trajectory.suite,
      language: opts.trajectory.language,
      verifierType: opts.trajectory.verifierType,
      sourceUrl: opts.trajectory.sourceUrl,
      category: opts.trajectory.category,
      difficulty: opts.trajectory.difficulty,
      execMode: opts.trajectory.execMode,
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      gateway503Retries,
      turnsCompleted: wsOutcome.verifiedMarker && !wsOutcome.error ? 1 : 0,
      turnsTotal: 1,
      passed: wsOutcome.verifiedMarker && !wsOutcome.error,
      verifiedMarker: wsOutcome.verifiedMarker,
      error: wsOutcome.error,
    }
  } catch (err) {
    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.trajectory.id,
      officialId: opts.trajectory.officialId,
      suite: opts.trajectory.suite,
      language: opts.trajectory.language,
      verifierType: opts.trajectory.verifierType,
      sourceUrl: opts.trajectory.sourceUrl,
      category: opts.trajectory.category,
      difficulty: opts.trajectory.difficulty,
      execMode: opts.trajectory.execMode,
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      gateway503Retries,
      turnsCompleted: 0,
      turnsTotal: 1,
      passed: false,
      verifiedMarker: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    opts.onSessionActiveDelta(-1)
  }
}

/**
 * Executes a realistic multi-turn session ("真实用户做事") inside ONE persistent DSH session
 * & ONE WebSocket `/api/remote.mux`, sequentially running 2-3 user follow-up prompts separated
 * by human think time (`turnThinkMs`), accumulating real multi-turn context in Worker RAM and
 * PostgreSQL `session_events`, and verifying golden markers on EVERY turn.
 */
interface MultiTurnWorkloadAdapter {
  readonly id: string
  readonly officialId?: string
  readonly datasetId?: string
  readonly category: string
  readonly title: string
  readonly language: string
  readonly sourceUrl?: string
  readonly turns: ReadonlyArray<{
    readonly turnIndex: number
    readonly title: string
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
  timeoutMs: number
  turnThinkMs: number
  max503Retries: number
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
  let streamFramesObserved = 0
  let gateway503Retries = 0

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

    // 2. Bind Mock LLM (`openai-compatible` / `tbench-replay-v1`)
    const selRes = await rpcWith503Retry('session/selectModel', {
      request: { sessionId, provider: 'openai-compatible', model: opts.mockModel },
    })
    if (!selRes.ok) throw new Error(`session/selectModel failed: ${JSON.stringify(selRes.error)}`)

    // 3. Open ONE persistent WebSocket `/api/remote.mux` and wait for initial snapshot
    const wsBase = opts.gatewayUrl.replace(/^http/i, 'ws')
    const wsUrl = `${wsBase}/api/remote.mux?dsh_session=${encodeURIComponent(opts.token)}`
    const tWs = performance.now()
    ws = new WebSocket(wsUrl)

    let wsFatalError: string | null = null
    let snapshotSeen = false
    let resolveReady: ((err?: string) => void) | null = null

    interface ActiveTurnState {
      expectedMarker: string
      promptSentAt: number
      sawRunning: boolean
      observedText: string
      sawErrorEvent?: string
      settled: boolean
      resolve: (outcome: { passed: boolean; error?: string }) => void
    }
    let activeTurn: ActiveTurnState | null = null

    const settleActiveTurn = (outcome: { passed: boolean; error?: string }) => {
      if (!activeTurn || activeTurn.settled) return
      activeTurn.settled = true
      if (turnTimer) {
        clearTimeout(turnTimer)
        turnTimer = undefined
      }
      if (graceTimer) {
        clearTimeout(graceTimer)
        graceTimer = undefined
      }
      const fn = activeTurn.resolve
      activeTurn = null
      fn(outcome)
    }

    const failConnection = (reason: string) => {
      wsFatalError = wsFatalError ?? reason
      if (resolveReady) {
        const fn = resolveReady
        resolveReady = null
        fn(reason)
      }
      settleActiveTurn({ passed: false, error: reason })
    }

    ws.addEventListener('open', () => {
      ws?.send(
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
      ws?.send(
        JSON.stringify({
          type: 'open',
          streamId: 'state-1',
          endpoint: 'session/observeState',
          payload: { args: { request: { sessionId } } },
        }),
      )
    })

    ws.addEventListener('error', (ev) => {
      const detail =
        (ev as { message?: string; error?: { message?: string } })?.message ??
        (ev as { error?: { message?: string } })?.error?.message ??
        ''
      failConnection(`WebSocket error${detail ? `: ${detail}` : ''}`)
    })

    ws.addEventListener('close', (ev) => {
      failConnection(
        `WebSocket closed early (code=${ev.code}, snapshot=${snapshotSeen}, turns=${turnsCompleted}/${turnsTotal}, frames=${streamFramesObserved})`,
      )
    })

    ws.addEventListener('message', (ev) => {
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
        const st = msg.value as { running?: boolean } | undefined
        if (!activeTurn || activeTurn.settled) return
        if (st?.running) activeTurn.sawRunning = true
        if (activeTurn.sawRunning && st && st.running === false) {
          const turnRef = activeTurn
          const hasPass =
            turnRef.observedText.includes(turnRef.expectedMarker) && turnRef.observedText.includes('VERIFIED_PASS')
          if (hasPass) {
            settleActiveTurn({ passed: true })
          } else if (!graceTimer) {
            // Allow final follow-1 assistant frame up to 1.5s if state-1 arrived slightly first
            graceTimer = setTimeout(() => {
              graceTimer = undefined
              if (!activeTurn || activeTurn !== turnRef || turnRef.settled) return
              const okNow =
                turnRef.observedText.includes(turnRef.expectedMarker) && turnRef.observedText.includes('VERIFIED_PASS')
              const failMatch = /VERIFIED_FAIL[^\n"]{0,240}/.exec(turnRef.observedText)
              settleActiveTurn({
                passed: okNow,
                error: okNow
                  ? undefined
                  : failMatch?.[0] ??
                    turnRef.sawErrorEvent ??
                    `Turn finished without golden marker ${turnRef.expectedMarker}`,
              })
            }, 1_500)
            graceTimer.unref()
          }
        }
        return
      }

      const val = msg.value as Record<string, unknown> | undefined
      if (!val) return

      if (val.type === 'snapshot' && !snapshotSeen) {
        snapshotSeen = true
        wsReadyMs = performance.now() - tWs
        if (resolveReady) {
          const fn = resolveReady
          resolveReady = null
          fn(undefined)
        }
        return
      }

      if (!activeTurn || activeTurn.settled) return

      if (val.type === 'assistant-stream') {
        if (ttftMs === null && activeTurn.promptSentAt > 0) {
          ttftMs = performance.now() - activeTurn.promptSentAt
        }
        const frame = val.frame as Record<string, unknown> | undefined
        if (frame) {
          activeTurn.observedText += '\n' + JSON.stringify(frame)
          if (
            graceTimer &&
            activeTurn.observedText.includes(activeTurn.expectedMarker) &&
            activeTurn.observedText.includes('VERIFIED_PASS')
          ) {
            settleActiveTurn({ passed: true })
          }
        }
        return
      }

      const evObj = (val.event ?? val) as Record<string, unknown>
      const evType = String(evObj.type ?? '')
      if (evType.includes('tool') && (evType.includes('call') || evType.includes('start'))) {
        toolCallsObserved++
      }
      if (evType.includes('error') || evType.includes('fail')) {
        activeTurn.sawErrorEvent = JSON.stringify(evObj).slice(0, 240)
      }
      activeTurn.observedText += '\n' + JSON.stringify(evObj)
      if (
        graceTimer &&
        activeTurn.observedText.includes(activeTurn.expectedMarker) &&
        activeTurn.observedText.includes('VERIFIED_PASS')
      ) {
        settleActiveTurn({ passed: true })
      }
    })

    const readyErr = await new Promise<string | undefined>((resolve) => {
      if (snapshotSeen) {
        resolve(undefined)
        return
      }
      if (wsFatalError) {
        resolve(wsFatalError)
        return
      }
      resolveReady = resolve
      connectTimer = setTimeout(() => {
        connectTimer = undefined
        if (resolveReady) {
          const fn = resolveReady
          resolveReady = null
          fn(`WebSocket snapshot timeout after ${opts.timeoutMs}ms`)
        }
      }, opts.timeoutMs)
      connectTimer.unref()
    })
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = undefined
    }
    if (readyErr) throw new Error(readyErr)

    // 4. Enable `workspace-auto` once for this persistent session
    const permRes = await rpcWith503Retry('permissionPresets/set', {
      request: { sessionId, preset: 'workspace-auto' },
    })
    if (!permRes.ok) throw new Error(`permissionPresets/set failed: ${JSON.stringify(permRes.error)}`)

    // 5. Run all user turns sequentially inside the SAME session, separated by realistic human Think Time
    let lastError: string | undefined
    for (let turnIdx = 0; turnIdx < turnsTotal; turnIdx++) {
      if (wsFatalError) {
        lastError = `Turn ${turnIdx + 1}/${turnsTotal}: ${wsFatalError}`
        break
      }
      if (turnIdx > 0 && opts.turnThinkMs > 0) {
        await sleep(Math.round(opts.turnThinkMs * (0.5 + opts.rng())))
        if (wsFatalError) {
          lastError = `Turn ${turnIdx + 1}/${turnsTotal} (during think time): ${wsFatalError}`
          break
        }
      }

      const turn = opts.workload.turns[turnIdx]!
      const expectedMarker = turn.expectedMarker(runId)

      const turnOutcome = await new Promise<{ passed: boolean; error?: string }>((resolve) => {
        const turnState: ActiveTurnState = {
          expectedMarker,
          promptSentAt: 0,
          sawRunning: false,
          observedText: '',
          settled: false,
          resolve,
        }
        activeTurn = turnState

        const armTurnTimer = () => {
          if (turnState.settled) return
          if (turnTimer) clearTimeout(turnTimer)
          turnTimer = setTimeout(() => {
            turnTimer = undefined
            const ok =
              turnState.observedText.includes(expectedMarker) && turnState.observedText.includes('VERIFIED_PASS')
            settleActiveTurn({
              passed: ok,
              error: ok
                ? undefined
                : `Turn ${turnIdx + 1}/${turnsTotal} timeout after ${opts.timeoutMs}ms (frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
            })
          }, opts.timeoutMs)
          turnTimer.unref()
        }
        armTurnTimer()

        void (async () => {
          try {
            const promptText = turn.buildPrompt(runId, opts.username)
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
                onRetry: () => armTurnTimer(),
                shouldAbort: () => turnState.settled || Boolean(wsFatalError),
              },
            )
            if (turnState.settled) return
            if (pRes.ok) {
              armTurnTimer()
            } else {
              settleActiveTurn({
                passed: false,
                error: `session/prompt rejected: ${pRes.error?.code ?? ''} ${pRes.error?.message ?? ''}`,
              })
            }
          } catch (err) {
            settleActiveTurn({
              passed: false,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        })()
      })

      if (!turnOutcome.passed) {
        lastError = `Turn ${turnIdx + 1}/${turnsTotal} (${turn.title}): ${turnOutcome.error ?? 'failed'}`
        break
      }
      turnsCompleted++
    }

    const allPassed = turnsCompleted === turnsTotal && !lastError
    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.workload.id,
      officialId: opts.workload.officialId ?? opts.workload.id,
      suite: opts.workload.category,
      language: opts.workload.language,
      verifierType: opts.workload.datasetId ? `mock-llm:${opts.workload.datasetId}` : 'multi-turn-realistic',
      sourceUrl: opts.workload.sourceUrl ?? 'local://realistic-workloads',
      category: opts.workload.category,
      difficulty: `${turnsTotal}-turn`,
      execMode: 'live-exec',
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      gateway503Retries,
      turnsCompleted,
      turnsTotal,
      passed: allPassed,
      verifiedMarker: allPassed,
      error: lastError,
    }
  } catch (err) {
    return {
      username: opts.username,
      sessionSlot: opts.sessionSlot,
      taskIndex: opts.taskIndex,
      taskId: opts.workload.id,
      officialId: opts.workload.officialId ?? opts.workload.id,
      suite: opts.workload.category,
      language: opts.workload.language,
      verifierType: opts.workload.datasetId ? `mock-llm:${opts.workload.datasetId}` : 'multi-turn-realistic',
      sourceUrl: opts.workload.sourceUrl ?? 'local://realistic-workloads',
      category: opts.workload.category,
      difficulty: `${turnsTotal}-turn`,
      execMode: 'live-exec',
      runId,
      workerNode,
      sessionCreateMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      gateway503Retries,
      turnsCompleted,
      turnsTotal,
      passed: false,
      verifiedMarker: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearAllTimers()
    if (ws) {
      try {
        ws.close()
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
  model?: string
  profile?: string
  dataset?: string
  loadedScenariosTotal?: number
  scenariosByCategory?: Record<string, number>
  scenariosByDataset?: Record<string, number>
  repoUrl?: string
  commitSha?: string
  totalOfficialTasks?: number
  verifiedNativeTasks?: number
  heavySandboxTasks?: number
  verifiedBySuite?: Record<string, number>
  catalogTotalTasks?: number
  realisticWorkloadsCount?: number
  realisticByCategory?: Record<string, number>
  liveExecTasks?: number
  configuredTtftMs?: number
  configuredTokPerSec?: number
  actualAvgTokPerSec?: number
  pacedStreamsCompleted?: number
  requestsTotal?: number
  activeStreams?: number
  peakActiveStreams?: number
  totalPromptTokens?: number
  totalCompletionTokens?: number
  totalPacedTokens?: number
  toolCallsEmitted?: number
  verifiedPassCount?: number
  verifiedFailCount?: number
  uniqueTasksExecuted?: number
  uniqueScenariosExecuted?: number
  uniqueSuitesExecuted?: string[]
  uniqueCategoriesExecuted?: string[]
}

interface RemoteSampledPlan {
  id: string
  officialId: string
  datasetId: string
  category: string
  domain: string
  title: string
  language: string
  difficulty: string
  sourceUrl: string
  runId: string
  turns: Array<{
    turnIndex: number
    title: string
    prompt: string
    expectedMarker: string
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
}): Promise<MultiTurnWorkloadAdapter[]> {
  const base = params.mockUrl.replace(/\/v1\/?$/, '')
  const res = await fetch(`${base}/v1/scenarios/sample`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      count: params.count,
      seed: params.seed,
      mode: params.mode,
      ...(params.categories ? { categories: params.categories } : {}),
      ...(params.datasets ? { datasets: params.datasets } : {}),
      userTag: '__USER_TAG__',
    }),
  })
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '')
    throw new Error(`POST ${base}/v1/scenarios/sample failed (${res.status}): ${errTxt.slice(0, 240)}`)
  }
  const json = (await res.json()) as { items?: RemoteSampledPlan[] }
  const items = json.items ?? []
  if (items.length === 0) {
    throw new Error(`Remote mock-llm returned 0 scenarios from ${base}/v1/scenarios/sample`)
  }
  return items.map((plan) => ({
    id: plan.id,
    officialId: plan.officialId,
    datasetId: plan.datasetId,
    category: plan.category,
    title: plan.title,
    language: plan.language,
    sourceUrl: plan.sourceUrl,
    turns: plan.turns.map((t) => ({
      turnIndex: t.turnIndex,
      title: t.title,
      buildPrompt: (sessionRunId: string, userTag: string) =>
        t.prompt
          .replaceAll(plan.runId, sessionRunId)
          .replaceAll('__USER_TAG__', userTag),
      expectedMarker: (sessionRunId: string) => t.expectedMarker.replaceAll(plan.runId, sessionRunId),
    })),
  }))
}

async function main() {
  const args = parseArgs()
  const rng = createRng(args.seed)

  const requestedSuites =
    args.suite === 'all'
      ? null
      : new Set(
          args.suite
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        )

  const candidatePool = TBENCH_TRAJECTORIES.filter((t) => {
    if (args.execFilter !== 'all' && t.execMode !== args.execFilter) return false
    if (requestedSuites && !requestedSuites.has(t.suite)) return false
    return true
  })
  if (candidatePool.length === 0) {
    throw new Error(
      `No trajectories match --suite=${args.suite} --exec-filter=${args.execFilter}. Available suites: ${Object.keys(VERIFIED_SUITE_COUNTS).join(', ')}`,
    )
  }

  const realisticPool =
    args.realisticCategory === 'all' ? REALISTIC_WORKLOADS : REALISTIC_BY_CATEGORY[args.realisticCategory]
  const realisticCategoryCounts = Object.fromEntries(
    Object.entries(REALISTIC_BY_CATEGORY).map(([k, v]) => [k, v.length]),
  )

  const mockBefore = await fetchMockHealth(args.mockUrl)
  if (args.workload === 'mock-llm' && !(args as { explicitMockModel?: boolean }).explicitMockModel && mockBefore?.model) {
    args.mockModel = mockBefore.model
  }
  const targetConcurrentSessions = args.users * args.sessionsPerUser
  const defaultDrainCount =
    args.workload === 'mock-llm'
      ? Math.max(mockBefore?.loadedScenariosTotal ?? 100, targetConcurrentSessions) * args.drainRounds
      : args.workload === 'realistic'
        ? Math.max(realisticPool.length, targetConcurrentSessions) * args.drainRounds
        : candidatePool.length * args.drainRounds
  const totalScheduledTasks =
    args.mode === 'drain-pool'
      ? (args.drainTasks ?? defaultDrainCount)
      : targetConcurrentSessions * args.tasksPerSession

  let remoteMockPlans: MultiTurnWorkloadAdapter[] = []
  if (args.workload === 'mock-llm') {
    remoteMockPlans = await fetchRemoteMockScenarios({
      mockUrl: args.mockUrl,
      count: totalScheduledTasks,
      seed: args.seed,
      mode: args.mockSampleMode,
      categories: args.mockCategories || undefined,
      datasets: args.mockDatasets || undefined,
    })
  }

  console.log('=== DSH Server v2 Realistic Multi-User × Multi-Session Multi-Benchmark Simulator ===')
  if (args.workload === 'mock-llm') {
    console.log(
      `Standalone @dinkerlay/mock-llm Remote Catalog: profile=${mockBefore?.profile ?? 'unknown'} | loaded=${mockBefore?.loadedScenariosTotal ?? remoteMockPlans.length} | sampled=${remoteMockPlans.length} (mode=${args.mockSampleMode}, categories=${args.mockCategories || 'all'}, datasets=${args.mockDatasets || 'all'}) | ByCategory=${JSON.stringify(mockBefore?.scenariosByCategory ?? {})}`,
    )
  } else if (args.workload === 'realistic') {
    console.log(
      `Realistic Multi-Turn Workload Suite ("真实用户做事"): ${REALISTIC_WORKLOADS.length} multi-turn scenarios across 5 categories | CategoryFilter=--realistic-category=${args.realisticCategory} (Pool=${realisticPool.length}) | Breakdown=${JSON.stringify(realisticCategoryCounts)}`,
    )
  } else {
    console.log(
      `Unified Catalog: ${UNIFIED_MANIFEST.totalOfficialTasks} official tasks across 8 suites | ${TBENCH_TRAJECTORIES.length} verified-native runnable across ${Object.keys(VERIFIED_SUITE_COUNTS).length} suites | ${UNIFIED_MANIFEST.totalRequiresHeavySandbox} heavy-sandbox indexed`,
    )
    console.log(
      `Selected Suite Filter: --suite=${args.suite} (Pool=${candidatePool.length} verified-native tasks) | Breakdown=${JSON.stringify(VERIFIED_SUITE_COUNTS)}`,
    )
  }
  console.log(
    `Workload [${args.workload}/${args.mode}]: ${args.users} users × ${args.sessionsPerUser} concurrent sessions/user = ${targetConcurrentSessions} parallel slots (${totalScheduledTasks} total sessions, seed=${args.seed})`,
  )
  const resolvedMax503 = args.max503Retries ?? (args.mode === 'drain-pool' ? 6 : 0)
  console.log(
    `Pacing: userStagger=${args.userStaggerMs}ms | sessionStagger=${args.sessionStaggerMs}ms | thinkTime=${args.thinkMs}ms | turnThinkTime=${args.turnThinkMs}ms | refillJitter=${args.refillJitterMs}ms | timeout=${args.taskTimeoutMs}ms | max503Retries=${resolvedMax503}`,
  )

  if (mockBefore) {
    console.log(
      `Mock LLM: ${args.mockUrl} (service=${mockBefore.service ?? 'embedded'}, model=${mockBefore.model}, speed=${mockBefore.configuredTokPerSec} tok/s, ttft=${mockBefore.configuredTtftMs}ms, loaded=${mockBefore.loadedScenariosTotal ?? mockBefore.realisticWorkloadsCount ?? 0})`,
    )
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
    }
  >()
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

  const effectiveMax503Retries = args.max503Retries ?? (args.mode === 'drain-pool' ? 6 : 0)
  let liveConcurrentSessions = 0
  let inBackoffSessions = 0
  let peakConcurrentSessions = 0
  let totalGateway503Events = 0
  let simStart = performance.now()
  let polling = false
  let pollLoop: Promise<void> = Promise.resolve()

  const telemetry = {
    samples: 0,
    peakCpuPct: 0,
    peakMemPct: 0,
    peakAppHostCpuPct: 0,
    peakAppHostMemPct: 0,
    peakSandboxHostCpuPct: 0,
    peakSandboxHostMemPct: 0,
    peakWorkerRssMb: 0,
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
          label: `tbench-200tps-${Date.now()}`,
          apiKey: 'sk-mock-tbench-200tps-key',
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
      }
    }
    const allUsersResp = await opsApi<{ users: OpsUserEntry[] }>(args.opsUrl, adminToken, 'users')
    const byName = new Map(allUsersResp.users.map((u) => [u.username, u]))
    const testUsers: Array<{ id: string; username: string; password: string; ephemeral: boolean }> = []

    const requiredActiveSessions = Math.max(3, args.sessionsPerUser + 1)
    const requiredTotalAgents = Math.max(6, args.sessionsPerUser * 2 + 2)
    const requiredDailyRequests = 100_000
    const requiredDailyTokens = 500_000_000

    for (let i = 0; i < args.users; i++) {
      const uname = `${args.userPrefix}${i}`
      const found = byName.get(uname)
      if (found) {
        testUsers.push({ id: found.id, username: found.username, password: args.userPass, ephemeral: false })
        const origActive = found.quota?.maxActiveSessions ?? 2
        const origTotal = found.quota?.maxTotalActiveAgents ?? 4
        const origDailyReq = found.quota?.dailyRequestLimit ?? 500
        const origDailyTok = found.quota?.dailyTokenLimit ?? 2_000_000
        if (
          origActive < requiredActiveSessions ||
          origTotal < requiredTotalAgents ||
          origDailyReq < requiredDailyRequests ||
          origDailyTok < requiredDailyTokens
        ) {
          originalQuotas.set(found.id, {
            maxActiveSessions: origActive,
            maxTotalActiveAgents: origTotal,
            dailyRequestLimit: origDailyReq,
            dailyTokenLimit: origDailyTok,
          })
        }
      } else {
        const eName = `sim_u_${Date.now().toString(36).slice(-4)}_${i}`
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
        })
      }
    }

    // Temporarily lift per-user concurrency & daily billing caps during benchmark runs (restored verbatim in finally)
    if (originalQuotas.size > 0) {
      for (const [uid, orig] of originalQuotas) {
        await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            quota: {
              maxActiveSessions: Math.max(orig.maxActiveSessions, requiredActiveSessions),
              maxTotalActiveAgents: Math.max(orig.maxTotalActiveAgents, requiredTotalAgents),
              dailyRequestLimit: Math.max(orig.dailyRequestLimit, requiredDailyRequests),
              dailyTokenLimit: Math.max(orig.dailyTokenLimit, requiredDailyTokens),
            },
          }),
        })
      }
      console.log(
        `[setup] Temporarily lifted concurrency (S=${requiredActiveSessions}, A=${requiredTotalAgents}) & daily budget (req=${requiredDailyRequests}, tok=${requiredDailyTokens}) for ${originalQuotas.size} users (will restore on cleanup)`,
      )
    }

    // 4. Stratified balanced sampling across selected benchmark suites OR weighted realistic/mock-llm multi-turn scenarios
    type ScheduledWorkItem =
      | { kind: 'catalog'; traj: TrajectoryDefinition }
      | { kind: 'realistic'; workload: MultiTurnWorkloadAdapter }

    const bySuitePool = new Map<string, TrajectoryDefinition[]>()
    for (const traj of candidatePool) {
      const arr = bySuitePool.get(traj.suite) ?? []
      arr.push(traj)
      bySuitePool.set(traj.suite, arr)
    }
    const activeSuites = [...bySuitePool.keys()].sort()
    const suiteDecks = new Map<string, { items: TrajectoryDefinition[]; cursor: number }>()
    for (const s of activeSuites) {
      suiteDecks.set(s, { items: shuffleWithRng(bySuitePool.get(s)!, rng), cursor: 0 })
    }
    let suiteOrder = shuffleWithRng(activeSuites, rng)
    let suiteIdx = 0

    const drawFromSuite = (suiteName: string, exclude: Set<string>): TrajectoryDefinition | null => {
      const deck = suiteDecks.get(suiteName)
      if (!deck || deck.items.length === 0) return null
      for (let tries = 0; tries < deck.items.length * 2; tries++) {
        if (deck.cursor >= deck.items.length) {
          deck.items = shuffleWithRng(bySuitePool.get(suiteName)!, rng)
          deck.cursor = 0
        }
        const picked = deck.items[deck.cursor++]!
        if (!exclude.has(picked.id)) return picked
      }
      return deck.items[deck.cursor++ % deck.items.length]!
    }

    const drawRandomCatalogTask = (exclude: Set<string>): TrajectoryDefinition => {
      for (let round = 0; round < activeSuites.length * 2; round++) {
        if (suiteIdx >= suiteOrder.length) {
          suiteOrder = shuffleWithRng(activeSuites, rng)
          suiteIdx = 0
        }
        const sName = suiteOrder[suiteIdx++]!
        const picked = drawFromSuite(sName, exclude)
        if (picked && !exclude.has(picked.id)) return picked
      }
      return candidatePool[Math.floor(rng() * candidatePool.length)]!
    }

    let remoteFixedCursor = 0
    const drawNextWorkItem = (exclude: Set<string>): ScheduledWorkItem => {
      if (args.workload === 'mock-llm') {
        const wl = remoteMockPlans[remoteFixedCursor++ % remoteMockPlans.length]!
        return { kind: 'realistic', workload: wl }
      }
      if (args.workload === 'realistic') {
        const wl = sampleRealisticWorkload(rng, args.realisticCategory)
        return { kind: 'realistic', workload: wl }
      }
      const traj = drawRandomCatalogTask(exclude)
      exclude.add(traj.id)
      return { kind: 'catalog', traj }
    }

    // Build either per-user fixed task plans OR one shared queue for continuous refill (`drain-pool`)
    const drainQueue: ScheduledWorkItem[] = []
    if (args.mode === 'drain-pool') {
      if (args.workload === 'mock-llm') {
        for (const wl of remoteMockPlans) {
          if (drainQueue.length >= totalScheduledTasks) break
          drainQueue.push({ kind: 'realistic', workload: wl })
        }
      } else if (args.workload === 'realistic') {
        // Ensure all 5 realistic categories are represented first when running `all`, then fill by realistic weights
        if (args.realisticCategory === 'all') {
          const seedCategories: RealisticCategory[] = [
            'frontend-html',
            'terminal-multistep',
            'repo-debug-loop',
            'data-analytics',
            'coding-multiturn',
          ]
          for (const cat of seedCategories) {
            if (drainQueue.length >= totalScheduledTasks) break
            drainQueue.push({ kind: 'realistic', workload: sampleRealisticWorkload(rng, cat) })
          }
        }
        while (drainQueue.length < totalScheduledTasks) {
          drainQueue.push({ kind: 'realistic', workload: sampleRealisticWorkload(rng, args.realisticCategory) })
        }
        // Shuffle the full realistic drain queue so categories interleave naturally under concurrency
        const shuffled = shuffleWithRng(drainQueue, rng)
        drainQueue.length = 0
        drainQueue.push(...shuffled)
      } else {
        for (let r = 0; r < args.drainRounds; r++) {
          for (const traj of shuffleWithRng(candidatePool, rng)) {
            if (drainQueue.length >= totalScheduledTasks) break
            drainQueue.push({ kind: 'catalog', traj })
          }
          if (drainQueue.length >= totalScheduledTasks) break
        }
      }
    }
    let drainCursor = 0
    const popNextDrainTask = (): ScheduledWorkItem | null => {
      if (drainCursor >= drainQueue.length) return null
      return drainQueue[drainCursor++]!
    }

    // In fixed realistic mode with `all`, guarantee every category appears at least once if total slots >= 5
    const seededFixedRealistic: RealisticWorkloadDefinition[] = []
    if (args.mode === 'fixed' && args.workload === 'realistic' && args.realisticCategory === 'all' && totalScheduledTasks >= 5) {
      for (const cat of [
        'frontend-html',
        'terminal-multistep',
        'repo-debug-loop',
        'data-analytics',
        'coding-multiturn',
      ] as RealisticCategory[]) {
        seededFixedRealistic.push(sampleRealisticWorkload(rng, cat))
      }
    }
    let seededFixedIdx = 0

    const userTaskPlans = testUsers.map((u) => {
      if (args.mode === 'drain-pool') {
        return { user: u, sessions: Array.from({ length: args.sessionsPerUser }, () => [] as ScheduledWorkItem[]) }
      }
      const usedByUser = new Set<string>()
      const sessions: ScheduledWorkItem[][] = []
      for (let s = 0; s < args.sessionsPerUser; s++) {
        const seq: ScheduledWorkItem[] = []
        for (let t = 0; t < args.tasksPerSession; t++) {
          if (seededFixedIdx < seededFixedRealistic.length) {
            seq.push({ kind: 'realistic', workload: seededFixedRealistic[seededFixedIdx++]! })
          } else {
            seq.push(drawNextWorkItem(usedByUser))
          }
        }
        sessions.push(seq)
      }
      return { user: u, sessions }
    })

    // 5. Live Cluster, Protected Tier (Gateway / Control Plane) & Sandbox Telemetry Poller (every 500ms)
    simStart = performance.now()
    polling = true
    let lastProgressLogAt = simStart
    let lastTimeSeriesAt = simStart
    pollLoop = (async () => {
      while (polling) {
        try {
          const [cl, sbx, mh] = await Promise.all([
            opsApi<{
              summary: { totalActiveWs: number; runningSandboxes: number }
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
            opsApi<{ nodes: Array<{ activeSandboxes: number; sandboxQueued: number }> }>(
              args.opsUrl,
              adminToken,
              'sandboxes',
            ),
            fetchMockHealth(args.mockUrl),
          ])
          const nowMs = performance.now()
          const elapsedMs = nowMs - simStart
          const liveRunning = Math.max(0, liveConcurrentSessions - inBackoffSessions)
          telemetry.samples++
          telemetry.peakActiveWs = Math.max(telemetry.peakActiveWs, cl.summary.totalActiveWs)
          telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, cl.summary.runningSandboxes)

          // Steady-state concurrency excludes initial user ramp-up and 503-backoff sleep (P2-6)
          const pastRamp = args.mode === 'fixed' || elapsedMs >= args.userStaggerMs
          if (pastRamp && liveRunning > 0 && (args.mode === 'fixed' || drainCursor < drainQueue.length)) {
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
          let curSbxRun = 0
          let curSbxQ = 0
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
          for (const sn of sbx.nodes) {
            curSbxRun += sn.activeSandboxes
            curSbxQ += sn.sandboxQueued
            telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, sn.activeSandboxes)
            telemetry.peakQueuedSandboxes = Math.max(telemetry.peakQueuedSandboxes, sn.sandboxQueued)
          }
          if (mh) {
            telemetry.peakMockActiveStreams = Math.max(
              telemetry.peakMockActiveStreams,
              mh.activeStreams ?? 0,
              mh.peakActiveStreams ?? 0,
            )
          }
          if (nowMs - lastTimeSeriesAt >= 5_000) {
            lastTimeSeriesAt = nowMs
            timeSeries.push({
              elapsedSec: Math.round(elapsedMs / 100) / 10,
              done: allResults.length,
              passed: allResults.filter((r) => r.passed).length,
              liveRunning,
              inBackoff: inBackoffSessions,
              queued: Math.max(0, drainQueue.length - drainCursor),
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
          if (
            (args.mode === 'drain-pool' || args.workload === 'realistic' || args.workload === 'mock-llm') &&
            nowMs - lastProgressLogAt >= 15_000
          ) {
            lastProgressLogAt = nowMs
            const passNow = allResults.filter((r) => r.passed).length
            console.log(
              `[progress] done=${allResults.length}/${totalScheduledTasks} (pass=${passNow}, 503s=${totalGateway503Events}) | live=${liveRunning} (backoff=${inBackoffSessions}) | gwCpu=${curGwCpu}% gwEL99=${curGwEl99}ms | appVM=${curAppHostCpu}%/${curAppHostMem}% | sbxVM=${curSbxHostCpu}%/${curSbxHostMem}% (run=${curSbxRun} q=${curSbxQ})`,
            )
          }
        } catch {
          // ignore transient poll blip
        }
        await sleep(500)
      }
    })()

    const executeWorkItem = (
      item: ScheduledWorkItem,
      ctx: { username: string; token: string; workspaceId: string; sessionSlot: number; taskIndex: number },
    ): Promise<SessionTaskResult> => {
      const commonCallbacks = {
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
      }
      if (item.kind === 'realistic') {
        return runRealisticMultiTurnSession({
          gatewayUrl: args.url,
          username: ctx.username,
          token: ctx.token,
          workspaceId: ctx.workspaceId,
          sessionSlot: ctx.sessionSlot,
          taskIndex: ctx.taskIndex,
          workload: item.workload,
          mockModel: args.mockModel,
          timeoutMs: args.taskTimeoutMs,
          turnThinkMs: args.turnThinkMs,
          max503Retries: effectiveMax503Retries,
          rng,
          ...commonCallbacks,
        })
      }
      return runSingleSessionTask({
        gatewayUrl: args.url,
        username: ctx.username,
        token: ctx.token,
        workspaceId: ctx.workspaceId,
        sessionSlot: ctx.sessionSlot,
        taskIndex: ctx.taskIndex,
        trajectory: item.traj,
        mockModel: args.mockModel,
        timeoutMs: args.taskTimeoutMs,
        max503Retries: effectiveMax503Retries,
        rng,
        ...commonCallbacks,
      })
    }

    console.log(
      `\n--- Launching realistic simulation [${args.workload}/${args.mode}]: ${args.users} users × ${args.sessionsPerUser} concurrent sessions (${totalScheduledTasks} sessions, max503Retries=${effectiveMax503Retries}) ---`,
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
              const meta =
                item.kind === 'realistic'
                  ? {
                      taskId: item.workload.id,
                      officialId: item.workload.officialId ?? item.workload.id,
                      suite: item.workload.category,
                      language: item.workload.language,
                      verifierType: item.workload.datasetId
                        ? `mock-llm:${item.workload.datasetId}`
                        : 'multi-turn-realistic',
                      sourceUrl: item.workload.sourceUrl ?? 'local://realistic-workloads',
                      category: item.workload.category,
                      difficulty: `${item.workload.turns.length}-turn`,
                      execMode: 'live-exec' as const,
                      turnsTotal: item.workload.turns.length,
                    }
                  : {
                      taskId: item.traj.id,
                      officialId: item.traj.officialId,
                      suite: item.traj.suite,
                      language: item.traj.language,
                      verifierType: item.traj.verifierType,
                      sourceUrl: item.traj.sourceUrl,
                      category: item.traj.category,
                      difficulty: item.traj.difficulty,
                      execMode: item.traj.execMode,
                      turnsTotal: 1,
                    }
              allResults.push({
                username: plan.user.username,
                sessionSlot: s,
                taskIndex: t,
                taskId: meta.taskId,
                officialId: meta.officialId,
                suite: meta.suite,
                language: meta.language,
                verifierType: meta.verifierType,
                sourceUrl: meta.sourceUrl,
                category: meta.category,
                difficulty: meta.difficulty,
                execMode: meta.execMode,
                runId: runIdTag,
                workerNode: null,
                sessionCreateMs: 0,
                wsReadyMs: 0,
                ttftMs: null,
                totalTaskMs: 0,
                toolCallsObserved: 0,
                streamFramesObserved: 0,
                gateway503Retries: 0,
                turnsCompleted: 0,
                turnsTotal: meta.turnsTotal,
                passed: false,
                verifiedMarker: false,
                error: msg,
              })
            }
          }
        }

        let token: string | undefined
        try {
          const tLogin = performance.now()
          let loginRes!: Response
          for (let attempt = 0; attempt < 8; attempt++) {
            loginRes = await fetch(`${args.url}/api/dsh-server/auth/login`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ username: plan.user.username, password: plan.user.password }),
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
            recordUserFailure('login-err', `Login failed HTTP ${loginRes.status}`)
            return
          }
          const loginJson = (await loginRes.json().catch(() => ({}))) as { sessionToken?: string }
          token = extractCookieToken(loginRes.headers.get('set-cookie')) ?? loginJson.sessionToken
          if (!token) {
            recordUserFailure('login-err', `Missing session token for ${plan.user.username}`)
            return
          }
        } catch (err) {
          recordUserFailure('login-err', `Login network error: ${err instanceof Error ? err.message : String(err)}`)
          return
        }

        // Initialize user's default workspace ONCE before opening K parallel sessions (retry transient 502/503)
        let workspaceId: string | undefined
        try {
          let wsInit!: Awaited<ReturnType<typeof callDshRpc>>
          for (let attempt = 0; attempt < 5; attempt++) {
            wsInit = await callDshRpc(args.url, token, 'workspace/initializeDefault', {})
            if (wsInit.ok || (wsInit.status !== 502 && wsInit.status !== 503)) break
            await sleep(1_500 + Math.round(rng() * 1_000))
          }
          if (!wsInit.ok) {
            throw new Error(`workspace/initializeDefault failed: ${JSON.stringify(wsInit.error)}`)
          }
          workspaceId = (wsInit.value as { workspace?: { workspaceId?: string } })?.workspace?.workspaceId
          if (!workspaceId) throw new Error('Missing workspaceId')
        } catch (err) {
          recordUserFailure('init-err', err instanceof Error ? err.message : String(err))
          return
        }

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
  } finally {
    polling = false
    await pollLoop

    if (args.cleanup) {
      console.log('\n[cleanup] Restoring original user quotas & removing temporary mock key / ephemeral accounts...')
      for (const [uid, orig] of originalQuotas) {
        if (ephemeralUserIds.includes(uid)) continue
        await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ quota: orig }),
        }).catch(() => {})
      }
      for (const uid of ephemeralUserIds) {
        await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {})
      }
      if (createdKeyId) {
        await opsApi(args.opsUrl, adminToken, `platform-keys/${encodeURIComponent(createdKeyId)}`, {
          method: 'DELETE',
        }).catch(() => {})
      }
      console.log('[cleanup] Done. Original quotas, users, sessions, and DeepSeek key untouched.')
    }
  }

  const wallTimeSec = Math.round(((performance.now() - simStart) / 1000) * 100) / 100
  const mockAfter = await fetchMockHealth(args.mockUrl)

  const deltaCompletionTokens =
    (mockAfter?.totalCompletionTokens ?? 0) - (mockBefore?.totalCompletionTokens ?? 0)
  const deltaPromptTokens = (mockAfter?.totalPromptTokens ?? 0) - (mockBefore?.totalPromptTokens ?? 0)
  const deltaToolCalls = (mockAfter?.toolCallsEmitted ?? 0) - (mockBefore?.toolCallsEmitted ?? 0)
  const deltaLlmCalls = (mockAfter?.requestsTotal ?? 0) - (mockBefore?.requestsTotal ?? 0)
  const aggregateTokPerSec =
    wallTimeSec > 0 ? Math.round((deltaCompletionTokens / wallTimeSec) * 10) / 10 : 0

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

  const summary = {
    generatedAt: new Date().toISOString(),
    dataset:
      args.workload === 'mock-llm'
        ? `mock-llm:${mockBefore?.profile ?? 'remote'}`
        : args.workload === 'realistic'
          ? 'realistic-multiturn-workloads-v1'
          : 'unified-8-benchmark-suite-v2',
    catalog: {
      totalOfficialTasks: UNIFIED_MANIFEST.totalOfficialTasks,
      verifiedNativeTasks: TBENCH_TRAJECTORIES.length,
      heavySandboxIndexedTasks: UNIFIED_MANIFEST.totalRequiresHeavySandbox,
      verifiedBySuite: VERIFIED_SUITE_COUNTS,
      realisticWorkloadsCount: REALISTIC_WORKLOADS.length,
      realisticByCategory: realisticCategoryCounts,
      remoteMockLoadedTotal: mockBefore?.loadedScenariosTotal ?? 0,
      remoteMockByCategory: mockBefore?.scenariosByCategory ?? {},
      remoteMockByDataset: mockBefore?.scenariosByDataset ?? {},
      sources: UNIFIED_MANIFEST.sources,
    },
    catalogTotalTasks:
      args.workload === 'mock-llm'
        ? (mockBefore?.loadedScenariosTotal ?? remoteMockPlans.length)
        : args.workload === 'realistic'
          ? REALISTIC_WORKLOADS.length
          : TBENCH_TRAJECTORIES.length,
    config: {
      url: args.url,
      workload: args.workload,
      realisticCategory: args.realisticCategory,
      mockCategories: args.mockCategories || 'all',
      mockDatasets: args.mockDatasets || 'all',
      mockSampleMode: args.mockSampleMode,
      mode: args.mode,
      drainRounds: args.drainRounds,
      drainTasks: args.drainTasks,
      suite: args.suite,
      users: args.users,
      sessionsPerUser: args.sessionsPerUser,
      tasksPerSession: args.tasksPerSession,
      targetConcurrentSessions,
      seed: args.seed,
      userStaggerMs: args.userStaggerMs,
      sessionStaggerMs: args.sessionStaggerMs,
      thinkMs: args.thinkMs,
      turnThinkMs: args.turnThinkMs,
      refillJitterMs: args.refillJitterMs,
      taskTimeoutMs: args.taskTimeoutMs,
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
      gateway503Events: totalGateway503Events,
      tasksRetriedOn503: allResults.filter((r) => r.gateway503Retries > 0).length,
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
    llmMetrics: {
      llmRequests: deltaLlmCalls,
      toolCallsExecuted: deltaToolCalls,
      promptTokens: deltaPromptTokens,
      completionTokens: deltaCompletionTokens,
      avgCompletionTokensPerTask: Math.round(deltaCompletionTokens / Math.max(1, allResults.length)),
      measuredPerStreamTokPerSec: mockAfter?.actualAvgTokPerSec ?? 0,
      aggregateClusterTokPerSec: aggregateTokPerSec,
      peakConcurrentLlmStreams: telemetry.peakMockActiveStreams,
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
      }
    }),
    errors: failed.map((f) => `${f.username}[S${f.sessionSlot}]/${f.taskId}: ${f.error ?? 'unknown'}`).slice(0, 20),
  }

  if (args.reportOut) {
    await fsp.writeFile(args.reportOut, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    console.log(`\n[report] Saved detailed JSON report to ${args.reportOut}`)
  }

  console.log('\n=== REALISTIC MULTI-BENCHMARK SIMULATION SUMMARY ===')
  console.log(
    `Result [${args.workload}/${args.mode}]: ${summary.outcome.passedTasks}/${summary.outcome.totalTasks} PASSED (${summary.outcome.passRatePct}%) | Turns=${totalTurnsCompleted}/${totalTurnsScheduled} | First-Attempt=${summary.outcome.firstAttemptPassedTasks}/${summary.outcome.totalTasks} (${summary.outcome.firstAttemptPassRatePct}%) | 503Backoffs=${summary.outcome.gateway503Events} (${summary.outcome.tasksRetriedOn503} sessions) | Wall=${summary.outcome.wallTimeSec}s | Concurrency p50/p95/Peak=${summary.outcome.steadyStateConcurrencyP50}/${summary.outcome.steadyStateConcurrencyP95}/${summary.outcome.peakConcurrentSessions} (target=${targetConcurrentSessions})`,
  )
  if (args.workload === 'realistic' || args.workload === 'mock-llm') {
    const poolMap = args.workload === 'mock-llm' ? (mockBefore?.scenariosByCategory ?? {}) : realisticCategoryCounts
    const totalPool =
      args.workload === 'mock-llm'
        ? (mockBefore?.loadedScenariosTotal ?? remoteMockPlans.length)
        : REALISTIC_WORKLOADS.length
    console.log(
      `Multi-Turn Coverage: ${summary.outcome.uniqueTasksSampled}/${totalPool} distinct scenarios across ${summary.outcome.uniqueSuitesCovered} categories`,
    )
    console.log('\n| Category | Pass | Total | Pass Rate | Turns | Pool |')
    console.log('|---|---:|---:|---:|---:|---:|')
    for (const [catName, st] of Object.entries(bySuite).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(
        `| ${catName} | ${st.passed} | ${st.total} | ${st.passRatePct}% | ${st.turnsPassed}/${st.turnsTotal} | ${poolMap[catName] ?? 0} |`,
      )
    }
  } else {
    console.log(
      `Dataset Coverage: ${summary.outcome.uniqueTasksSampled}/${TBENCH_TRAJECTORIES.length} distinct verified-native tasks across ${summary.outcome.uniqueSuitesCovered}/${Object.keys(VERIFIED_SUITE_COUNTS).length} suites & ${summary.outcome.uniqueCategoriesCovered} categories (Total Official Indexed: ${UNIFIED_MANIFEST.totalOfficialTasks})`,
    )
    console.log('\n| Benchmark Suite | Pass | Total | Pass Rate | Verified Pool |')
    console.log('|---|---:|---:|---:|---:|')
    for (const [suiteName, st] of Object.entries(bySuite).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(
        `| ${suiteName} | ${st.passed} | ${st.total} | ${st.passRatePct}% | ${VERIFIED_SUITE_COUNTS[suiteName] ?? 0} |`,
      )
    }
  }
  console.log(
    `\nLLM Streaming (200 tok/s cap): per-stream measured=${summary.llmMetrics.measuredPerStreamTokPerSec} tok/s | aggregate cluster=${summary.llmMetrics.aggregateClusterTokPerSec} tok/s | completionTokens=${summary.llmMetrics.completionTokens} (~${summary.llmMetrics.avgCompletionTokensPerTask} tok/session) | llmCalls=${summary.llmMetrics.llmRequests} | toolCalls=${summary.llmMetrics.toolCallsExecuted} | peakStreams=${summary.llmMetrics.peakConcurrentLlmStreams}`,
  )
  console.log(
    `Latencies: login p50/p95=${summary.latencyMs.loginP50}/${summary.latencyMs.loginP95}ms | create p50/p95=${summary.latencyMs.sessionCreateP50}/${summary.latencyMs.sessionCreateP95}ms | TTFT p50/p95=${summary.latencyMs.ttftP50}/${summary.latencyMs.ttftP95}ms | E2E p50/p95=${summary.latencyMs.taskE2eP50}/${summary.latencyMs.taskE2eP95}ms`,
  )
  console.log(
    `Cluster Peak: AppVM=${telemetry.peakAppHostCpuPct}%/${telemetry.peakAppHostMemPct}% | SandboxVM=${telemetry.peakSandboxHostCpuPct}%/${telemetry.peakSandboxHostMemPct}% | ProtectedTier(GW Cpu=${telemetry.peakGatewayContainerCpuPct}%/${telemetry.peakGatewayContainerCpuCores}c EL99=${telemetry.peakGatewayElP99Ms}ms RSS=${telemetry.peakGatewayRssMb}MB; CP Cpu=${telemetry.peakControlPlaneContainerCpuPct}% EL99=${telemetry.peakControlPlaneElP99Ms}ms) | WorkerRSS=${telemetry.peakWorkerRssMb}MB (${JSON.stringify(telemetry.workerRssByNode)}) | WorkerEL99=${telemetry.peakEventLoopP99Ms}ms | SandboxRSS=${telemetry.peakSandboxRssMb}MB | WS=${telemetry.peakActiveWs} | SbxRun=${telemetry.peakRunningSandboxes} Q=${telemetry.peakQueuedSandboxes} | Workers=${JSON.stringify(workerDist)}`,
  )
  console.log('\n| User | Worker | Pass | Sampled Tasks |')
  console.log('|---|---|---:|---|')
  for (const [uname, info] of Object.entries(perUserSummary).sort(([a], [b]) => a.localeCompare(b))) {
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
