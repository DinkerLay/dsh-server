import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildServiceAuthHeaders,
  classifySandboxProfile,
  RedisClusterBus,
  summarizeSandboxPools,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { SandboxExecutionQueue } from '@dsh-server/quota'
import {
  ClusterResourceCoordinator,
  createInitialPolicyState,
  evaluateResourcePolicy,
  readDefaultAutoscaleConfig,
  renderPrometheusMetrics,
} from '../apps/control-plane/src/resource-coordinator.js'
import { encodeFrame, FrameType, type SandboxStreamSpec } from '../apps/sandbox-runner/src/protocol.js'
import { runSandboxProxy } from '../apps/sandbox-runner/src/proxy-client.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import { TenantRemoteSandboxProvider } from '../apps/worker/src/seams/remote-sandbox-plugin.js'

const workerRequire = createRequire(path.resolve(process.cwd(), 'apps/worker/package.json'))
const { Context: CordisContext } = workerRequire('@deepseek-ai/cordis') as {
  Context: new () => { scope?: { dispose(): Promise<void> | void } }
}

const NATIVE_PROXY_BIN = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/dsh-sandbox-proxy')
const JS_PROXY_BIN = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/proxy-client.js')
const BWRAP_SCRIPT = path.resolve(process.cwd(), 'packages/sandbox/scripts/bwrap-runner.sh')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function makeHb(overrides: Partial<LiveNodeHeartbeat>): LiveNodeHeartbeat {
  const now = new Date().toISOString()
  return {
    nodeId: 'worker-1',
    nodeRole: 'worker',
    tenancyMode: 'multi',
    tier: 'shared',
    endpointUrl: 'http://worker-1:3081',
    hostname: 'host-8c16g',
    status: 'online',
    cpuCores: 8,
    cpuPct: 20,
    load1m: 1.0,
    memTotalMb: 16384,
    memUsedMb: 4096,
    memPct: 25,
    nodeRssMb: 220,
    eventLoopP99Ms: 10,
    activeUsers: 2,
    activeWs: 2,
    activeAgents: 1,
    activeSandboxes: 0,
    sandboxQueued: 0,
    version: '2.0.0',
    startedAt: now,
    updatedAt: now,
    ...overrides,
  }
}

interface ExecResult {
  code: number
  stdout: string
  stderr: string
  elapsedMs: number
}

function runNativeProxy(opts: {
  endpoints?: string[]
  endpointsRaw?: string
  host?: string
  port?: string | number
  spec: SandboxStreamSpec
  cwd: string
  env?: Record<string, string>
}): Promise<ExecResult> {
  const started = Date.now()
  const auth = buildServiceAuthHeaders()
  const specB64 = Buffer.from(JSON.stringify(opts.spec), 'utf8').toString('base64')
  const args: string[] = []
  if (opts.endpointsRaw !== undefined) {
    args.push('--endpoints', opts.endpointsRaw)
  } else if (opts.endpoints && opts.endpoints.length > 0) {
    args.push('--endpoints', opts.endpoints.join(','))
  }
  if (opts.host && opts.port !== undefined) {
    args.push('--host', opts.host, '--port', String(opts.port))
  }
  args.push(
    '--auth-ts',
    String(auth['x-dsh-service-ts'] ?? ''),
    '--auth-sig',
    String(auth['x-dsh-service-sig'] ?? ''),
    '--spec-b64',
    specB64,
  )
  return new Promise((resolve) => {
    const child = spawn(NATIVE_PROXY_BIN, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(opts.env ?? {}) },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
    })
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr, elapsedMs: Date.now() - started })
    })
  })
}

function runJsProxy(opts: {
  sandboxUrls: string[]
  userId: string
  username?: string
  workspaceRoot: string
  mode: 'read-only' | 'workspace-write'
  profile: 'light' | 'heavy'
  argv: string[]
  cwd: string
  usersRoot: string
  env?: Record<string, string>
}): Promise<ExecResult> {
  const started = Date.now()
  const args = [
    JS_PROXY_BIN,
    '--user',
    opts.userId,
    '--username',
    opts.username ?? opts.userId,
    '--workspace',
    opts.workspaceRoot,
    '--mode',
    opts.mode,
    '--profile',
    opts.profile,
    '--sandbox-urls',
    opts.sandboxUrls.join(','),
    '--',
    ...opts.argv,
  ]
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_USERS_ROOT: opts.usersRoot,
        ...(opts.env ?? {}),
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
    })
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr, elapsedMs: Date.now() - started })
    })
  })
}

async function fetchRunnerHealth(port: number): Promise<{
  ok: boolean
  sandboxProfile: string
  running: number
  queued: number
  queuedUsers: number
  totalAdmitted: number
  totalQueued: number
  totalTimedOut: number
  totalRejectedFull: number
}> {
  const res = await fetch(`http://127.0.0.1:${port}/health`)
  expect(res.ok).toBe(true)
  return (await res.json()) as {
    ok: boolean
    sandboxProfile: string
    running: number
    queued: number
    queuedUsers: number
    totalAdmitted: number
    totalQueued: number
    totalTimedOut: number
    totalRejectedFull: number
  }
}

describe('Sandbox Light/Heavy Tiers, Per-User RR Fair Queue, Spillover & Legacy Cleanup (L2 C1-C5)', () => {
  const prevSecret = process.env.DSH_INTERNAL_SECRET
  let tmpDir: string
  let dshHome: string
  let usersRoot: string
  let lightPort: number
  let heavyPort: number
  let fullPort: number
  let runnerLight: Awaited<ReturnType<typeof startSandboxRunnerServer>>
  let runnerHeavy: Awaited<ReturnType<typeof startSandboxRunnerServer>>
  let runnerFull: Awaited<ReturnType<typeof startSandboxRunnerServer>>

  beforeAll(async () => {
    process.env.DSH_INTERNAL_SECRET = 'sandbox-tiers-queue-test-secret-32c!'
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sbx-tiers-'))
    dshHome = path.join(tmpDir, 'dsh-home')
    usersRoot = path.join(tmpDir, 'users')
    await fs.mkdir(dshHome, { recursive: true })
    await fs.mkdir(path.join(usersRoot, 'userA', 'workspace'), { recursive: true })
    await fs.mkdir(path.join(usersRoot, 'userB', 'workspace'), { recursive: true })

    lightPort = await freePort()
    heavyPort = await freePort()
    fullPort = await freePort()

    runnerLight = await startSandboxRunnerServer({
      nodeId: 'sandbox-light-test',
      host: '127.0.0.1',
      port: lightPort,
      advertiseUrl: `http://127.0.0.1:${lightPort}`,
      dshHome,
      usersRoot,
      sandboxProfile: 'light',
      bwrapScript: BWRAP_SCRIPT,
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueued: 4,
      queueTimeoutMs: 15_000,
    })

    runnerHeavy = await startSandboxRunnerServer({
      nodeId: 'sandbox-heavy-test',
      host: '127.0.0.1',
      port: heavyPort,
      advertiseUrl: `http://127.0.0.1:${heavyPort}`,
      dshHome,
      usersRoot,
      sandboxProfile: 'heavy',
      bwrapScript: BWRAP_SCRIPT,
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 2,
      maxQueued: 4,
      queueTimeoutMs: 15_000,
    })

    runnerFull = await startSandboxRunnerServer({
      nodeId: 'sandbox-full-test',
      host: '127.0.0.1',
      port: fullPort,
      advertiseUrl: `http://127.0.0.1:${fullPort}`,
      dshHome,
      usersRoot,
      sandboxProfile: 'light',
      bwrapScript: BWRAP_SCRIPT,
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueued: 0,
      queueTimeoutMs: 5_000,
    })
  })

  afterAll(async () => {
    await runnerFull?.close()
    await runnerHeavy?.close()
    await runnerLight?.close()
    if (prevSecret === undefined) delete process.env.DSH_INTERNAL_SECRET
    else process.env.DSH_INTERNAL_SECRET = prevSecret
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('1. INV-3 Per-User Round-Robin Fair Queue prevents bursty-user starvation and enforces timeout, full, and abort bounds', async () => {
    const q = new SandboxExecutionQueue({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 4,
      maxQueuedGlobal: 8,
      queueTimeoutMs: 2_000,
    })

    const initialRelease = await q.acquire('userA')
    const order: string[] = []
    const releases: Array<() => void> = []

    // User A floods 3 queued commands BEFORE User B and User C arrive
    const pA1 = q.acquire('userA').then((rel) => {
      order.push('A1')
      releases.push(rel)
    })
    const pA2 = q.acquire('userA').then((rel) => {
      order.push('A2')
      releases.push(rel)
    })
    const pA3 = q.acquire('userA').then((rel) => {
      order.push('A3')
      releases.push(rel)
    })
    const pB1 = q.acquire('userB').then((rel) => {
      order.push('B1')
      releases.push(rel)
    })
    const pC1 = q.acquire('userC').then((rel) => {
      order.push('C1')
      releases.push(rel)
    })

    const snapQueued = q.getSnapshot()
    expect(snapQueued.running).toBe(1)
    expect(snapQueued.queued).toBe(5)
    expect(snapQueued.queuedUsers).toBe(3)
    expect(snapQueued.perUserQueued).toEqual({ userA: 3, userB: 1, userC: 1 })
    expect(snapQueued.totalQueued).toBe(5)

    // Release slots one at a time -> strict Round-Robin order: A1 -> B1 -> C1 -> A2 -> A3
    initialRelease()
    await pA1
    releases.shift()!()
    await pB1
    releases.shift()!()
    await pC1
    releases.shift()!()
    await pA2
    releases.shift()!()
    await pA3
    releases.shift()!()

    expect(order).toEqual(['A1', 'B1', 'C1', 'A2', 'A3'])
    const snapDone = q.getSnapshot()
    expect(snapDone.running).toBe(0)
    expect(snapDone.queued).toBe(0)
    expect(snapDone.queuedUsers).toBe(0)
    expect(snapDone.totalAdmitted).toBe(6)

    // Queue timeout & AbortSignal eviction
    const qShort = new SandboxExecutionQueue({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 2,
      queueTimeoutMs: 120,
    })
    const hold = await qShort.acquire('u1')
    const abortCtrl = new AbortController()
    const abortedPromise = qShort.acquire('u2', false, abortCtrl.signal)
    abortCtrl.abort()
    await expect(abortedPromise).rejects.toMatchObject({ code: 'SANDBOX_QUEUE_ABORTED' })
    expect(qShort.getSnapshot().queued).toBe(0)

    const timeoutPromise = qShort.acquire('u3')
    await expect(timeoutPromise).rejects.toMatchObject({ code: 'SANDBOX_QUEUE_TIMEOUT' })
    expect(qShort.getSnapshot().totalTimedOut).toBe(1)
    expect(qShort.getSnapshot().queued).toBe(0)
    hold()

    // maxQueuedGlobal=0 rejects immediately with SANDBOX_QUEUE_FULL
    const qZero = new SandboxExecutionQueue({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 0,
      queueTimeoutMs: 500,
    })
    const holdZero = await qZero.acquire('u1')
    expect(qZero.canStart('u2')).toBe(false)
    expect(qZero.canEnqueue()).toBe(false)
    await expect(qZero.acquire('u2')).rejects.toMatchObject({ code: 'SANDBOX_QUEUE_FULL' })
    expect(qZero.getSnapshot().totalRejectedFull).toBe(1)
    holdZero()
  })

  it('2. INV-2 Classifier & Strict Heavy Safety: heavy NEVER routes to light; light prefers light and spills over to heavy', async () => {
    // Light workloads
    expect(classifySandboxProfile(['/usr/bin/env', 'bash', '-c', 'ls -la && jq . summary.json'])).toBe('light')
    expect(
      classifySandboxProfile(['bash', '-lc', 'python3 -c "import json, math; print(round(1000 * 1.07 ** 5, 2))"']),
    ).toBe('light')
    expect(classifySandboxProfile(['bash', '-lc', 'node -e "console.log(JSON.stringify({ok: true}))"'])).toBe('light')
    expect(classifySandboxProfile(['git', 'status', '-s'])).toBe('light')

    // Heavy workloads
    expect(classifySandboxProfile(['bash', '-lc', 'g++ -O2 main.cpp -o main && ./main'])).toBe('heavy')
    expect(classifySandboxProfile(['bash', '-lc', 'pytest -q tests/test_core.py'])).toBe('heavy')
    expect(
      classifySandboxProfile(['bash', '-lc', 'python3 -c "import numpy as np, pandas as pd; print(np.zeros(4))"']),
    ).toBe('heavy')
    expect(classifySandboxProfile(['bash', '-lc', 'git clone /opt/swe-repos/pydata__xarray.git repo'])).toBe('heavy')
    expect(classifySandboxProfile(['bash', '-lc', 'npx tsc --noEmit && vite build'])).toBe('heavy')
    expect(classifySandboxProfile(['/usr/bin/env', 'bash', '-c', 'PYTHONPATH=. python3 "test_step_1.py"'])).toBe('heavy')
    // Bare persistent interactive shells conservatively route heavy
    expect(classifySandboxProfile(['/bin/bash', '--norc', '--noprofile'])).toBe('heavy')
    // Large inline script (>6KB) conservatively routes heavy
    expect(classifySandboxProfile(['bash', '-lc', `echo "${'x'.repeat(6_200)}"`])).toBe('heavy')
    // Explicit override takes precedence
    expect(classifySandboxProfile(['ls'], { forceProfile: 'heavy' })).toBe('heavy')

    const bus = new RedisClusterBus(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379')
    try {
      const lightNode = makeHb({
        nodeId: 'sandbox-light-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'light',
        endpointUrl: 'http://10.168.0.10:4103',
        activeSandboxes: 2,
        sandboxQueued: 0,
        metadata: {
          sandboxProfile: 'light',
          limits: { maxConcurrentGlobal: 24, maxQueuedGlobal: 128 },
          totalAdmitted: 120,
          totalQueued: 3,
          queueWaitP95Ms: 12,
        },
      })
      const heavyNode1 = makeHb({
        nodeId: 'sandbox-heavy-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        endpointUrl: 'http://10.168.0.10:4101',
        activeSandboxes: 4,
        sandboxQueued: 1,
        metadata: {
          sandboxProfile: 'heavy',
          limits: { maxConcurrentGlobal: 10, maxQueuedGlobal: 96 },
          totalAdmitted: 55,
          totalQueued: 11,
          queueWaitP95Ms: 420,
        },
      })
      const heavyNode2 = makeHb({
        nodeId: 'sandbox-heavy-2',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        endpointUrl: 'http://10.168.0.10:4102',
        activeSandboxes: 1,
        sandboxQueued: 0,
        metadata: {
          sandboxProfile: 'heavy',
          limits: { maxConcurrentGlobal: 10, maxQueuedGlobal: 96 },
          totalAdmitted: 40,
          totalQueued: 2,
          queueWaitP95Ms: 80,
        },
      })

      // INV-S3: By default, Light stays strictly inside online Light pool (zero spillover into Heavy)
      const lightIsolated = bus.rankSandboxNodes([heavyNode1, lightNode, heavyNode2], { profile: 'light' })
      expect(lightIsolated.map((n) => n.nodeId)).toEqual(['sandbox-light-1'])
      // Explicit allowLightFallbackToHeavy: true appends heavy peers ordered by load for opt-in spillover
      const lightCandidates = bus.rankSandboxNodes([heavyNode1, lightNode, heavyNode2], {
        profile: 'light',
        allowLightFallbackToHeavy: true,
      })
      expect(lightCandidates.map((n) => n.nodeId)).toEqual(['sandbox-light-1', 'sandbox-heavy-2', 'sandbox-heavy-1'])
      // When ZERO light nodes exist, light automatically falls back to heavy peers
      const lightNoLightNodes = bus.rankSandboxNodes([heavyNode1, heavyNode2], { profile: 'light' })
      expect(lightNoLightNodes.map((n) => n.nodeId)).toEqual(['sandbox-heavy-2', 'sandbox-heavy-1'])

      // Heavy strictly filters to heavy nodes ONLY (NEVER includes sandbox-light-1)
      const heavyCandidates = bus.rankSandboxNodes([lightNode, heavyNode1, heavyNode2], { profile: 'heavy' })
      expect(heavyCandidates.map((n) => n.nodeId)).toEqual(['sandbox-heavy-2', 'sandbox-heavy-1'])

      // Fail-closed: if ONLY light nodes exist, heavy returns []
      expect(bus.rankSandboxNodes([lightNode], { profile: 'heavy' })).toEqual([])

      // Pool summary aggregation
      const pools = summarizeSandboxPools([lightNode, heavyNode1, heavyNode2])
      expect(pools.light).toMatchObject({
        onlineNodes: 1,
        running: 2,
        capacity: 24,
        queued: 0,
        maxQueued: 128,
        totalAdmitted: 120,
        totalQueued: 3,
        queueWaitP95Ms: 12,
      })
      expect(pools.heavy).toMatchObject({
        onlineNodes: 2,
        running: 5,
        capacity: 20,
        queued: 1,
        maxQueued: 192,
        totalAdmitted: 95,
        totalQueued: 13,
        queueWaitP95Ms: 420,
      })
      expect(pools.totalCapacity).toBe(44)
    } finally {
      await bus.close()
    }
  })

  it('3. INV-3 Pre-Upgrade Cross-Node Spillover, Fair Queue Fallback, 409 Profile Guard & 429 Full Counter (Real Native C + JS Proxies)', async () => {
    const wsA = path.join(usersRoot, 'userA', 'workspace')
    const wsB = path.join(usersRoot, 'userB', 'workspace')

    // 3A. Defense-in-depth 409 profile-mismatch: heavy command sent ONLY to light runner MUST fail 409
    const rejected409 = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'heavy',
        argv: ['bash', '-lc', 'echo SHOULD_NOT_RUN_ON_LIGHT'],
        allowNetwork: false,
      },
    })
    expect(rejected409.code).toBe(126)
    expect(rejected409.stderr).toContain('409')

    // Heavy command with [light, heavy] endpoints skips 409 on light and succeeds on heavy
    const spilloverFrom409 = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`, `127.0.0.1:${heavyPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'heavy',
        argv: ['bash', '-lc', 'echo HEAVY_OK_AFTER_409'],
        allowNetwork: false,
      },
    })
    expect(spilloverFrom409.code).toBe(0)
    expect(spilloverFrom409.stdout.trim()).toBe('HEAVY_OK_AFTER_409')

    // 3B. Pass 1 Work-Stealing Spillover: saturate runnerLight (1/1 slot) for 2.2s, then run light commands via
    // BOTH native C proxy AND JS proxy with [light, heavy] -> both must hop in <1.5s without waiting for sleep!
    const heavyBefore = await fetchRunnerHealth(heavyPort)
    const blockerLight = runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'sleep 2.2 && echo BLOCKER_DONE'],
        allowNetwork: false,
      },
    })
    // Wait until runnerLight actually holds 1 running slot
    let lightSat = false
    for (let i = 0; i < 40; i++) {
      const h = await fetchRunnerHealth(lightPort)
      if (h.running >= 1) {
        lightSat = true
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(lightSat).toBe(true)

    const [nativeSpill, jsSpill] = await Promise.all([
      runNativeProxy({
        endpoints: [`127.0.0.1:${lightPort}`, `127.0.0.1:${heavyPort}`],
        cwd: wsB,
        spec: {
          userId: 'userB',
          username: 'userB',
          workspaceRoot: wsB,
          cwd: wsB,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo NATIVE_SPILL_OK'],
          allowNetwork: false,
        },
      }),
      runJsProxy({
        sandboxUrls: [`http://127.0.0.1:${lightPort}`, `http://127.0.0.1:${heavyPort}`],
        userId: 'userB',
        workspaceRoot: wsB,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'echo JS_SPILL_OK'],
        cwd: wsB,
        usersRoot,
      }),
    ])
    expect(nativeSpill.code).toBe(0)
    expect(nativeSpill.stdout.trim()).toBe('NATIVE_SPILL_OK')
    expect(nativeSpill.elapsedMs).toBeLessThan(1_500)

    expect(jsSpill.code).toBe(0)
    expect(jsSpill.stdout.trim()).toBe('JS_SPILL_OK')
    expect(jsSpill.elapsedMs).toBeLessThan(1_500)

    const heavyAfterSpill = await fetchRunnerHealth(heavyPort)
    expect(heavyAfterSpill.totalAdmitted).toBeGreaterThanOrEqual(heavyBefore.totalAdmitted + 2)

    const blockerRes = await blockerLight
    expect(blockerRes.code).toBe(0)

    // 3C. Pass 2 Fair Queue Admission when ALL candidates are saturated (light 1/1 + heavy 2/2)
    const lightBeforeQ = await fetchRunnerHealth(lightPort)
    const heavyBeforeQ = await fetchRunnerHealth(heavyPort)
    const sat1 = runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'sleep 1.0 && echo SAT_L'],
        allowNetwork: false,
      },
    })
    const sat2 = runNativeProxy({
      endpoints: [`127.0.0.1:${heavyPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'heavy',
        argv: ['bash', '-lc', 'sleep 1.0 && echo SAT_H1'],
        allowNetwork: false,
      },
    })
    const sat3 = runNativeProxy({
      endpoints: [`127.0.0.1:${heavyPort}`],
      cwd: wsB,
      spec: {
        userId: 'userB',
        workspaceRoot: wsB,
        cwd: wsB,
        mode: 'read-only',
        profile: 'heavy',
        argv: ['bash', '-lc', 'sleep 1.0 && echo SAT_H2'],
        allowNetwork: false,
      },
    })
    let bothSat = false
    for (let i = 0; i < 40; i++) {
      const [hl, hh] = await Promise.all([fetchRunnerHealth(lightPort), fetchRunnerHealth(heavyPort)])
      if (hl.running >= 1 && hh.running >= 2) {
        bothSat = true
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(bothSat).toBe(true)

    const queuedTask = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`, `127.0.0.1:${heavyPort}`],
      cwd: wsB,
      spec: {
        userId: 'userB',
        workspaceRoot: wsB,
        cwd: wsB,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'echo QUEUED_PASS2_OK'],
        allowNetwork: false,
      },
    })
    expect(queuedTask.code).toBe(0)
    expect(queuedTask.stdout.trim()).toBe('QUEUED_PASS2_OK')
    await Promise.all([sat1, sat2, sat3])

    const [lightAfterQ, heavyAfterQ] = await Promise.all([fetchRunnerHealth(lightPort), fetchRunnerHealth(heavyPort)])
    expect(
      lightAfterQ.totalQueued - lightBeforeQ.totalQueued + (heavyAfterQ.totalQueued - heavyBeforeQ.totalQueued),
    ).toBeGreaterThanOrEqual(1)

    // 3D. Pre-upgrade 429 full increments totalRejectedFull on single-node overflow (maxQueued=0)
    const fullBefore = await fetchRunnerHealth(fullPort)
    const holdFull = runNativeProxy({
      endpoints: [`127.0.0.1:${fullPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'sleep 1.2 && echo FULL_HOLD_DONE'],
        allowNetwork: false,
      },
    })
    let fullSat = false
    for (let i = 0; i < 40; i++) {
      const hf = await fetchRunnerHealth(fullPort)
      if (hf.running >= 1) {
        fullSat = true
        break
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(fullSat).toBe(true)
    const rejected429 = await runNativeProxy({
      endpoints: [`127.0.0.1:${fullPort}`],
      cwd: wsB,
      env: { DSH_SANDBOX_RETRY_BUDGET_MS: '0' },
      spec: {
        userId: 'userB',
        workspaceRoot: wsB,
        cwd: wsB,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'echo SHOULD_429'],
        allowNetwork: false,
      },
    })
    expect(rejected429.code).toBe(75)
    expect(rejected429.stderr).toContain('429')
    expect(rejected429.stderr).toContain('dsh-sandbox-busy:')
    expect(rejected429.stderr).not.toContain('dsh-sandbox-proxy:')
    const fullAfter = await fetchRunnerHealth(fullPort)
    expect(fullAfter.totalRejectedFull).toBe(fullBefore.totalRejectedFull + 1)
    await holdFull
  }, 25_000)

  it('4. INV-4 Same-User Cross-Sandbox Workspace Continuity (light -> heavy) + Strict Cross-User Isolation', async () => {
    const wsA = path.join(usersRoot, 'userA', 'workspace')
    const wsB = path.join(usersRoot, 'userB', 'workspace')

    // Step 1: User A executes a LIGHT task on runnerLight creating a file in their workspace
    const stepLight = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'workspace-write',
        profile: 'light',
        argv: ['bash', '-lc', 'printf "step1-from-light\\n" > shared_flow.txt && pwd'],
        allowNetwork: false,
      },
    })
    expect(stepLight.code).toBe(0)

    // Step 2: User A immediately executes a HEAVY task on physically separate runnerHeavy -> sees exact same directory & file!
    const stepHeavy = await runNativeProxy({
      endpoints: [`127.0.0.1:${heavyPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'workspace-write',
        profile: 'heavy',
        argv: ['bash', '-lc', 'printf "step2-from-heavy\\n" >> shared_flow.txt && cat shared_flow.txt'],
        allowNetwork: false,
      },
    })
    expect(stepHeavy.code).toBe(0)
    expect(stepHeavy.stdout.trim()).toBe('step1-from-light\nstep2-from-heavy')

    // Step 3: User B runs in their own bwrap sandbox and attempts to read User A's workspace -> physically blocked!
    const probeCrossUser = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsB,
      spec: {
        userId: 'userB',
        username: 'userB',
        workspaceRoot: wsB,
        cwd: wsB,
        mode: 'workspace-write',
        profile: 'light',
        argv: ['bash', '-lc', `cat "${path.join(wsA, 'shared_flow.txt')}" 2>&1 || echo BLOCKED_CROSS_USER`],
        allowNetwork: false,
      },
    })
    expect(probeCrossUser.code).toBe(0)
    expect(probeCrossUser.stdout).not.toContain('step1-from-light')
    expect(probeCrossUser.stdout).not.toContain('step2-from-heavy')
    expect(probeCrossUser.stdout).toContain('BLOCKED_CROSS_USER')
  })

  it('5. INV-5 Profile-Aware Autoscaler scales light and heavy pools independently without clamping light to heavy base', () => {
    const cfg = readDefaultAutoscaleConfig()
    const baseWorkers = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', eventLoopP99Ms: 12, cpuPct: 20, memPct: 30 }),
      makeHb({ nodeId: 'worker-2', nodeRole: 'worker', eventLoopP99Ms: 14, cpuPct: 22, memPct: 30 }),
    ]

    // 5A. Heavy under pressure while Light is idle -> ONLY heavy scales up (6 -> 8); light stays untouched (null)
    const heavyBusyDec = evaluateResourcePolicy({
      now: 1_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...baseWorkers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 3,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 6 } },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          activeSandboxes: 6,
          sandboxQueued: 3,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 2 } },
        }),
      ],
    })
    expect(heavyBusyDec.regime).toBe('sandbox_pressure')
    expect(heavyBusyDec.sandboxTargetGlobal).toBe(8)
    expect(heavyBusyDec.lightSandboxTargetGlobal ?? null).toBeNull()

    // 5B. Balanced idle cluster -> NEVER clamps sandbox-light-1 (16) down to heavy's base (6)!
    const idleDec = evaluateResourcePolicy({
      now: 2_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...baseWorkers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 6 } },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 2 } },
        }),
      ],
    })
    expect(idleDec.regime).toBe('balanced')
    expect(idleDec.sandboxTargetGlobal).toBeNull()
    expect(idleDec.lightSandboxTargetGlobal ?? null).toBeNull()

    // 5C. Light under pressure while Heavy is idle -> scales ONLY light up (16 -> 20)
    const lightBusyDec = evaluateResourcePolicy({
      now: 3_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...baseWorkers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 16,
          sandboxQueued: 6,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 6 } },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          activeSandboxes: 1,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 2 } },
        }),
      ],
    })
    expect(lightBusyDec.regime).toBe('sandbox_pressure')
    expect(lightBusyDec.lightSandboxTargetGlobal).toBe(20)
    expect(lightBusyDec.sandboxTargetGlobal).toBeNull()
  })

  it('6. INV-1 Legacy in-repo mock-llm & old dataset files are physically deleted and rejected by CLI', async () => {
    const legacyPaths = [
      'benchmarks/mock-llm-server.ts',
      'benchmarks/realistic-workloads.ts',
      'benchmarks/tbench-trajectories.ts',
      'benchmarks/sync-datasets.py',
      'benchmarks/sync-terminal-bench.ts',
      'benchmarks/unified-catalog.ts',
      'benchmarks/datasets',
    ]
    for (const rel of legacyPaths) {
      const exists = await fs
        .access(path.resolve(process.cwd(), rel))
        .then(() => true)
        .catch(() => false)
      expect(exists, `Legacy file ${rel} must be physically removed (INV-1)`).toBe(false)
    }

    const legacyCliCheck = await new Promise<ExecResult>((resolve) => {
      const started = Date.now()
      const child = spawn(
        'npx',
        ['tsx', 'benchmarks/cluster-e2e-load.ts', '--workload=catalog'],
        { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')))
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr, elapsedMs: Date.now() - started }))
    })
    expect(legacyCliCheck.code).not.toBe(0)
    expect(legacyCliCheck.stderr).toContain('Legacy --workload=catalog was removed')
  })

  it('7. Round-1 C5 Regressions (P0-1, P0-2, P1-4): proxy timeout failover, SIGTERM cancel, 512KB stdout integrity, single-packet 101+EXIT leak check, IPv6, and strict X-Dsh-Retryable', async () => {
    const wsA = path.join(usersRoot, 'userA', 'workspace')
    const socketsToClose = new Set<net.Socket>()
    const serversToClose: net.Server[] = []
    const startRawTcp = (
      host: string,
      onConn: (sock: net.Socket) => void,
    ): Promise<{ server: net.Server; port: number }> =>
      new Promise((resolve, reject) => {
        const srv = net.createServer((sock) => {
          socketsToClose.add(sock)
          sock.on('close', () => socketsToClose.delete(sock))
          onConn(sock)
        })
        srv.once('error', reject)
        srv.listen(0, host, () => {
          serversToClose.push(srv)
          const addr = srv.address()
          resolve({ server: srv, port: typeof addr === 'object' && addr ? addr.port : 0 })
        })
      })

    try {
      // 7A. P0-1: Stalled/blackhole candidate #1 fails over cleanly to healthy candidate #2 in BOTH Native C and JS proxies
      const stalled = await startRawTcp('127.0.0.1', () => {
        // Accept TCP and deliberately never write HTTP headers
      })
      const [cFailover, jsFailover] = await Promise.all([
        runNativeProxy({
          endpoints: [`127.0.0.1:${stalled.port}`, `127.0.0.1:${lightPort}`],
          cwd: wsA,
          env: { DSH_SANDBOX_HANDSHAKE_TIMEOUT_MS: '350' },
          spec: {
            userId: 'userA',
            workspaceRoot: wsA,
            cwd: wsA,
            mode: 'read-only',
            profile: 'light',
            argv: ['bash', '-lc', 'echo C_STALL_FAILOVER_OK'],
            allowNetwork: false,
          },
        }),
        runJsProxy({
          sandboxUrls: [`http://127.0.0.1:${stalled.port}`, `http://127.0.0.1:${lightPort}`],
          userId: 'userA',
          workspaceRoot: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo JS_STALL_FAILOVER_OK'],
          cwd: wsA,
          usersRoot,
          env: { DSH_SANDBOX_HANDSHAKE_TIMEOUT_MS: '350' },
        }),
      ])
      expect(cFailover.code).toBe(0)
      expect(cFailover.stdout.trim()).toBe('C_STALL_FAILOVER_OK')
      expect(cFailover.elapsedMs).toBeLessThan(2_000)

      expect(jsFailover.code).toBe(0)
      expect(jsFailover.stdout.trim()).toBe('JS_STALL_FAILOVER_OK')
      expect(jsFailover.elapsedMs).toBeLessThan(2_000)

      // 7B. P0-1: Native C proxy honors SIGTERM promptly during stalled handshake (never hangs on EINTR)
      const auth = buildServiceAuthHeaders()
      const sigSpecB64 = Buffer.from(
        JSON.stringify({
          userId: 'userA',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo never'],
          allowNetwork: false,
        }),
        'utf8',
      ).toString('base64')
      const sigOutcome = await new Promise<{ code: number | null; signal: string | null; ms: number }>((resolve) => {
        const started = Date.now()
        const child = spawn(
          NATIVE_PROXY_BIN,
          [
            '--endpoints',
            `127.0.0.1:${stalled.port}`,
            '--auth-ts',
            String(auth['x-dsh-service-ts'] ?? ''),
            '--auth-sig',
            String(auth['x-dsh-service-sig'] ?? ''),
            '--spec-b64',
            sigSpecB64,
          ],
          {
            cwd: wsA,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, DSH_SANDBOX_HANDSHAKE_TIMEOUT_MS: '5000' },
          },
        )
        setTimeout(() => child.kill('SIGTERM'), 150)
        child.on('close', (code, signal) => resolve({ code, signal, ms: Date.now() - started }))
      })
      expect(sigOutcome.ms).toBeLessThan(1_500)
      expect(sigOutcome.code === 143 || sigOutcome.signal === 'SIGTERM').toBe(true)

      // 7C. P0-2: 512 KiB stdout integrity in BOTH Native C and JS proxy (zero truncation on exit!)
      const bigBytes = 512 * 1024
      const [cBig, jsBig] = await Promise.all([
        runNativeProxy({
          endpoints: [`127.0.0.1:${lightPort}`],
          cwd: wsA,
          spec: {
            userId: 'userA',
            workspaceRoot: wsA,
            cwd: wsA,
            mode: 'read-only',
            profile: 'light',
            argv: ['node', '-e', `process.stdout.write('A'.repeat(${bigBytes}))`],
            allowNetwork: false,
          },
        }),
        runJsProxy({
          sandboxUrls: [`http://127.0.0.1:${lightPort}`],
          userId: 'userA',
          workspaceRoot: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['node', '-e', `process.stdout.write('A'.repeat(${bigBytes}))`],
          cwd: wsA,
          usersRoot,
        }),
      ])
      expect(cBig.code).toBe(0)
      expect(cBig.stdout.length).toBe(bigBytes)
      expect(jsBig.code).toBe(0)
      expect(jsBig.stdout.length).toBe(bigBytes)

      // 7D. P0-2: Single-packet 101+STDOUT+EXIT in-process JS proxy leaves zero SIGTERM listeners & paused stdin + accepts bare host:port
      const oneShot = await startRawTcp('127.0.0.1', (sock) => {
        sock.once('data', () => {
          const hdr = Buffer.from(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: dsh-sandbox\r\nConnection: Upgrade\r\n\r\n',
            'utf8',
          )
          const fOut = encodeFrame(FrameType.STDOUT, Buffer.from('ONE_SHOT_OK\n'))
          const fExit = encodeFrame(FrameType.EXIT, JSON.stringify({ code: 0 }))
          sock.write(Buffer.concat([hdr, fOut, fExit]))
          sock.end()
        })
      })
      const sigtermBefore = process.listenerCount('SIGTERM')
      const oneShotCode = await runSandboxProxy([
        '--user',
        'userA',
        '--workspace',
        wsA,
        '--mode',
        'read-only',
        '--profile',
        'light',
        '--sandbox-urls',
        `127.0.0.1:${oneShot.port}`,
        '--',
        'echo',
        'one-shot',
      ])
      expect(oneShotCode).toBe(0)
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
      expect(process.stdin.isPaused()).toBe(true)

      // 7E. P1-4: Native C proxy comma+space endpoints, case-insensitive X-DSH-RETRYABLE: 1, and non-substring 400 X-Dsh-Retryable: 10
      const upperRetry = await startRawTcp('127.0.0.1', (sock) => {
        sock.once('data', () => {
          sock.end('HTTP/1.1 500 Internal Server Error\r\nX-DSH-RETRYABLE: 1\r\nConnection: close\r\n\r\n')
        })
      })
      const spacedFailover = await runNativeProxy({
        endpointsRaw: `127.0.0.1:${upperRetry.port}, 127.0.0.1:${lightPort}`,
        cwd: wsA,
        spec: {
          userId: 'userA',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo UPPER_RETRY_AND_SPACE_OK'],
          allowNetwork: false,
        },
      })
      expect(spacedFailover.code).toBe(0)
      expect(spacedFailover.stdout.trim()).toBe('UPPER_RETRY_AND_SPACE_OK')

      let bad400Hits = 0
      const bad400 = await startRawTcp('127.0.0.1', (sock) => {
        sock.once('data', () => {
          bad400Hits++
          sock.end('HTTP/1.1 400 Bad Request\r\nX-Dsh-Retryable: 10\r\nConnection: close\r\n\r\n')
        })
      })
      const fatal400 = await runNativeProxy({
        endpoints: [`127.0.0.1:${bad400.port}`, `127.0.0.1:${lightPort}`],
        cwd: wsA,
        spec: {
          userId: 'userA',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo SHOULD_NOT_RETRY'],
          allowNetwork: false,
        },
      })
      expect(fatal400.code).toBe(126)
      expect(bad400Hits).toBe(1)

      // 7F. P1-4: IPv6 `--host [::1]` and `--endpoints [::1]:port` emit RFC-valid `Host: [::1]:port`
      const observedHosts: string[] = []
      const ipv6Srv = await startRawTcp('::1', (sock) => {
        sock.once('data', (buf) => {
          const m = /^Host:\s*(.+)$/im.exec(buf.toString('utf8'))
          if (m) observedHosts.push(m[1]!.trim())
          const hdr = Buffer.from(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: dsh-sandbox\r\nConnection: Upgrade\r\n\r\n',
            'utf8',
          )
          sock.write(Buffer.concat([hdr, encodeFrame(FrameType.EXIT, JSON.stringify({ code: 0 }))]))
          sock.end()
        })
      })
      const ipv6EpRes = await runNativeProxy({
        endpoints: [`[::1]:${ipv6Srv.port}`],
        cwd: wsA,
        spec: {
          userId: 'userA',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['echo', 'ipv6-ep'],
          allowNetwork: false,
        },
      })
      const ipv6HostRes = await runNativeProxy({
        host: '[::1]',
        port: ipv6Srv.port,
        cwd: wsA,
        spec: {
          userId: 'userA',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['echo', 'ipv6-host'],
          allowNetwork: false,
        },
      })
      expect(ipv6EpRes.code).toBe(0)
      expect(ipv6HostRes.code).toBe(0)
      expect(observedHosts).toEqual([`[::1]:${ipv6Srv.port}`, `[::1]:${ipv6Srv.port}`])
    } finally {
      for (const s of socketsToClose) s.destroy()
      await Promise.all(serversToClose.map((srv) => new Promise<void>((r) => srv.close(() => r()))))
    }
  }, 25_000)

  it('8. Round-1 C5 Regressions (P1-1, P2-1, P2-2): classifier completeness, omitted-profile 409 defense, per-user cap RR & empty userId, and NaN/0 pool summary', async () => {
    const wsA = path.join(usersRoot, 'userA', 'workspace')

    // P1-1 & INV-S3: Genuine compute-heavy compilers, test suites, pip installs, and opaque .py/.sh scripts route HEAVY;
    // trivial inline version/import probes route LIGHT because Light & Heavy share the identical unified image!
    const heavyCmds: string[][] = [
      ['bash', '-lc', '/usr/bin/g++ -O2 main.cpp -o main'],
      ['bash', '-lc', '/usr/bin/pytest -q'],
      ['bash', '-lc', './node_modules/.bin/tsc --noEmit'],
      ['bash', '-lc', 'CC=gcc ./configure'],
      ['bash', '-lc', 'cc -O2 main.c -o main'],
      ['bash', '-lc', 'python3 -m pip install -q requests'],
      ['bash', '-lc', 'python3 solution.py'],
      ['bash', '-lc', 'bash solve_task.sh'],
    ]
    for (const argv of heavyCmds) {
      expect(classifySandboxProfile(argv), `Expected heavy for ${argv.join(' ')}`).toBe('heavy')
    }
    // Inline stdlib python3 -c / python3 - <<'EOF' and import probes remain light
    expect(classifySandboxProfile(['bash', '-lc', "python3 - report.md <<'EOF'\nimport json\nEOF"])).toBe('light')
    expect(
      classifySandboxProfile(['bash', '-lc', 'python3 -c "import bs4, requests, pytz; print(requests.__version__)"']),
    ).toBe('light')

    // P1-R2-1 C5: O(N) ReDoS immunity on slash-heavy commands (<20ms instead of 326ms quadratic stall)
    const tRedos = Date.now()
    expect(classifySandboxProfile(['bash', '-lc', '/'.repeat(5_950)])).toBe('light')
    expect(classifySandboxProfile(['bash', '-lc', 'a/'.repeat(2_950)])).toBe('light')
    expect(Date.now() - tRedos).toBeLessThan(20)

    // P1-1: Light runner rejects genuine heavy argv with 409 even when `spec.profile` is OMITTED!
    const omittedProfile409 = await runNativeProxy({
      endpoints: [`127.0.0.1:${lightPort}`],
      cwd: wsA,
      spec: {
        userId: 'userA',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        argv: ['bash', '-lc', 'echo BYPASS && g++ -O2 main.cpp -o main'],
        allowNetwork: false,
      },
    })
    expect(omittedProfile409.code).toBe(126)
    expect(omittedProfile409.stderr).toContain('409')

    // P2-1: Per-user cap active RR fairness + updateLimits(0, 80) + empty-string userId does not starve siblings
    const q = new SandboxExecutionQueue({
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 8,
      queueTimeoutMs: 2_000,
    })
    const relA = await q.acquire('userA')
    const relB = await q.acquire('userB')
    const order: string[] = []
    const pA2 = q.acquire('userA').then((rel) => {
      order.push('A2')
      rel()
    })
    const pB2 = q.acquire('userB').then((rel) => {
      order.push('B2')
      rel()
    })
    const pC1 = q.acquire('userC').then((rel) => {
      order.push('C1')
      rel()
    })
    // Release userB's slot -> userA is still at per-user cap (1/1), so drain() must skip userA's else-branch cleanly!
    relB()
    await new Promise((r) => setTimeout(r, 20))
    relA()
    await Promise.all([pA2, pB2, pC1])
    expect(order).toContain('C1')

    const updated = q.updateLimits({ maxQueuedGlobal: 0, queueTimeoutMs: 120 })
    expect(updated.maxQueuedGlobal).toBe(0)
    expect(updated.queueTimeoutMs).toBe(120)

    const qEmpty = new SandboxExecutionQueue({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 4,
      queueTimeoutMs: 500,
    })
    const holdEmpty = await qEmpty.acquire('holder')
    const pBlank = qEmpty.acquire('').then((r) => r())
    const pSibling = qEmpty.acquire('userB').then((r) => r())
    holdEmpty()
    await Promise.all([pBlank, pSibling])

    // P2-2: summarizeSandboxPools guards NaN capacity and preserves maxQueuedGlobal=0
    const poolsEdge = summarizeSandboxPools([
      makeHb({
        nodeId: 'sbx-edge',
        nodeRole: 'sandbox',
        sandboxProfile: 'light',
        metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: Number.NaN, maxQueuedGlobal: 0 } },
      }),
    ])
    expect(Number.isFinite(poolsEdge.light.capacity)).toBe(true)
    expect(poolsEdge.light.capacity).toBe(16)
    expect(poolsEdge.light.maxQueued).toBe(0)
  })

  it('9. Round-1 C5 Regressions (P1-5): TenantRemoteSandboxProvider fail-closed on 0 sandboxes, metadata profile diagnostics, blank URL rejection, and IPv6 --host', async () => {
    const wsA = path.join(usersRoot, 'userA', 'workspace')
    const ctxs: Array<{ scope?: { dispose(): Promise<void> | void } }> = []
    const makeProvider = (
      opts: ConstructorParameters<typeof TenantRemoteSandboxProvider>[1],
    ): TenantRemoteSandboxProvider => {
      const c = new CordisContext()
      ctxs.push(c)
      return new TenantRemoteSandboxProvider(c as never, opts)
    }
    try {
      // Zero sandboxes in Redis -> heavy MUST fail closed even if static sandboxPoolUrl is set!
      const zeroBus = {
        pickSandboxCandidates: async () => [],
        listLiveNodes: async () => [],
      } as unknown as RedisClusterBus
      const provZero = makeProvider({
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        allowNetwork: false,
        bus: zeroBus,
        sandboxPoolUrl: 'http://sandbox-light-1:4103',
      })
      await expect(
        provZero.confine(['bash', '-c', 'pytest -q'], { mode: 'workspace-write', workspaceRoot: wsA }),
      ).rejects.toThrow(/No online heavy sandbox nodes available/)

      // Metadata-only light node reported accurately as `:light(online)`
      const lightOnlyBus = {
        pickSandboxCandidates: async () => [],
        listLiveNodes: async () => [
          makeHb({
            nodeId: 'sbx-meta-light',
            nodeRole: 'sandbox',
            sandboxProfile: undefined,
            status: 'online',
            metadata: { sandboxProfile: 'light' },
          }),
        ],
      } as unknown as RedisClusterBus
      const provMeta = makeProvider({
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        allowNetwork: false,
        bus: lightOnlyBus,
      })
      await expect(
        provMeta.confine(['bash', '-c', 'g++ main.cpp'], { mode: 'workspace-write', workspaceRoot: wsA }),
      ).rejects.toThrow(/sbx-meta-light:light\(online\)/)

      // Blank sandboxPoolUrl fails cleanly (never crashes with Invalid URL)
      const provBlank = makeProvider({
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        allowNetwork: false,
        sandboxPoolUrl: ' , ',
      })
      await expect(
        provBlank.confine(['bash', '-c', 'ls'], { mode: 'read-only', workspaceRoot: wsA }),
      ).rejects.toThrow(/no valid endpoints/)

      // IPv6 sandboxPoolUrl strips brackets for --host and keeps [::1]:port for --endpoints
      const provIpv6 = makeProvider({
        userId: 'userA',
        username: 'userA',
        workspaceRoot: wsA,
        allowNetwork: false,
        sandboxPoolUrl: 'http://[::1]:4103',
      })
      const confined = await provIpv6.confine(['bash', '-c', 'ls'], { mode: 'read-only', workspaceRoot: wsA })
      const hostIdx = confined.argv.indexOf('--host')
      const epIdx = confined.argv.indexOf('--endpoints')
      expect(confined.argv[hostIdx + 1]).toBe('::1')
      expect(confined.argv[epIdx + 1]).toBe('[::1]:4103')
    } finally {
      await Promise.all(ctxs.map((c) => c.scope?.dispose()))
    }
  })

  it('10. Round-1 C5 Regressions (P1-2, P1-3, P2-2): lightSandbox* updateConfig, cross-tier queueWaitP95 isolation, shared-host worker_pressure reclaim, saturated light & light-only contention, and Prometheus profile label', () => {
    const baseCfg = readDefaultAutoscaleConfig()
    const workers = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', eventLoopP99Ms: 10, cpuPct: 20, memPct: 30 }),
      makeHb({ nodeId: 'worker-2', nodeRole: 'worker', eventLoopP99Ms: 12, cpuPct: 20, memPct: 30 }),
    ]

    // P1-2(1): ClusterResourceCoordinator.updateConfig persists all 5 lightSandbox* fields & clamps inverted bounds
    const coord = new ClusterResourceCoordinator({
      bus: {} as never,
      store: {} as never,
      scaler: {} as never,
      controlPlaneNodeId: 'cp-test',
      initialConfig: {
        lightSandboxMinSlots: 12,
        lightSandboxBaseSlots: 20,
        lightSandboxMaxSlots: 40,
        lightSandboxPerUserMin: 5,
        lightSandboxPerUserMax: 15,
      },
    })
    expect(coord.getConfig()).toMatchObject({
      lightSandboxMinSlots: 12,
      lightSandboxBaseSlots: 20,
      lightSandboxMaxSlots: 40,
      lightSandboxPerUserMin: 5,
      lightSandboxPerUserMax: 15,
    })
    const clamped = coord.updateConfig({
      lightSandboxMinSlots: 24,
      lightSandboxBaseSlots: 16,
      lightSandboxMaxSlots: 10,
      lightSandboxPerUserMin: 12,
      lightSandboxPerUserMax: 4,
    })
    expect(clamped.lightSandboxBaseSlots).toBe(24)
    expect(clamped.lightSandboxMaxSlots).toBe(24)
    expect(clamped.lightSandboxPerUserMax).toBe(12)

    // P1-2(2): Shared-host worker_pressure reclaims excess light slots (20 -> 16) instead of expanding upward!
    const sharedWp = evaluateResourcePolicy({
      now: 1_000_000,
      config: { ...baseCfg, separateSandboxHost: false },
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', eventLoopP99Ms: 120, cpuPct: 50, memPct: 40 }),
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 20,
          sandboxQueued: 5,
          cpuPct: 50,
          memPct: 40,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 20, maxConcurrentPerUser: 8 } },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          activeSandboxes: 4,
          sandboxQueued: 0,
          cpuPct: 50,
          memPct: 40,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 8, maxConcurrentPerUser: 2 } },
        }),
      ],
    })
    expect(sharedWp.regime).toBe('worker_pressure')
    expect(sharedWp.sandboxTargetGlobal).toBe(6)
    expect(sharedWp.lightSandboxTargetGlobal).toBe(16)

    // P1-2(3): High light queueWaitP95Ms (800ms) MUST NOT contaminate idle heavy tier
    const isolatedWait = evaluateResourcePolicy({
      now: 2_000_000,
      config: baseCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...workers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 10,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'light', queueWaitP95Ms: 800, limits: { maxConcurrentGlobal: 16 } },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          activeSandboxes: 1,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', queueWaitP95Ms: 0, limits: { maxConcurrentGlobal: 6 } },
        }),
      ],
    })
    expect(isolatedWait.sandboxTargetGlobal).toBeNull()
    expect(isolatedWait.lightSandboxTargetGlobal).toBe(20)

    // P1-2(4): Saturated light at lightMax still reports sandbox_pressure, light-only split-VM contention reports sandbox_pressure, and perUser <= global
    const satLight = evaluateResourcePolicy({
      now: 3_000_000,
      config: baseCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...workers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          activeSandboxes: 24,
          sandboxQueued: 20,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 24 } },
        }),
      ],
    })
    expect(satLight.regime).toBe('sandbox_pressure')

    const lightOnlyContention = evaluateResourcePolicy({
      now: 4_000_000,
      config: {
        ...baseCfg,
        separateSandboxHost: true,
        sandboxContentionConsecutiveTicks: 1,
        lightSandboxMinSlots: 8,
        lightSandboxPerUserMin: 16,
      },
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        ...workers,
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          cpuPct: 95,
          memPct: 50,
          activeSandboxes: 12,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 12 } },
        }),
      ],
    })
    expect(lightOnlyContention.regime).toBe('sandbox_pressure')
    expect(lightOnlyContention.lightSandboxTargetGlobal).toBe(8)
    expect(lightOnlyContention.lightSandboxTargetPerUser).toBeLessThanOrEqual(8)

    // P2-2: Prometheus metrics emit profile="light"/"heavy" and use lightSandboxBaseSlots fallback
    const prom = renderPrometheusMetrics(
      [
        makeHb({ nodeId: 'sandbox-light-1', nodeRole: 'sandbox', sandboxProfile: 'light', activeSandboxes: 5 }),
        makeHb({ nodeId: 'sandbox-heavy-1', nodeRole: 'sandbox', sandboxProfile: 'heavy', activeSandboxes: 2 }),
      ],
      {
        config: baseCfg,
        regime: 'balanced',
        dockerScaler: { available: false, socketPath: '/var/run/docker.sock' },
        autoscaledWorkers: [],
        driftedAutoscaledWorkers: [],
        inFlightScaleOp: null,
        lastTickAt: null,
        lastDecision: null,
        recentActions: [],
      },
    )
    expect(prom).toContain('dsh_sandbox_limit_global{node="sandbox-light-1",profile="light"} 16')
    expect(prom).toContain('dsh_sandbox_limit_global{node="sandbox-heavy-1",profile="heavy"} 6')
  })
})

