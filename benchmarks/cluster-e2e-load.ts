#!/usr/bin/env node
/**
 * Full End-to-End Real-Task Multi-User Load Benchmark for `dsh-server` v2.
 *
 * Zero destructive DB truncation! Safe to run against a live cluster with
 * `deploy/docker-compose.bench.yml` enabled. Every virtual user executes
 * real Terminal-Bench 2.0 multi-step coding/terminal trajectories over:
 *   HTTP Auth -> Sticky Gateway -> Per-User Cordis Worker -> Real WS /api/remote.mux
 *   -> Mock LLM (zero LLM cost, realistic TTFT + SSE streaming)
 *   -> Native C dsh-sandbox-proxy (0.66 MB RSS) -> Redis Sandbox Pool -> Allowlist bwrap
 *   -> PostgreSQL 16 CTE session_events + Token Accounting -> Golden Output Assertion!
 *
 * Usage:
 *   npx tsx benchmarks/cluster-e2e-load.ts \
 *     --url=http://127.0.0.1:3080 \
 *     --ops-url=http://127.0.0.1:3090 \
 *     --mock-url=http://mock-llm:4900/v1 \
 *     --admin-user=admin --admin-pass=ding1032 \
 *     --user-prefix=user --user-pass=ding1032 \
 *     --stages=5,10,15,20 \
 *     --failover \
 *     --cleanup
 */

import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { TBENCH_TRAJECTORIES, type TrajectoryDefinition } from './tbench-trajectories.ts'

interface CliArgs {
  url: string
  opsUrl: string
  mockUrl: string
  mockModel: string
  adminUser: string
  adminPass: string
  userPrefix: string
  userPass: string
  existingUsersCount: number
  stages: number[]
  roundsPerStage: number
  taskTimeoutMs: number
  failover: boolean
  cleanup: boolean
  reportOut?: string
}

function parseArgs(): CliArgs {
  const args: CliArgs = {
    url: process.env.BENCH_GATEWAY_URL ?? 'http://127.0.0.1:3080',
    opsUrl: process.env.BENCH_OPS_URL ?? 'http://127.0.0.1:3090',
    mockUrl: process.env.BENCH_MOCK_LLM_URL ?? 'http://mock-llm:4900/v1',
    mockModel: process.env.DSH_MOCK_LLM_MODEL ?? 'tbench-replay-v1',
    adminUser: process.env.BENCH_ADMIN_USER ?? 'admin',
    adminPass: process.env.BENCH_ADMIN_PASS ?? 'ding1032',
    userPrefix: process.env.BENCH_USER_PREFIX ?? 'user',
    userPass: process.env.BENCH_USER_PASS ?? 'ding1032',
    existingUsersCount: 10,
    stages: [5, 10, 15, 20],
    roundsPerStage: 1,
    taskTimeoutMs: 90_000,
    failover: false,
    cleanup: true,
  }
  for (const raw of process.argv.slice(2)) {
    if (raw === '--failover') {
      args.failover = true
      continue
    }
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
    else if (k === '--mock-model') args.mockModel = v
    else if (k === '--admin-user') args.adminUser = v
    else if (k === '--admin-pass') args.adminPass = v
    else if (k === '--user-prefix') args.userPrefix = v
    else if (k === '--user-pass') args.userPass = v
    else if (k === '--existing-users') args.existingUsersCount = Math.max(0, Number(v) || 0)
    else if (k === '--stages') {
      args.stages = v
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    } else if (k === '--rounds') args.roundsPerStage = Math.max(1, Number(v) || 1)
    else if (k === '--timeout-ms') args.taskTimeoutMs = Math.max(10_000, Number(v) || 90_000)
    else if (k === '--report-out') args.reportOut = v
  }
  return args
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
  const json = (await res.json().catch(() => ({}))) as {
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
    error?: string
  }
  const ms = performance.now() - started
  if (!res.ok) {
    return { status: res.status, workerNode, ok: false, error: { code: `HTTP_${res.status}`, message: json.error }, ms }
  }
  return {
    status: res.status,
    workerNode,
    ok: Boolean(json.result?.ok),
    value: json.result?.value,
    error: json.result?.error,
    ms,
  }
}

interface TaskRunResult {
  username: string
  trajectoryId: string
  runId: string
  workerNode: string | null
  loginMs: number
  createSessionMs: number
  wsReadyMs: number
  ttftMs: number | null
  totalTaskMs: number
  toolCallsObserved: number
  streamFramesObserved: number
  passed: boolean
  verifiedMarker: boolean
  error?: string
}

async function executeSingleUserTrajectory(opts: {
  gatewayUrl: string
  username: string
  password: string
  trajectory: TrajectoryDefinition
  mockModel: string
  timeoutMs: number
}): Promise<TaskRunResult> {
  const runId = crypto.randomBytes(4).toString('hex')
  const tStart = performance.now()
  let workerNode: string | null = null
  let loginMs = 0
  let createSessionMs = 0
  let wsReadyMs = 0
  let ttftMs: number | null = null
  let toolCallsObserved = 0
  let streamFramesObserved = 0

  try {
    // 1. Real Cookie Login
    const tLogin = performance.now()
    const loginRes = await fetch(`${opts.gatewayUrl}/api/dsh-server/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: opts.username, password: opts.password }),
    })
    loginMs = performance.now() - tLogin
    if (!loginRes.ok) {
      throw new Error(`Login failed HTTP ${loginRes.status}`)
    }
    const loginJson = (await loginRes.json().catch(() => ({}))) as { sessionToken?: string }
    const token = extractCookieToken(loginRes.headers.get('set-cookie')) ?? loginJson.sessionToken
    if (!token) throw new Error('Missing session token after login')
    workerNode = loginRes.headers.get('x-dsh-routed-worker') ?? workerNode

    // 2. Initialize default workspace + create standard-preset session
    const wsInit = await callDshRpc(opts.gatewayUrl, token, 'workspace/initializeDefault', {})
    if (!wsInit.ok) throw new Error(`workspace/initializeDefault failed: ${JSON.stringify(wsInit.error)}`)
    const workspaceId = (wsInit.value as { workspace?: { workspaceId?: string } })?.workspace?.workspaceId
    if (!workspaceId) throw new Error('Missing workspaceId')
    workerNode = wsInit.workerNode ?? workerNode

    const tCreate = performance.now()
    const createRes = await callDshRpc(opts.gatewayUrl, token, 'session/create', {
      request: { workspaceId, agentPreset: 'standard' },
    })
    createSessionMs = performance.now() - tCreate
    if (!createRes.ok) throw new Error(`session/create failed: ${JSON.stringify(createRes.error)}`)
    const sessionId =
      (createRes.value as { sessionId?: string; session?: { id?: string } })?.sessionId ??
      (createRes.value as { session?: { id?: string } })?.session?.id
    if (!sessionId) throw new Error('Missing sessionId from session/create')
    workerNode = createRes.workerNode ?? workerNode

    // 3. Select Mock LLM (`openai-compatible` / `tbench-replay-v1`)
    const selRes = await callDshRpc(opts.gatewayUrl, token, 'session/selectModel', {
      request: { sessionId, provider: 'openai-compatible', model: opts.mockModel },
    })
    if (!selRes.ok) throw new Error(`session/selectModel failed: ${JSON.stringify(selRes.error)}`)

    // 4. Open REAL WebSocket `/api/remote.mux`, activate session via `session/follow`,
    //    then set `workspace-auto` preset on the live session and submit the prompt.
    const wsBase = opts.gatewayUrl.replace(/^http/i, 'ws')
    const wsUrl = `${wsBase}/api/remote.mux?dsh_session=${encodeURIComponent(token)}`
    const expectedMarker = opts.trajectory.expectedMarker(runId)

    const wsOutcome = await new Promise<{ verifiedMarker: boolean; error?: string }>((resolve) => {
      const ws = new WebSocket(wsUrl)
      const tWs = performance.now()
      let promptSentAt = 0
      let settled = false
      let snapshotSeen = false
      let observedText = ''
      let sawErrorEvent: string | undefined

      const finish = (res: { verifiedMarker: boolean; error?: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolve(res)
      }

      const timer = setTimeout(() => {
        finish({
          verifiedMarker: observedText.includes(expectedMarker) && observedText.includes('VERIFIED_PASS'),
          error: `Timeout after ${opts.timeoutMs}ms (frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
        })
      }, opts.timeoutMs)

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
        const detail = (ev as { message?: string; error?: { message?: string } })?.message ?? (ev as { error?: { message?: string } })?.error?.message ?? ''
        finish({ verifiedMarker: false, error: `WebSocket connection error${detail ? `: ${detail}` : ''}` })
      })

      ws.addEventListener('close', (ev) => {
        if (!settled) {
          finish({
            verifiedMarker: observedText.includes(expectedMarker) && observedText.includes('VERIFIED_PASS'),
            error: `WebSocket closed early (code=${ev.code}, reason=${ev.reason || 'none'}, snapshot=${snapshotSeen}, frames=${streamFramesObserved}, tools=${toolCallsObserved})`,
          })
        }
      })

      let sawRunning = false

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

        // On initial snapshot from `session/follow` (`activate: true`), session is guaranteed live:
        // enable `workspace-auto` preset and submit the real Terminal-Bench prompt!
        if (val.type === 'snapshot' && !snapshotSeen) {
          snapshotSeen = true
          wsReadyMs = performance.now() - tWs
          void (async () => {
            const permRes = await callDshRpc(opts.gatewayUrl, token, 'permissionPresets/set', {
              request: { sessionId, preset: 'workspace-auto' },
            })
            if (!permRes.ok) {
              finish({
                verifiedMarker: false,
                error: `permissionPresets/set failed: ${JSON.stringify(permRes.error)}`,
              })
              return
            }
            promptSentAt = performance.now()
            const promptText = opts.trajectory.buildPrompt(runId, opts.username)
            const pRes = await callDshRpc(opts.gatewayUrl, token, 'session/prompt', {
              request: {
                requestId: crypto.randomUUID(),
                sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: promptText }],
              },
            })
            if (!pRes.ok) {
              finish({
                verifiedMarker: false,
                error: `session/prompt rejected: ${pRes.error?.code ?? ''} ${pRes.error?.message ?? ''}`,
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
          if (frame) {
            const serialized = JSON.stringify(frame)
            observedText += '\n' + serialized
          }
          return
        }

        // Durable SessionEventEntry
        const evObj = (val.event ?? val) as Record<string, unknown>
        const evType = String(evObj.type ?? '')
        if (evType.includes('tool') && (evType.includes('call') || evType.includes('start'))) {
          toolCallsObserved++
        }
        if (evType.includes('error') || evType.includes('fail')) {
          sawErrorEvent = JSON.stringify(evObj).slice(0, 240)
        }
        const evText = JSON.stringify(evObj)
        observedText += '\n' + evText
        if (observedText.includes('VERIFIED_PASS') && observedText.includes(expectedMarker)) {
          if (evType.includes('turn/end') || evType.includes('turn/complete') || evType === 'assistant') {
            finish({ verifiedMarker: true })
          }
        }
      })
    })

    return {
      username: opts.username,
      trajectoryId: opts.trajectory.id,
      runId,
      workerNode,
      loginMs,
      createSessionMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      passed: wsOutcome.verifiedMarker && !wsOutcome.error,
      verifiedMarker: wsOutcome.verifiedMarker,
      error: wsOutcome.error,
    }
  } catch (err) {
    return {
      username: opts.username,
      trajectoryId: opts.trajectory.id,
      runId,
      workerNode,
      loginMs,
      createSessionMs,
      wsReadyMs,
      ttftMs,
      totalTaskMs: performance.now() - tStart,
      toolCallsObserved,
      streamFramesObserved,
      passed: false,
      verifiedMarker: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

interface TelemetrySummary {
  samples: number
  peakCpuPct: number
  peakMemPct: number
  peakWorkerRssMb: number
  peakSandboxRssMb: number
  peakEventLoopP99Ms: number
  peakActiveWs: number
  peakRunningSandboxes: number
  peakQueuedSandboxes: number
  workerDistribution: Record<string, number>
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

async function main() {
  const args = parseArgs()
  console.log('=== DSH Server v2 Terminal-Bench 2.0 Real-Task E2E Load Test ===')
  console.log(`Gateway: ${args.url} | Control Plane: ${args.opsUrl} | Mock LLM: ${args.mockUrl}`)
  console.log(`Stages: [${args.stages.join(', ')}] concurrent real tasks | Trajectories: ${TBENCH_TRAJECTORIES.length}`)

  // 1. Admin login on Control Plane
  const adminLogin = await fetch(`${args.opsUrl}/api/ops/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: args.adminUser, password: args.adminPass }),
  })
  if (!adminLogin.ok) {
    throw new Error(`Admin /ops login failed: HTTP ${adminLogin.status}`)
  }
  const adminToken = extractCookieToken(adminLogin.headers.get('set-cookie'))
  if (!adminToken) throw new Error('Missing admin cookie from /api/ops/auth/login')

  // 2. Provision temporary platform key for `openai-compatible` (never touches existing DeepSeek key!)
  const tempKeyLabel = `tbench-mock-bench-${Date.now()}`
  const existingKeys = await opsApi<{ keys: Array<{ id: string; provider: string; label: string }> }>(
    args.opsUrl,
    adminToken,
    'platform-keys',
  )
  let createdKeyId: string | null = null
  const existingMockKey = existingKeys.keys.find((k) => k.provider === 'openai-compatible')
  if (!existingMockKey) {
    const created = await opsApi<{ key: { id: string } }>(args.opsUrl, adminToken, 'platform-keys', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'openai-compatible',
        label: tempKeyLabel,
        apiKey: 'sk-mock-tbench-benchmark-key',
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

  // 3. Prepare pool of virtual users (existing user0..user9 + extra ephemeral bench users if maxStage > 10)
  const maxConcurrency = Math.max(...args.stages, args.failover ? 6 : 1)
  const allUsersResp = await opsApi<{ users: Array<{ id: string; username: string; role: string }> }>(
    args.opsUrl,
    adminToken,
    'users',
  )
  const existingNames = new Set(allUsersResp.users.map((u) => u.username))
  const benchAccounts: Array<{ username: string; password: string; ephemeralId?: string }> = []

  for (let i = 0; i < args.existingUsersCount && benchAccounts.length < maxConcurrency; i++) {
    const uname = `${args.userPrefix}${i}`
    if (existingNames.has(uname)) {
      benchAccounts.push({ username: uname, password: args.userPass })
    }
  }
  const ephemeralUserIds: string[] = []
  let extraIdx = 0
  while (benchAccounts.length < maxConcurrency) {
    const uname = `bench_u_${Date.now().toString(36).slice(-4)}_${extraIdx++}`
    const created = await opsApi<{ user: { id: string; username: string } }>(args.opsUrl, adminToken, 'users', {
      method: 'POST',
      body: JSON.stringify({
        username: uname,
        displayName: `Bench ${extraIdx}`,
        password: args.userPass,
        role: 'user',
      }),
    })
    ephemeralUserIds.push(created.user.id)
    benchAccounts.push({ username: uname, password: args.userPass, ephemeralId: created.user.id })
  }
  console.log(
    `[setup] Ready ${benchAccounts.length} user accounts (${benchAccounts.length - ephemeralUserIds.length} existing + ${ephemeralUserIds.length} ephemeral)`,
  )

  interface StageReport {
    name: string
    concurrency: number
    totalTasks: number
    passedTasks: number
    failedTasks: number
    passRatePct: number
    wallTimeSec: number
    throughputTasksPerMin: number
    loginP50Ms: number
    loginP95Ms: number
    sessionCreateP50Ms: number
    sessionCreateP95Ms: number
    ttftP50Ms: number
    ttftP95Ms: number
    e2eP50Ms: number
    e2eP95Ms: number
    e2eP99Ms: number
    totalToolCalls: number
    telemetry: TelemetrySummary
    sampleErrors: string[]
  }

  const stageReports: StageReport[] = []

  const runStage = async (
    stageName: string,
    concurrency: number,
    onMidStage?: () => Promise<void>,
  ): Promise<StageReport> => {
    console.log(`\n--- Stage [${stageName}]: launching ${concurrency} concurrent real Terminal-Bench 2.0 tasks ---`)
    const telemetry: TelemetrySummary = {
      samples: 0,
      peakCpuPct: 0,
      peakMemPct: 0,
      peakWorkerRssMb: 0,
      peakSandboxRssMb: 0,
      peakEventLoopP99Ms: 0,
      peakActiveWs: 0,
      peakRunningSandboxes: 0,
      peakQueuedSandboxes: 0,
      workerDistribution: {},
    }

    let polling = true
    const pollLoop = (async () => {
      while (polling) {
        try {
          const [cl, sbx] = await Promise.all([
            opsApi<{
              summary: { totalActiveWs: number; runningSandboxes: number }
              nodes: Array<{
                nodeId: string
                nodeRole: string
                cpuPct: number
                memPct: number
                nodeRssMb: number
                eventLoopP99Ms: number
                activeSandboxes: number
                sandboxQueued: number
              }>
            }>(args.opsUrl, adminToken, 'cluster'),
            opsApi<{
              nodes: Array<{ activeSandboxes: number; sandboxQueued: number }>
            }>(args.opsUrl, adminToken, 'sandboxes'),
          ])
          telemetry.samples++
          telemetry.peakActiveWs = Math.max(telemetry.peakActiveWs, cl.summary.totalActiveWs)
          telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, cl.summary.runningSandboxes)
          for (const n of cl.nodes) {
            telemetry.peakCpuPct = Math.max(telemetry.peakCpuPct, Number(n.cpuPct) || 0)
            telemetry.peakMemPct = Math.max(telemetry.peakMemPct, Number(n.memPct) || 0)
            telemetry.peakEventLoopP99Ms = Math.max(telemetry.peakEventLoopP99Ms, Number(n.eventLoopP99Ms) || 0)
            if (n.nodeRole === 'worker') {
              telemetry.peakWorkerRssMb = Math.max(telemetry.peakWorkerRssMb, Number(n.nodeRssMb) || 0)
            }
            if (n.nodeRole === 'sandbox') {
              telemetry.peakSandboxRssMb = Math.max(telemetry.peakSandboxRssMb, Number(n.nodeRssMb) || 0)
            }
          }
          for (const sn of sbx.nodes) {
            telemetry.peakRunningSandboxes = Math.max(telemetry.peakRunningSandboxes, sn.activeSandboxes)
            telemetry.peakQueuedSandboxes = Math.max(telemetry.peakQueuedSandboxes, sn.sandboxQueued)
          }
        } catch {
          // ignore transient poll error during failover
        }
        await new Promise((r) => setTimeout(r, 500))
      }
    })()

    const stageStart = performance.now()
    const results: TaskRunResult[] = []
    for (let round = 0; round < args.roundsPerStage; round++) {
      const promises = Array.from({ length: concurrency }, (_, i) => {
        const acct = benchAccounts[i % benchAccounts.length]!
        const traj = TBENCH_TRAJECTORIES[(i + round) % TBENCH_TRAJECTORIES.length]!
        return executeSingleUserTrajectory({
          gatewayUrl: args.url,
          username: acct.username,
          password: acct.password,
          trajectory: traj,
          mockModel: args.mockModel,
          timeoutMs: args.taskTimeoutMs,
        })
      })
      if (onMidStage && round === 0) {
        setTimeout(() => void onMidStage(), 1200)
      }
      const batch = await Promise.all(promises)
      results.push(...batch)
    }
    const wallTimeSec = Math.round(((performance.now() - stageStart) / 1000) * 100) / 100
    polling = false
    await pollLoop

    for (const r of results) {
      if (r.workerNode) {
        telemetry.workerDistribution[r.workerNode] = (telemetry.workerDistribution[r.workerNode] ?? 0) + 1
      }
    }

    const passed = results.filter((r) => r.passed)
    const failed = results.filter((r) => !r.passed)
    const ttfts = results.map((r) => r.ttftMs).filter((v): v is number => v !== null)

    const report: StageReport = {
      name: stageName,
      concurrency,
      totalTasks: results.length,
      passedTasks: passed.length,
      failedTasks: failed.length,
      passRatePct: Math.round((passed.length / Math.max(1, results.length)) * 1000) / 10,
      wallTimeSec,
      throughputTasksPerMin: Math.round((passed.length / Math.max(0.1, wallTimeSec)) * 60 * 10) / 10,
      loginP50Ms: percentile(results.map((r) => r.loginMs), 50),
      loginP95Ms: percentile(results.map((r) => r.loginMs), 95),
      sessionCreateP50Ms: percentile(results.map((r) => r.createSessionMs), 50),
      sessionCreateP95Ms: percentile(results.map((r) => r.createSessionMs), 95),
      ttftP50Ms: percentile(ttfts, 50),
      ttftP95Ms: percentile(ttfts, 95),
      e2eP50Ms: percentile(results.map((r) => r.totalTaskMs), 50),
      e2eP95Ms: percentile(results.map((r) => r.totalTaskMs), 95),
      e2eP99Ms: percentile(results.map((r) => r.totalTaskMs), 99),
      totalToolCalls: results.reduce((s, r) => s + r.toolCallsObserved, 0),
      telemetry,
      sampleErrors: [...new Set(failed.map((f) => `${f.username}/${f.trajectoryId}: ${f.error ?? 'unknown'}`))].slice(0, 8),
    }

    console.log(
      `  Result: ${report.passedTasks}/${report.totalTasks} PASSED (${report.passRatePct}%) in ${report.wallTimeSec}s (${report.throughputTasksPerMin} tasks/min)`,
    )
    console.log(
      `  Latency: login p95=${report.loginP95Ms}ms | create p95=${report.sessionCreateP95Ms}ms | TTFT p95=${report.ttftP95Ms}ms | E2E p50=${report.e2eP50Ms}ms p95=${report.e2eP95Ms}ms`,
    )
    console.log(
      `  Cluster Peak: CPU=${telemetry.peakCpuPct}% | RAM=${telemetry.peakMemPct}% | WorkerRSS=${telemetry.peakWorkerRssMb}MB | ELp99=${telemetry.peakEventLoopP99Ms}ms | SbxRun=${telemetry.peakRunningSandboxes} Q=${telemetry.peakQueuedSandboxes} | Workers=${JSON.stringify(telemetry.workerDistribution)}`,
    )
    if (report.sampleErrors.length > 0) {
      console.log(`  Errors:\n    - ${report.sampleErrors.join('\n    - ')}`)
    }
    return report
  }

  let mockHealthSnapshot: unknown = null
  try {
    for (const c of args.stages) {
      const rep = await runStage(`C${c}-TerminalBench`, c)
      stageReports.push(rep)
      // Brief 3s cooldown between stages so sandbox queues & metrics settle cleanly
      await new Promise((r) => setTimeout(r, 3000))
    }

    if (args.failover) {
      const failoverRep = await runStage('Failover-Drain-Worker1', Math.min(6, maxConcurrency), async () => {
        console.log('  [failover] Draining worker-1 mid-flight via Control Plane API...')
        await opsApi(args.opsUrl, adminToken, 'nodes/worker-1/drain', { method: 'POST' })
      })
      stageReports.push(failoverRep)
      await new Promise((r) => setTimeout(r, 2000))
      const postDrainRep = await runStage('Failover-PostDrain-Worker2', Math.min(4, maxConcurrency))
      stageReports.push(postDrainRep)
      console.log('  [failover] Resuming worker-1 back online...')
      await opsApi(args.opsUrl, adminToken, 'nodes/worker-1/resume', { method: 'POST' })
    }

    const mockHealthUrl = args.mockUrl.replace(/\/v1\/?$/, '') + '/health'
    const mh = await fetch(mockHealthUrl).catch(() => null)
    if (mh && mh.ok) {
      mockHealthSnapshot = await mh.json().catch(() => null)
    }
  } finally {
    if (args.cleanup) {
      console.log('\n[cleanup] Removing temporary benchmark accounts & temporary mock key...')
      for (const uid of ephemeralUserIds) {
        await opsApi(args.opsUrl, adminToken, `users/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {})
      }
      if (createdKeyId) {
        await opsApi(args.opsUrl, adminToken, `platform-keys/${encodeURIComponent(createdKeyId)}`, {
          method: 'DELETE',
        }).catch(() => {})
      }
      console.log('[cleanup] Done. Existing users, sessions, and DeepSeek key untouched.')
    }
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    targetUrl: args.url,
    mockUrl: args.mockUrl,
    trajectories: TBENCH_TRAJECTORIES.map((t) => ({ id: t.id, sourceTask: t.sourceTask })),
    mockHealth: mockHealthSnapshot,
    stages: stageReports,
  }

  if (args.reportOut) {
    await fsp.writeFile(args.reportOut, JSON.stringify(summary, null, 2), 'utf8')
    console.log(`\n[report] Saved JSON report to ${args.reportOut}`)
  }

  console.log('\n=== SUMMARY TABLE ===')
  console.log('| Stage | Concurrency | Pass Rate | Wall (s) | Throughput | Login p95 | Create p95 | TTFT p95 | E2E p50 / p95 | Peak CPU / RAM / WorkerRSS | Peak Sbx Run/Q |')
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const s of stageReports) {
    console.log(
      `| ${s.name} | ${s.concurrency} | ${s.passedTasks}/${s.totalTasks} (${s.passRatePct}%) | ${s.wallTimeSec}s | ${s.throughputTasksPerMin}/m | ${s.loginP95Ms}ms | ${s.sessionCreateP95Ms}ms | ${s.ttftP95Ms}ms | ${s.e2eP50Ms}ms / ${s.e2eP95Ms}ms | ${s.telemetry.peakCpuPct}% / ${s.telemetry.peakMemPct}% / ${s.telemetry.peakWorkerRssMb}MB | ${s.telemetry.peakRunningSandboxes}/${s.telemetry.peakQueuedSandboxes} |`,
    )
  }
}

main().catch((err) => {
  console.error('[cluster-e2e-load] FATAL:', err)
  process.exit(1)
})
