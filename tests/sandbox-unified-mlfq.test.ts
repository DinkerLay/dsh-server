import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifySandboxExecClass,
  classifySandboxProfile,
  parseSandboxProfile,
  normalizeSandboxProfile,
  summarizeSandboxPools,
  RedisClusterBus,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { buildServiceAuthHeaders } from '@dsh-server/cluster-core'
import { CgroupV2ExecManager } from '../apps/sandbox-runner/src/cgroup-exec.js'
import { encodeFrame, FrameDecoder, FrameType } from '../apps/sandbox-runner/src/protocol.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import {
  ClusterResourceCoordinator,
  createInitialPolicyState,
  evaluateResourcePolicy,
  readDefaultAutoscaleConfig,
  renderPrometheusMetrics,
} from '../apps/control-plane/src/resource-coordinator.js'
import { computeDirSizeMb } from '../apps/control-plane/src/server.js'
import {
  computeSandboxHealthDelta,
  mergeSandboxExecClassTotal,
  mergeSandboxPoolTotal,
  sandboxPoolsToCounterSnapshot,
} from '../benchmarks/long-horizon-metrics.js'
import { buildUserHostPatches, DEFAULT_USER_HOST_IDLE_MS } from '../apps/worker/src/user-host-manager.js'
import { TenantRemoteSandboxProvider } from '../apps/worker/src/seams/remote-sandbox-plugin.js'
import { mountTenantBridge } from '../apps/worker/src/seams/tenant-bridge-plugin.js'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import { createRequire } from 'node:module'
import {
  installSsrfGuard,
  WebFetchBusyError,
  WebFetchConcurrencyLimiter,
} from '@dsh-server/server-plugin'

const workerRequire = createRequire(new URL('../apps/worker/package.json', import.meta.url))
type WorkerCordisContext = Parameters<typeof mountTenantBridge>[0]
const { Context } = workerRequire('@deepseek-ai/cordis') as {
  Context: new () => WorkerCordisContext
}
const { classifyRunnerFailure, matchesSignature } = workerRequire('@deepseek-ai/dsh-sandbox') as {
  classifyRunnerFailure: (
    exitCode: number | null,
    stderr: string,
    rules: ReadonlyArray<{ fatalSignatures: readonly string[]; allowedExitCodes?: readonly number[] }>,
  ) => { detail: string } | undefined
  matchesSignature: (exitCode: number | null, stderr: string, signatures: readonly string[]) => boolean
}

const tempDirs: string[] = []
const runningServers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  while (runningServers.length > 0) {
    const s = runningServers.pop()!
    await s.close().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function setupMockCgroupRoot(): Promise<string> {
  const cgRoot = await makeTempDir('dsh-cg-unified-')
  await fs.writeFile(path.join(cgRoot, 'cgroup.controllers'), 'cpu memory pids\n', 'utf8')
  return cgRoot
}

function sendRawUpgrade(
  port: number,
  spec: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ statusCode: number; headers: Record<string, string>; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1')
    const auth = buildServiceAuthHeaders()
    const specB64 = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
    const hdrLines = [
      'GET /internal/sandbox/stream HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Connection: Upgrade',
      'Upgrade: dsh-sandbox',
      `x-dsh-service-ts: ${auth['x-dsh-service-ts']}`,
      `x-dsh-service-sig: ${auth['x-dsh-service-sig']}`,
      `x-dsh-sandbox-spec: ${specB64}`,
      ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ].join('\r\n')

    let buf = ''
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1')
      const endIdx = buf.indexOf('\r\n\r\n')
      if (endIdx !== -1) {
        sock.off('data', onData)
        const head = buf.slice(0, endIdx)
        const lines = head.split('\r\n')
        const m = /^HTTP\/1\.1\s+(\d+)/.exec(lines[0] ?? '')
        const statusCode = m ? Number(m[1]) : 0
        const headers: Record<string, string> = {}
        for (const line of lines.slice(1)) {
          const ci = line.indexOf(':')
          if (ci > 0) {
            headers[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim()
          }
        }
        resolve({ statusCode, headers, socket: sock })
      }
    }
    sock.on('data', onData)
    sock.once('error', reject)
    sock.once('connect', () => sock.write(hdrLines))
  })
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  return (await res.json()) as T
}

function makeHb(partial: Partial<LiveNodeHeartbeat> & { nodeId: string; nodeRole: LiveNodeHeartbeat['nodeRole'] }): LiveNodeHeartbeat {
  const nowIso = new Date().toISOString()
  return {
    endpointUrl: `http://127.0.0.1:4101`,
    hostname: partial.nodeId,
    tenancyMode: 'multi',
    tier: 'shared',
    status: 'online',
    cpuCores: 8,
    cpuPct: 35,
    memTotalMb: 16384,
    memUsedMb: 3276,
    memPct: 20,
    nodeRssMb: 128,
    load1m: 2.5,
    eventLoopP99Ms: 5,
    activeUsers: 10,
    activeWs: 0,
    activeAgents: 0,
    activeSandboxes: 0,
    sandboxQueued: 0,
    version: '0.4.0',
    startedAt: nowIso,
    updatedAt: nowIso,
    ...partial,
  }
}

describe('INV-U1..U5: Unified 7-Core Sandbox, 3-Slice cgroup v2 Hierarchy, CPU-Time MLFQ & 3-Gate Admission', () => {
  it('1. INV-U1: CgroupV2ExecManager builds 3-slice hierarchy (/exec/{fast,batch,background}), allows 200% burst + weight=1000 fast leaf, demotes in-place, and reads pool pressure', async () => {
    const cgRoot = await setupMockCgroupRoot()
    const mgr = new CgroupV2ExecManager({
      rootDir: cgRoot,
      manageHierarchy: false,
      tieredSlices: true,
    })
    expect(await mgr.init()).toBe(true)

    // Verify 3-slice group limits prevent flat-tree weight inflation and enforce hard group caps
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'fast', 'cpu.weight'), 'utf8')).trim()).toBe('1000')
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'batch', 'cpu.weight'), 'utf8')).trim()).toBe('150')
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'batch', 'cpu.max'), 'utf8')).trim()).toBe('600000 100000')
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'background', 'cpu.weight'), 'utf8')).trim()).toBe('25')
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'background', 'cpu.max'), 'utf8')).trim()).toBe('150000 100000')
    expect((await fs.readFile(path.join(cgRoot, 'exec', 'background', 'pids.max'), 'utf8')).trim()).toBe('256')
    expect(Number((await fs.readFile(path.join(cgRoot, 'exec', 'background', 'memory.max'), 'utf8')).trim())).toBe(
      2048 * 1024 * 1024,
    )

    // Allocate burstable 200% / weight=1000 leaf under /exec/fast
    const handle = await mgr.allocate('sbx_u1_fast', {
      slice: 'fast',
      cpuQuotaPct: 200,
      cpuWeight: 1000,
      memoryMaxMb: 1024,
      pidsMax: 64,
    })
    expect(handle).not.toBeNull()
    expect(handle!.slice).toBe('fast')
    expect(handle!.demoted).toBe(false)
    expect(handle!.dir).toBe(path.join(cgRoot, 'exec', 'fast', 'sbx_u1_fast'))
    expect((await fs.readFile(path.join(handle!.dir, 'cpu.max'), 'utf8')).trim()).toBe('200000 100000')
    expect((await fs.readFile(path.join(handle!.dir, 'cpu.weight'), 'utf8')).trim()).toBe('1000')
    const memHigh = Number((await fs.readFile(path.join(handle!.dir, 'memory.high'), 'utf8')).trim())
    const memMax = Number((await fs.readFile(path.join(handle!.dir, 'memory.max'), 'utf8')).trim())
    expect(memHigh).toBeGreaterThan(0)
    expect(memHigh).toBeLessThan(memMax)

    // Simulate cpu.stat and verify readCpuUsageUsec + pure in-place kernel-weight demote(100, 10)
    await fs.writeFile(path.join(handle!.dir, 'cpu.stat'), 'usage_usec 612345\nuser_usec 500000\nsystem_usec 112345\n')
    expect(await handle!.readCpuUsageUsec()).toBe(612_345)

    const demoted = await handle!.demote(100, 10)
    expect(demoted).toBe(true)
    expect(handle!.demoted).toBe(true)
    expect(handle!.slice).toBe('fast') // stays in-place: zero PID migration, zero cgroup.freeze
    expect(handle!.dir).toBe(path.join(cgRoot, 'exec', 'fast', 'sbx_u1_fast'))
    expect((await fs.readFile(path.join(handle!.dir, 'cpu.weight'), 'utf8')).trim()).toBe('10')
    expect((await fs.readFile(path.join(handle!.dir, 'cpu.max'), 'utf8')).trim()).toBe('100000 100000')
    expect(mgr.stats.totalDemotions).toBe(1)
    // Repeated demote() is idempotent on totalDemotions counter
    expect(await handle!.demote(100, 10)).toBe(true)
    expect(mgr.stats.totalDemotions).toBe(1)

    // Verify readPoolPressure parses /exec memory.current, pids.current, and cpu.pressure
    await fs.writeFile(path.join(cgRoot, 'exec', 'memory.current'), String(10 * 1024 * 1024 * 1024) + '\n')
    await fs.writeFile(path.join(cgRoot, 'exec', 'pids.current'), '900\n')
    await fs.writeFile(
      path.join(cgRoot, 'exec', 'cpu.pressure'),
      'some avg10=71.25 avg60=40.00 avg300=12.00 total=999\nfull avg10=10.00 avg60=5.00 avg300=1.00 total=100\n',
    )
    const pressure = await mgr.readPoolPressure()
    expect(pressure.memRatio).toBeGreaterThan(0.75)
    expect(pressure.pidsCurrent).toBe(900)
    expect(pressure.cpuPsiSomeAvg10).toBeCloseTo(71.25, 2)

    await handle!.cleanup()
  })

  it('2. INV-U2: Unified runner demotes fast execs exceeding 500ms real CPU in-place (weight 1000->10, cpu.max 200%->100%) with single-slot invariant, zero freeze, and ignores sleeping low-CPU execs', async () => {
    process.env.DSH_INTERNAL_SECRET = 'test-secret-unified-mlfq'
    const cgRoot = await setupMockCgroupRoot()
    const dshHome = await makeTempDir('dsh-home-u2-')
    const usersRoot = path.join(dshHome, 'users')
    const mockScript = path.join(dshHome, 'mock-bwrap.sh')
    await fs.writeFile(
      mockScript,
      `#!/bin/sh
if [ -n "$DSH_EXEC_CGROUP_DIR" ] && [ -d "$DSH_EXEC_CGROUP_DIR" ]; then
  printf '%s\\n' "$$" > "$DSH_EXEC_CGROUP_DIR/cgroup.procs"
fi
echo "READY:$DSH_EXEC_CGROUP_DIR"
sleep 15
`,
      { mode: 0o755 },
    )

    const runner = await startSandboxRunnerServer({
      nodeId: 'sandbox-unified-u2',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4101',
      dshHome,
      usersRoot,
      sandboxProfile: 'unified',
      bwrapScript: mockScript,
      cgroupRootDir: cgRoot,
      cgroupManageHierarchy: false,
      mlfqPatrolIntervalMs: 40,
      mlfqDemoteCpuMs: 500,
    })
    runningServers.push(runner)
    const addr = runner.server.address() as net.AddressInfo
    const port = addr.port

    // Default unified fast pool exposes 32 slots (expanded from 24 so demoted tasks never starve fresh interactive work)
    const initHealth = await fetchJson<{
      execClasses: { fast: { capacity: number }; batch: { capacity: number }; background: { capacity: number } }
      mlfq: { demotions: number; demoteCpuMs: number; demoteCpuQuotaPct: number; demoteCpuWeight: number }
    }>(`http://127.0.0.1:${port}/health`)
    expect(initHealth.execClasses.fast.capacity).toBe(32)
    expect(initHealth.execClasses.batch.capacity).toBe(8)
    expect(initHealth.execClasses.background.capacity).toBe(16)
    expect(initHealth.mlfq).toEqual({
      demotions: 0,
      demoteCpuMs: 500,
      demoteCpuQuotaPct: 100,
      demoteCpuWeight: 10,
    })

    // Launch Exec A (user1, fast) -> starts at cpu.weight=1000, cpu.max=200000 100000
    const connA = await sendRawUpgrade(port, {
      userId: 'user1',
      mode: 'workspace-write',
      argv: ['/bin/sh', '-c', 'echo A'],
    })
    expect(connA.statusCode).toBe(101)
    await new Promise((r) => setTimeout(r, 120))

    const fastEntries1 = (await fs.readdir(path.join(cgRoot, 'exec', 'fast'))).filter((d) => d.startsWith('sbx_'))
    expect(fastEntries1).toHaveLength(1)
    const idA = fastEntries1[0]!
    const dirA = path.join(cgRoot, 'exec', 'fast', idA)
    expect((await fs.readFile(path.join(dirA, 'cpu.weight'), 'utf8')).trim()).toBe('1000')
    expect((await fs.readFile(path.join(dirA, 'cpu.max'), 'utf8')).trim()).toBe('200000 100000')

    // Simulate Exec A burning 600ms real CPU -> patrol demotes in-place to weight=10 (100:1) & cpu.max=100%
    await fs.writeFile(path.join(dirA, 'cpu.stat'), 'usage_usec 600000\n')
    await new Promise((r) => setTimeout(r, 200))

    const healthAfterA = await fetchJson<{
      execClasses: { fast: { running: number }; batch: { running: number } }
      mlfq: { demotions: number }
    }>(`http://127.0.0.1:${port}/health`)
    expect(healthAfterA.execClasses.fast.running).toBe(1) // single-slot invariant: still owns its 1 slot
    expect(healthAfterA.execClasses.batch.running).toBe(0)
    expect(healthAfterA.mlfq.demotions).toBe(1)
    expect((await fs.readFile(path.join(dirA, 'cpu.weight'), 'utf8')).trim()).toBe('10')
    expect((await fs.readFile(path.join(dirA, 'cpu.max'), 'utf8')).trim()).toBe('100000 100000')
    // Zero cgroup.freeze ever written
    await expect(fs.access(path.join(dirA, 'cgroup.freeze'))).rejects.toThrow()

    // Launch Exec B (user2, fast) with only 15ms CPU (sleeping/I/O wait) -> MUST stay at weight=1000 & 200% burst!
    const connB = await sendRawUpgrade(port, {
      userId: 'user2',
      mode: 'workspace-write',
      argv: ['/bin/sh', '-c', 'echo B'],
    })
    expect(connB.statusCode).toBe(101)
    await new Promise((r) => setTimeout(r, 120))
    const idB = (await fs.readdir(path.join(cgRoot, 'exec', 'fast'))).find((d) => d.startsWith('sbx_') && d !== idA)!
    const dirB = path.join(cgRoot, 'exec', 'fast', idB)
    await fs.writeFile(path.join(dirB, 'cpu.stat'), 'usage_usec 15000\n')
    await new Promise((r) => setTimeout(r, 150))

    const healthAfterB = await fetchJson<{
      execClasses: { fast: { running: number } }
      mlfq: { demotions: number }
    }>(`http://127.0.0.1:${port}/health`)
    expect(healthAfterB.execClasses.fast.running).toBe(2)
    expect(healthAfterB.mlfq.demotions).toBe(1) // Exec B untouched
    expect((await fs.readFile(path.join(dirB, 'cpu.weight'), 'utf8')).trim()).toBe('1000')
    expect((await fs.readFile(path.join(dirB, 'cpu.max'), 'utf8')).trim()).toBe('200000 100000')

    // Closing both sockets cleans up both slots cleanly back to 0
    connA.socket.destroy()
    connB.socket.destroy()
    await new Promise((r) => setTimeout(r, 250))
    const healthAfterClose = await fetchJson<{
      execClasses: { fast: { running: number } }
    }>(`http://127.0.0.1:${port}/health`)
    expect(healthAfterClose.execClasses.fast.running).toBe(0)
  })

  it('3. INV-U3: Three-Gate Pre-Upgrade Watermark (memory>=85%, pids>=80%, CPU PSI blocks batch/bg but NEVER fast) + Hard Wall-Clock TTL', async () => {
    process.env.DSH_INTERNAL_SECRET = 'test-secret-unified-u3'
    const cgRoot = await setupMockCgroupRoot()
    const dshHome = await makeTempDir('dsh-home-u3-')
    const usersRoot = path.join(dshHome, 'users')
    const mockScript = path.join(dshHome, 'mock-bwrap.sh')
    await fs.writeFile(
      mockScript,
      `#!/bin/sh
if [ -n "$DSH_EXEC_CGROUP_DIR" ] && [ -d "$DSH_EXEC_CGROUP_DIR" ]; then
  printf '%s\\n' "$$" > "$DSH_EXEC_CGROUP_DIR/cgroup.procs"
fi
sleep 30
`,
      { mode: 0o755 },
    )

    const runner = await startSandboxRunnerServer({
      nodeId: 'sandbox-unified-u3',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4101',
      dshHome,
      usersRoot,
      sandboxProfile: 'unified',
      bwrapScript: mockScript,
      cgroupRootDir: cgRoot,
      cgroupManageHierarchy: false,
      pressurePollIntervalMs: 30,
      wallTimeoutMs: 250,
    })
    runningServers.push(runner)
    const port = (runner.server.address() as net.AddressInfo).port

    // Gate 2: Memory >= 85% rejects pre-upgrade with 429 memory-pressure
    await fs.writeFile(path.join(cgRoot, 'exec', 'memory.current'), String(11.5 * 1024 * 1024 * 1024) + '\n')
    await new Promise((r) => setTimeout(r, 80))
    const memRej = await sendRawUpgrade(port, {
      userId: 'user1',
      mode: 'workspace-write',
      argv: ['/bin/sh', '-c', 'echo hi'],
    })
    expect(memRej.statusCode).toBe(429)
    expect(memRej.headers['x-dsh-queue-reason']).toBe('memory-pressure')
    expect(Number(memRej.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    memRej.socket.destroy()

    // Gate 3: Reset memory, raise CPU PSI >= 60 -> rejects batch/background, NEVER blocks fast!
    await fs.writeFile(path.join(cgRoot, 'exec', 'memory.current'), String(1 * 1024 * 1024 * 1024) + '\n')
    await fs.writeFile(path.join(cgRoot, 'exec', 'cpu.pressure'), 'some avg10=78.50 avg60=50.00 avg300=20.00 total=100\n')
    await new Promise((r) => setTimeout(r, 80))

    const batchPsi = await sendRawUpgrade(port, {
      userId: 'user1',
      mode: 'workspace-write',
      execClass: 'batch',
      argv: ['/bin/sh', '-c', 'g++ main.cpp'],
    })
    expect(batchPsi.statusCode).toBe(429)
    expect(batchPsi.headers['x-dsh-queue-reason']).toBe('cpu-psi-pressure')
    batchPsi.socket.destroy()

    const fastAllowed = await sendRawUpgrade(port, {
      userId: 'user1',
      mode: 'workspace-write',
      argv: ['/bin/sh', '-c', 'echo fast-ok'],
    })
    expect(fastAllowed.statusCode).toBe(101)

    // Hard Wall-Clock TTL (250ms) MUST terminate sleeping zombie cleanly
    await new Promise((r) => setTimeout(r, 500))
    const healthAfterTtl = await fetchJson<{
      running: number
      wallTimeoutKills: number
      poolPressure: { rejectedPressure: number }
    }>(`http://127.0.0.1:${port}/health`)
    expect(healthAfterTtl.running).toBe(0)
    expect(healthAfterTtl.wallTimeoutKills).toBeGreaterThanOrEqual(1)
    expect(healthAfterTtl.poolPressure.rejectedPressure).toBeGreaterThanOrEqual(2)
    fastAllowed.socket.destroy()
  })

  it('4. INV-U4: parseSandboxProfile("unified"), slim classifySandboxExecClass, unified Redis routing & summarizeSandboxPools', () => {
    expect(parseSandboxProfile('unified')).toBe('unified')
    expect(normalizeSandboxProfile('unified')).toBe('unified')

    // Slim 3-class hint classifier: clear batch compilers/libs -> batch, bg/sleep/shell -> background, rest -> fast
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'g++ -O2 main.cpp -o app'])).toBe('batch')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'pytest -q tests/'])).toBe('batch')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'python3 -c "import pandas; print(1)"'])).toBe('batch')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'sleep 60'])).toBe('background')
    expect(classifySandboxExecClass(['/bin/bash', '--norc'])).toBe('background')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'echo ok'], { isBackgroundJob: true })).toBe('background')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'ls -la && jq . a.json'])).toBe('fast')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'python3 my_script.py'])).toBe('fast')
    expect(classifySandboxExecClass(['/bin/bash', '-lc', 'g++ --version'])).toBe('fast')

    // Redis routing: unified nodes serve BOTH light & heavy requests when running unified topology
    const bus = new RedisClusterBus('redis://127.0.0.1:6379')
    const unifiedNode = makeHb({
      nodeId: 'sandbox-runner-1',
      nodeRole: 'sandbox',
      sandboxProfile: 'unified',
      activeSandboxes: 5,
      sandboxQueued: 1,
      metadata: {
        sandboxProfile: 'unified',
        limits: { maxConcurrentGlobal: 8, maxQueuedGlobal: 48 },
        execClasses: {
          fast: { running: 2, capacity: 32, queued: 0, maxQueued: 32, queueWaitP95Ms: 2 },
          batch: { running: 3, capacity: 8, queued: 1, maxQueued: 48, queueWaitP95Ms: 1200 },
          background: { running: 0, capacity: 16, queued: 0, maxQueued: 16, queueWaitP95Ms: 0 },
        },
      },
    })
    expect(bus.rankSandboxNodes([unifiedNode], { profile: 'heavy' }).map((n) => n.nodeId)).toEqual(['sandbox-runner-1'])
    expect(bus.rankSandboxNodes([unifiedNode], { profile: 'light' }).map((n) => n.nodeId)).toEqual(['sandbox-runner-1'])
    expect(bus.rankSandboxNodes([unifiedNode], { profile: 'unified' }).map((n) => n.nodeId)).toEqual(['sandbox-runner-1'])

    const summary = summarizeSandboxPools([unifiedNode])
    expect(summary.unified.onlineNodes).toBe(1)
    expect(summary.execClasses.fast.capacity).toBe(32)
    expect(summary.execClasses.batch.running).toBe(3)
    expect(summary.execClasses.batch.capacity).toBe(8)
    expect(summary.execClasses.background.capacity).toBe(16)
    void bus.close()
  })

  it('5. INV-U5: ResourceCoordinator unified batch scaling (6..8..10), unified 7-core docker-compose.sandbox-vm.yml & per-pool /ops UI Panel 5', async () => {
    const cfg = readDefaultAutoscaleConfig({ DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true' })
    expect(cfg.unifiedBatchMinSlots).toBe(6)
    expect(cfg.unifiedBatchBaseSlots).toBe(8)
    expect(cfg.unifiedBatchMaxSlots).toBe(10)

    // Unified node under batch pressure with spare CPU expands batch slots from 8 -> 10
    const dec = evaluateResourcePolicy({
      now: 1_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 30, memPct: 40, eventLoopP99Ms: 15 }),
        makeHb({
          nodeId: 'sandbox-runner-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'unified',
          cpuCores: 8,
          cpuPct: 55,
          containerCpuPct: 60,
          containerCpuLimitCores: 7,
          containerMemUsedMb: 3000,
          containerMemLimitMb: 13312,
          activeSandboxes: 8,
          sandboxQueued: 12,
          metadata: {
            sandboxProfile: 'unified',
            limits: { maxConcurrentGlobal: 8, maxConcurrentPerUser: 1, maxQueuedGlobal: 48 },
            queueWaitP95Ms: 4500,
          },
        }),
      ],
    })
    expect(dec.sandboxTargetGlobal).toBe(10)

    // Verify unified 7-core compose file (Option B: fast=32, in-place demote 100%/w10, zero freeze)
    const sbxVmYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.sandbox-vm.yml'), 'utf8')
    expect(sbxVmYml).toContain('sandbox-runner-1:')
    expect(sbxVmYml).toContain('DSH_SANDBOX_PROFILE: unified')
    expect(sbxVmYml).toContain('0-6')
    expect(sbxVmYml).toContain('mem_limit: 13g')
    expect(sbxVmYml).toContain('pids_limit: 2048')
    expect(sbxVmYml).toContain('DSH_SANDBOX_FAST_MAX_CONCURRENT_EXEC:-32')
    expect(sbxVmYml).toContain('DSH_SANDBOX_MLFQ_DEMOTE_CPU_QUOTA_PCT:-100')
    expect(sbxVmYml).toContain('DSH_SANDBOX_MLFQ_DEMOTE_CPU_WEIGHT:-10')
    expect(sbxVmYml).not.toContain('MAX_FROZEN')
    expect(sbxVmYml).toContain('DSH_MOCK_LLM_CPUSET:-7')
    expect(sbxVmYml).toContain('MOCK_LLM_ROLLING_GC_TURNS')

    // Verify /ops Control Plane UI splits Fast / Batch / BG + MLFQ demotions in Panel 5 instead of hiding behind 7/22
    const uiSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/control-plane/src/ui.ts'), 'utf8')
    expect(uiSrc).toMatch(/Fast|Batch|Light.*Heavy/s)
    expect(uiSrc).toContain('execClasses')
    expect(uiSrc).toContain('MLFQ:')
    expect(uiSrc).toContain('demotions')
  })

  it('6. INV-U6: VM-1 UserHost disables 9 audited zero-RPC plugins, tightens default offline TTL to 3m, and safely LRU-evicts idle unfollowed sessions while preserving sidebar history', async () => {
    // 1. Default offline UserHost idle TTL tightened from 10m -> 3m (strictly 0-WS/0-turn/0-inFlightHttp)
    expect(DEFAULT_USER_HOST_IDLE_MS).toBe(3 * 60_000)

    // 2. All 9 audited zero-RPC/browser-only plugins disabled in buildUserHostPatches; server RPC plugins preserved
    const patches = buildUserHostPatches({
      trustedHosts: ['127.0.0.1'],
      port: 3081,
      workspaceRoot: '/tmp/ws',
      maxSubagentsPerTree: 3,
    })
    const disabledIds = new Set(
      patches.filter((p) => (p as { disabled?: boolean }).disabled === true).map((p) => (p as { id?: string }).id),
    )
    for (const id of [
      'pwsh-sandbox',
      'tool-pwsh',
      'plugin-package-inventory-deepseek',
      'locale',
      'shortcuts',
      'resources',
      'input-trigger',
      'client-commands',
      'entry-customization',
    ]) {
      expect(disabledIds.has(id)).toBe(true)
    }
    for (const mustKeep of ['ui-session-status', 'file-upload', 'ui-trajectory', 'connection']) {
      expect(disabledIds.has(mustKeep)).toBe(false)
    }

    // 3. Safe Session LRU eviction inside mountTenantBridge:
    //    - Evicts oldest idle unfollowed sessions above maxLiveSessions
    //    - NEVER evicts sessions with active turns or active session.follow streams
    //    - Re-emits cold `api-session/added` summary (`agentAvailable: false`) so browser sidebar stays intact
    //    - Serializes concurrent RPC on an evicting session via eviction barrier
    const tmpRoot = await makeTempDir('dsh-u6-lru-')
    const wsRoot = path.join(tmpRoot, 'u1', 'workspace')
    await fs.mkdir(wsRoot, { recursive: true })

    const ctx = new Context()
    const disposedIds: string[] = []
    const addedSummaries: Array<Record<string, unknown>> = []
    const liveSessions = new Map<string, { id: string; header: { id: string; cwd: string; origin?: string } }>()
    const liveAgents = new Map<string, { id: string; status: string; session: { id: string; header: { id: string; cwd: string } } }>()
    let resolveSlowDispose!: () => void
    const slowDisposeGate = new Promise<void>((r) => {
      resolveSlowDispose = r
    })

    const fakeAgents = {
      get: (id: string) => liveAgents.get(id),
      create: async (opts: { sessionId: string; slowDispose?: boolean }) => {
        const session = { id: opts.sessionId, header: { id: opts.sessionId, cwd: wsRoot } }
        const agent = { id: opts.sessionId, status: 'idle', session }
        liveSessions.set(opts.sessionId, session)
        liveAgents.set(opts.sessionId, agent)
        return {
          agent,
          dispose: async () => {
            if (opts.slowDispose) await slowDisposeGate
            liveAgents.delete(opts.sessionId)
            liveSessions.delete(opts.sessionId)
            disposedIds.push(opts.sessionId)
            ;(ctx as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit('session/disposed', session)
          },
        }
      },
      resume: async (opts: { resumeSessionId: string }) => fakeAgents.create({ sessionId: opts.resumeSessionId }),
    }
    const fakeSessions = {
      get: (id: string) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
    }
    const fakeSessionController = {
      listState: {
        summaryFor: (session: { id: string }) => ({
          sessionId: session.id,
          updatedAt: Date.now(),
          agentAvailable: true,
          running: false,
          blank: false,
          title: `Title ${session.id}`,
        }),
      },
    }
    const rpcCallOrder: string[] = []
    let releaseFollowStream!: () => void
    const followWaitPromise = new Promise<void>((r) => {
      releaseFollowStream = r
    })
    const fakeTypertGateway = {
      dispatchRpc: async (endpoint: string, input: unknown) => {
        rpcCallOrder.push(`rpc:${endpoint}:${String((input as { sessionId?: string })?.sessionId ?? '')}`)
        return { ok: true, value: {} }
      },
      openWireStream: async (endpoint: string, _input?: unknown) => {
        if (endpoint === 'session.follow') {
          return (async function* () {
            yield { type: 'baseline' }
            await followWaitPromise
          })()
        }
        return (async function* () {})()
      },
    }

    ctx.provide('agents', fakeAgents as never)
    ctx.provide('sessions', fakeSessions as never)
    ctx.provide('sessionController', fakeSessionController as never)
    ctx.provide('typertGateway', fakeTypertGateway as never)
    ;(ctx as unknown as { on: (ev: string, cb: (...args: unknown[]) => void) => void }).on(
      'api-session/added',
      (summary: unknown) => {
        addedSummaries.push(summary as Record<string, unknown>)
      },
    )

    const fakeStore = {
      getDailyUsage: async () => ({ requestCount: 0, totalTokens: 0 }),
      recordUsage: async () => {},
      listUserProviderKeys: async () => [],
    } as never
    const quotaManager = new QuotaConcurrencyManager(fakeStore)
    const bridge = mountTenantBridge(ctx, {
      store: fakeStore,
      quotaManager,
      user: {
        id: 'u1',
        username: 'u1',
        displayName: 'u1',
        email: null,
        role: 'user',
        status: 'active',
        sandboxRoot: path.join(tmpRoot, 'u1'),
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      quota: {
        userId: 'u1',
        maxActiveSessions: 5,
        maxSubagentsPerTree: 3,
        maxTotalActiveAgents: 10,
        dailyRequestLimit: 1000,
        dailyTokenLimit: 1_000_000,
        workspaceQuotaMb: 2048,
        allowSandboxAuto: true,
        allowSandboxNetwork: false,
        allowByok: true,
        allowPlatformKeys: true,
        updatedAt: new Date().toISOString(),
      },
      usersRoot: tmpRoot,
      workspaceRoot: wsRoot,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    })

    // Allow Cordis inject callbacks to wire
    await new Promise((r) => setTimeout(r, 20))

    // Create 4 sessions: s1 (oldest, slowDispose), s2 (followed in browser!), s3 (active turn), s4 (newest idle)
    const ag = ctx.get('agents') as typeof fakeAgents
    await ag.create({ sessionId: 's1', slowDispose: true })
    await ag.create({ sessionId: 's2' })
    await ag.create({ sessionId: 's3' })
    await ag.create({ sessionId: 's4' })

    // Open active session.follow stream on s2 using real DSH 0.4.0 `{ address: { kind: 'session', sessionId } }` shape (P0-2)
    const gw = ctx.get('typertGateway') as typeof fakeTypertGateway
    const followIter = (
      await gw.openWireStream('session.follow', { address: { kind: 'session', sessionId: 's2' } })
    )[Symbol.asyncIterator]()
    await followIter.next()

    // Mark s3 as running a live turn (must protect s3 from eviction!)
    ;(ctx as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit('session/event', { id: 's3' }, { type: 'turn/start' })

    // Trigger LRU eviction with maxLiveSessions=2, idleMs=0
    const evictPromise = bridge.reapIdleSessions({ nowMs: Date.now() + 60_000, maxLiveSessions: 2, idleMs: 1_000 })
    await new Promise((r) => setTimeout(r, 20))

    // Concurrent RPC targeting s1 while s1 is mid-dispose MUST wait for eviction barrier before executing!
    const rpcPromise = gw.dispatchRpc('session.events', { address: { kind: 'session', sessionId: 's1' } })
    await new Promise((r) => setTimeout(r, 20))
    expect(rpcCallOrder).toHaveLength(0)

    resolveSlowDispose()
    const evictedCount = await evictPromise
    await rpcPromise

    expect(evictedCount).toBe(2) // s1 & s4 evicted; s2 (followed) & s3 (active turn) preserved!
    expect(disposedIds).toContain('s1')
    expect(disposedIds).toContain('s4')
    expect(disposedIds).not.toContain('s2')
    expect(disposedIds).not.toContain('s3')
    expect(rpcCallOrder).toHaveLength(1)
    // Cold summaries re-emitted so sidebar never loses evicted sessions
    const s1Summary = addedSummaries.find((s) => s.sessionId === 's1')
    expect(s1Summary).toBeDefined()
    expect(s1Summary?.agentAvailable).toBe(false)
    expect(s1Summary?.running).toBe(false)

    releaseFollowStream()
    await followIter.next().catch(() => {})
    await ctx.fiber.dispose()
  })

  it('7. INV-U7: VM-1 web_fetch tightens defaults (2MiB/15s/3 redirects) and enforces Worker/per-user concurrency limits while preserving SSRF guard', async () => {
    // 1. buildUserHostPatches tightens web-fetch-http defaults
    const patches = buildUserHostPatches({
      trustedHosts: ['127.0.0.1'],
      port: 3081,
      workspaceRoot: '/tmp/ws',
      maxSubagentsPerTree: 3,
    })
    const webFetchPatch = patches.find((p) => (p as { id?: string }).id === 'web-fetch-http') as
      | { config?: { maxResponseBytes?: number; timeoutMs?: number; maxRedirects?: number } }
      | undefined
    expect(webFetchPatch).toBeDefined()
    expect(webFetchPatch?.config?.maxResponseBytes).toBe(2_097_152)
    expect(webFetchPatch?.config?.timeoutMs).toBe(15_000)
    expect(webFetchPatch?.config?.maxRedirects).toBe(3)

    // 2. WebFetchConcurrencyLimiter enforces per-user & Worker global caps + respects AbortSignal + releases cleanly
    const limiter = new WebFetchConcurrencyLimiter({
      maxGlobal: 2,
      maxPerUser: 1,
      maxQueued: 2,
      queueTimeoutMs: 120,
    })
    const ctx = new Context()
    let releaseFirst!: () => void
    const firstStarted = new Promise<void>((r) => {
      ctx.provide('web', {
        fetch: async (req: { url: string }) => {
          if (req.url.includes('/slow')) {
            r()
            await new Promise<void>((done) => {
              releaseFirst = done
            })
          }
          return { url: req.url, statusCode: 200, body: { kind: 'text', content: 'ok' }, truncated: false }
        },
      } as never)
    })

    installSsrfGuard(ctx, {
      userId: 'u_fin_1',
      concurrencyLimiter: limiter,
      lookupAll: async () => [{ address: '93.184.216.34' }],
    })
    await new Promise((r) => setTimeout(r, 10))
    const webSvc = ctx.get('web') as { fetch: (req: { url: string }, signal?: AbortSignal) => Promise<unknown> }

    // SSRF guard still blocks private metadata IP
    await expect(webSvc.fetch({ url: 'http://169.254.169.254/latest/meta-data/' })).rejects.toThrow(/SSRF/i)

    // First public fetch holds u_fin_1's 1 per-user slot
    const p1 = webSvc.fetch({ url: 'https://example.com/slow' })
    await firstStarted

    // Second concurrent fetch for same user times out cleanly with WebFetchBusyError (no runaway memory/socket pileup)
    await expect(webSvc.fetch({ url: 'https://example.com/second' })).rejects.toBeInstanceOf(WebFetchBusyError)

    // Releasing first fetch frees slot immediately so subsequent fetch succeeds
    releaseFirst()
    await expect(p1).resolves.toMatchObject({ statusCode: 200 })
    await expect(webSvc.fetch({ url: 'https://example.com/after' })).resolves.toMatchObject({ statusCode: 200 })
    expect(limiter.getStats().activeGlobal).toBe(0)
    await ctx.fiber.dispose()
  })

  it('8. Audit Regressions Part 1: working-set memory pressure, real DSH address/parentSession/receiver/cold-summary, SIGTERM on demoted fast exec, coordinator updateConfig, and lane routing', async () => {
    // 8A. P0-1: readPoolPressure subtracts reclaimable `inactive_file` page cache so NFS/git cache never locks out Gate 2!
    const cgRoot = await setupMockCgroupRoot()
    const mgr = new CgroupV2ExecManager({ rootDir: cgRoot, manageHierarchy: false, tieredSlices: true })
    expect(await mgr.init()).toBe(true)
    const gib = 1024 * 1024 * 1024
    await fs.writeFile(path.join(cgRoot, 'exec', 'memory.current'), `${12 * gib}\n`)
    await fs.writeFile(path.join(cgRoot, 'exec', 'memory.stat'), `anon ${2 * gib}\ninactive_file ${10 * gib}\n`)
    const wsPressure = await mgr.readPoolPressure()
    expect(wsPressure.memRatio).toBeLessThan(0.25) // ~2 GiB / 12.5 GiB = 0.16, NOT 0.96!

    // 8B. P0-2 + P1-1 + P1-2 + P2-6: Real DSH 0.4.0 observeState/subagent address, header.parentSession, Cordis `this` receiver, and partial-dispose cold summary
    const tmpRoot = await makeTempDir('dsh-r1-u6-')
    const wsRoot = path.join(tmpRoot, 'u1', 'workspace')
    await fs.mkdir(wsRoot, { recursive: true })
    const ctx = new Context()
    const disposedIds: string[] = []
    const addedSummaries: Array<Record<string, unknown>> = []
    const seenReceivers: unknown[] = []
    const sessionMap = new Map<string, { id: string; header: Record<string, unknown> }>()
    const fakeAgents = {
      get: () => undefined,
      async create(this: unknown, arg: { sessionId: string; origin?: string; parentSession?: string; throwAfterDetach?: boolean }) {
        seenReceivers.push(this)
        sessionMap.set(arg.sessionId, {
          id: arg.sessionId,
          header: {
            id: arg.sessionId,
            cwd: wsRoot,
            origin: arg.origin ?? null,
            parentSession: arg.parentSession ?? null,
          },
        })
        return {
          agent: { id: arg.sessionId, status: 'idle', session: sessionMap.get(arg.sessionId) },
          dispose: async () => {
            disposedIds.push(arg.sessionId)
            sessionMap.delete(arg.sessionId)
            if (arg.throwAfterDetach) {
              throw new Error('simulated post-detach close failure')
            }
          },
        }
      },
      async resume() {
        throw new Error('unused')
      },
      async createFromData() {
        throw new Error('unused')
      },
    }
    let releaseObs!: () => void
    const obsPromise = new Promise<void>((r) => {
      releaseObs = r
    })
    const fakeGw = {
      dispatchRpc: async () => ({ ok: true, value: {} }),
      openWireStream: async () =>
        (async function* () {
          yield { type: 'snap' }
          await obsPromise
        })(),
    }
    ctx.provide('agents', fakeAgents as never)
    ctx.provide('sessions', { get: (id: string) => sessionMap.get(id), list: () => [...sessionMap.values()] } as never)
    ctx.provide('sessionController', {
      listState: { summaryFor: (s: { id: string }) => ({ sessionId: s.id, agentAvailable: true, running: false }) },
    } as never)
    ctx.provide('typertGateway', fakeGw as never)
    ;(ctx as unknown as { on: (ev: string, cb: (...args: unknown[]) => void) => void }).on('api-session/added', (s: unknown) => {
      addedSummaries.push(s as Record<string, unknown>)
    })
    const fakeStore = {
      getDailyUsage: async () => ({ requestCount: 0, totalTokens: 0 }),
      recordUsage: async () => {},
      listUserProviderKeys: async () => [],
    } as never
    const bridge = mountTenantBridge(ctx, {
      store: fakeStore,
      quotaManager: new QuotaConcurrencyManager(fakeStore),
      user: {
        id: 'u1',
        username: 'u1',
        displayName: 'u1',
        email: null,
        role: 'user',
        status: 'active',
        sandboxRoot: path.join(tmpRoot, 'u1'),
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      quota: {
        userId: 'u1',
        maxActiveSessions: 5,
        maxSubagentsPerTree: 3,
        maxTotalActiveAgents: 10,
        dailyRequestLimit: 1000,
        dailyTokenLimit: 1_000_000,
        workspaceQuotaMb: 2048,
        allowSandboxAuto: true,
        allowSandboxNetwork: false,
        allowByok: true,
        allowPlatformKeys: true,
        updatedAt: new Date().toISOString(),
      },
      usersRoot: tmpRoot,
      workspaceRoot: wsRoot,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    })
    await new Promise((r) => setTimeout(r, 20))

    // P1-2: Verify custom Cordis caller receiver (`this`) is preserved verbatim!
    const customReceiver = { ctx: { name: 'caller-fiber' } }
    const ag = ctx.get('agents') as typeof fakeAgents
    await ag.create.call(customReceiver, { sessionId: 's_root_parent' })
    expect(seenReceivers[0]).toBe(customReceiver)
    await ag.create({ sessionId: 's_sub_child', origin: 'subagent', parentSession: 's_root_parent' })
    await ag.create({ sessionId: 's_obs_state' })
    await ag.create({ sessionId: 's_sub_addr_parent' })
    await ag.create({ sessionId: 's_partial_fail', throwAfterDetach: true })

    // Protect s_obs_state via `session.observeState` and s_sub_addr_parent via subagent `address`
    const gw = ctx.get('typertGateway') as { openWireStream: (e: string, p: unknown) => Promise<AsyncIterable<unknown>> }
    const obsIt1 = (await gw.openWireStream('session.observeState', { sessionId: 's_obs_state' }))[Symbol.asyncIterator]()
    const obsIt2 = (
      await gw.openWireStream('session.observeEvent', {
        address: { kind: 'subagent', parentSessionId: 's_sub_addr_parent', childSessionId: 's_sub_child_2' },
      })
    )[Symbol.asyncIterator]()
    await obsIt1.next()
    await obsIt2.next()

    await bridge.reapIdleSessions({ nowMs: Date.now() + 60_000, maxLiveSessions: 1, idleMs: 1_000 })
    // s_root_parent (header.parentSession), s_obs_state (observeState), and s_sub_addr_parent (subagent address) MUST be protected!
    expect(disposedIds).not.toContain('s_root_parent')
    expect(disposedIds).not.toContain('s_obs_state')
    expect(disposedIds).not.toContain('s_sub_addr_parent')
    // P2-6: s_partial_fail detached before throwing -> MUST still emit cold summary!
    expect(disposedIds).toContain('s_partial_fail')
    expect(addedSummaries.find((s) => s.sessionId === 's_partial_fail')).toMatchObject({
      sessionId: 's_partial_fail',
      agentAvailable: false,
      running: false,
    })
    releaseObs()
    await obsIt1.next().catch(() => {})
    await obsIt2.next().catch(() => {})
    await ctx.fiber.dispose()

    // 8C. Option B signal path: FrameType.SIGNAL (`SIGTERM`) on an in-place demoted `fast` exec exits cleanly & frees slot!
    process.env.DSH_INTERNAL_SECRET = 'test-secret-r1-p14'
    const cgSigRoot = await setupMockCgroupRoot()
    const dshSigHome = await makeTempDir('dsh-home-r1-p14-')
    const sigScript = path.join(dshSigHome, 'mock-sig-bwrap.sh')
    await fs.writeFile(
      sigScript,
      `#!/bin/sh
if [ -n "$DSH_EXEC_CGROUP_DIR" ] && [ -d "$DSH_EXEC_CGROUP_DIR" ]; then
  printf '%s\\n' "$$" > "$DSH_EXEC_CGROUP_DIR/cgroup.procs"
fi
trap 'exit 143' TERM
sleep 20 &
wait $!
`,
      { mode: 0o755 },
    )
    const sigRunner = await startSandboxRunnerServer({
      nodeId: 'sandbox-r1-p14',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4101',
      dshHome: dshSigHome,
      usersRoot: path.join(dshSigHome, 'users'),
      sandboxProfile: 'unified',
      bwrapScript: sigScript,
      cgroupRootDir: cgSigRoot,
      cgroupManageHierarchy: false,
      mlfqPatrolIntervalMs: 30,
      mlfqDemoteCpuMs: 500,
    })
    runningServers.push(sigRunner)
    const sigPort = (sigRunner.server.address() as net.AddressInfo).port
    const c2 = await sendRawUpgrade(sigPort, { userId: 'uB', mode: 'workspace-write', execClass: 'fast', argv: ['/bin/sh', '-c', 'y'] })
    expect(c2.statusCode).toBe(101)
    await new Promise((r) => setTimeout(r, 100))
    const fastId = (await fs.readdir(path.join(cgSigRoot, 'exec', 'fast'))).find((d) => d.startsWith('sbx_'))!
    await fs.writeFile(path.join(cgSigRoot, 'exec', 'fast', fastId, 'cpu.stat'), 'usage_usec 650000\n')
    await new Promise((r) => setTimeout(r, 120))
    expect((await fetchJson<{ mlfq: { demotions: number } }>(`http://127.0.0.1:${sigPort}/health`)).mlfq.demotions).toBe(1)

    const decoder = new FrameDecoder()
    let exitCode: number | null = null
    c2.socket.on('data', (chunk: Buffer) => {
      decoder.push(chunk, (type, payload) => {
        if (type === FrameType.EXIT) {
          exitCode = (JSON.parse(payload.toString('utf8')) as { code?: number }).code ?? null
        }
      })
    })
    const c2Closed = new Promise<void>((r) => c2.socket.once('close', () => r()))
    c2.socket.write(encodeFrame(FrameType.SIGNAL, 'SIGTERM'))
    await Promise.race([c2Closed, new Promise((_, rej) => setTimeout(() => rej(new Error('demoted SIGTERM hung')), 2_500))])
    await new Promise((r) => setTimeout(r, 80))
    expect(exitCode).toBe(143)
    const hAfterSig = await fetchJson<{ execClasses: { fast: { running: number } } }>(`http://127.0.0.1:${sigPort}/health`)
    expect(hAfterSig.execClasses.fast.running).toBe(0)
    c2.socket.destroy()

    // 8D. P1-5 + P2-1 + P2-2: Coordinator updateConfig unifiedBatch*, per-user web_fetch queue cap, and execClass-aware ranking
    const coord = new ClusterResourceCoordinator({
      bus: {
        listLiveNodes: async () => [],
        publishControl: async () => {},
        onControl: () => () => {},
      } as never,
      store: { recordAdminAudit: async () => {} } as never,
      scaler: {
        getStatus: async () => ({ available: false, reason: 'unit-test', autoscaledWorkers: [] }),
        listAutoscaledWorkers: async () => [],
        scaleUpWorker: async () => ({ ok: false, message: 'unused' }),
        scaleDownWorker: async () => ({ ok: false, message: 'unused' }),
      } as never,
      controlPlaneNodeId: 'cp-r1-test',
    })
    const updatedCfg = coord.updateConfig({
      unifiedBatchMinSlots: 7,
      unifiedBatchBaseSlots: 5, // must clamp up to min=7
      unifiedBatchMaxSlots: 12,
      unifiedBatchPerUserMin: 3,
      unifiedBatchPerUserMax: 1, // must clamp up to perUserMin=3
    })
    expect(updatedCfg.unifiedBatchMinSlots).toBe(7)
    expect(updatedCfg.unifiedBatchBaseSlots).toBe(7)
    expect(updatedCfg.unifiedBatchMaxSlots).toBe(12)
    expect(updatedCfg.unifiedBatchPerUserMin).toBe(3)
    expect(updatedCfg.unifiedBatchPerUserMax).toBe(3)

    // P2-2: forceProfile='unified' + execClass-aware ranking on unified nodes
    expect(classifySandboxProfile(['echo', 'hi'], { forceProfile: 'unified' })).toBe('unified')
    const bus = new RedisClusterBus('redis://127.0.0.1:6379')
    const uNodeBatchBusy = makeHb({
      nodeId: 'u-batch-busy',
      nodeRole: 'sandbox',
      sandboxProfile: 'unified',
      activeSandboxes: 8,
      sandboxQueued: 10,
      metadata: {
        sandboxProfile: 'unified',
        execClasses: {
          fast: { running: 0, capacity: 32, queued: 0 },
          batch: { running: 8, capacity: 8, queued: 10 },
          background: { running: 0, capacity: 16, queued: 0 },
        },
      },
    })
    const uNodeFastBusy = makeHb({
      nodeId: 'u-fast-busy',
      nodeRole: 'sandbox',
      sandboxProfile: 'unified',
      activeSandboxes: 20,
      sandboxQueued: 5,
      metadata: {
        sandboxProfile: 'unified',
        execClasses: {
          fast: { running: 20, capacity: 32, queued: 5 },
          batch: { running: 0, capacity: 8, queued: 0 },
          background: { running: 0, capacity: 16, queued: 0 },
        },
      },
    })
    // Opaque python command: profile='heavy' but execClass='fast' -> MUST rank u-batch-busy FIRST because its fast lane is 0/32!
    const rankedFast = bus.rankSandboxNodes([uNodeFastBusy, uNodeBatchBusy], { profile: 'heavy', execClass: 'fast' })
    expect(rankedFast[0]?.nodeId).toBe('u-batch-busy')
    await bus.close()

    // P2-1: Per-user web_fetch queue cap prevents one noisy tenant from starving global queue for other tenants
    const fairLim = new WebFetchConcurrencyLimiter({
      maxGlobal: 2,
      maxPerUser: 1,
      maxQueued: 4,
      maxQueuedPerUser: 1,
      queueTimeoutMs: 500,
    })
    const relNoisy = await fairLim.acquire('noisy')
    const relOther = await fairLim.acquire('other')
    const noisyQueued1 = fairLim.acquire('noisy') // uses noisy's 1 per-user queue slot
    // Noisy tenant's 2nd queued request MUST fast-fail even though global queue is only 1/4!
    await expect(fairLim.acquire('noisy')).rejects.toBeInstanceOf(WebFetchBusyError)
    // Quiet tenant MUST still be allowed to enqueue cleanly!
    const quietQueued = fairLim.acquire('quiet')
    relNoisy()
    relOther()
    const relNoisy2 = await noisyQueued1
    const relQuiet = await quietQueued
    relNoisy2()
    relQuiet()
    expect(fairLim.getStats().activeGlobal).toBe(0)
  })

  it('9. Audit Regressions Part 2: clean upgraded-socket shutdown, inbox/maintenance/mid-sweep prompt TOCTOU + agentId+request barrier (R3-P2), and light node rejects profile=unified heavy commands', async () => {
    // 9A. Clean runner.close() tears down active upgraded sockets promptly without hanging server.close()
    process.env.DSH_INTERNAL_SECRET = 'test-secret-r2-close'
    const cgRoot = await setupMockCgroupRoot()
    const dshHome = await makeTempDir('dsh-home-r2-close-')
    const sleepScript = path.join(dshHome, 'mock-sleep-bwrap.sh')
    await fs.writeFile(
      sleepScript,
      `#!/bin/sh
if [ -n "$DSH_EXEC_CGROUP_DIR" ] && [ -d "$DSH_EXEC_CGROUP_DIR" ]; then
  printf '%s\\n' "$$" > "$DSH_EXEC_CGROUP_DIR/cgroup.procs"
fi
sleep 20
`,
      { mode: 0o755 },
    )
    const closeRunner = await startSandboxRunnerServer({
      nodeId: 'sandbox-r2-close',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4101',
      dshHome,
      usersRoot: path.join(dshHome, 'users'),
      sandboxProfile: 'unified',
      bwrapScript: sleepScript,
      cgroupRootDir: cgRoot,
      cgroupManageHierarchy: false,
    })
    const closePort = (closeRunner.server.address() as net.AddressInfo).port
    const liveConn = await sendRawUpgrade(closePort, { userId: 'uA', mode: 'workspace-write', execClass: 'fast', argv: ['/bin/sh', '-c', 'a'] })
    expect(liveConn.statusCode).toBe(101)
    await new Promise((r) => setTimeout(r, 80))
    await Promise.race([
      closeRunner.close(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('runner.close() hung with open upgrade socket!')), 3_000)),
    ])
    liveConn.socket.destroy()

    // 9B. P1-3 + P1-4 + R3-P2: Inbox pending & maintenance protection + mid-sweep touch / session.prompt TOCTOU + top-level `agentId` alongside `request`
    const tmpRoot = await makeTempDir('dsh-r2-u6-')
    const wsRoot = path.join(tmpRoot, 'u1', 'workspace')
    await fs.mkdir(wsRoot, { recursive: true })
    const ctx = new Context()
    const disposedIds: string[] = []
    let releaseSlow!: () => void
    const slowPromise = new Promise<void>((r) => {
      releaseSlow = r
    })
    const liveAgents = new Map<string, { id: string; status: string; inbox?: { hasPending?: boolean }; phase?: { kind?: string } }>()
    const sessionMap = new Map<string, { id: string; header: { id: string; cwd: string; origin: null } }>()
    const fakeAgents = {
      get: (id: string) => liveAgents.get(id),
      async create(arg: { sessionId: string; hasPending?: boolean; phaseKind?: string; slowDispose?: boolean }) {
        const sess = { id: arg.sessionId, header: { id: arg.sessionId, cwd: wsRoot, origin: null } }
        sessionMap.set(arg.sessionId, sess)
        const agObj = {
          id: arg.sessionId,
          status: 'idle',
          inbox: { hasPending: Boolean(arg.hasPending) },
          phase: { kind: arg.phaseKind ?? 'idle' },
          session: sess,
        }
        liveAgents.set(arg.sessionId, agObj)
        return {
          agent: agObj,
          dispose: async () => {
            if (arg.slowDispose) await slowPromise
            disposedIds.push(arg.sessionId)
            liveAgents.delete(arg.sessionId)
            sessionMap.delete(arg.sessionId)
          },
        }
      },
    }
    const dispatchedRpcs: string[] = []
    ctx.provide('agents', fakeAgents as never)
    ctx.provide('sessions', { get: (id: string) => sessionMap.get(id), list: () => [...sessionMap.values()] } as never)
    ctx.provide('typertGateway', {
      dispatchRpc: async (ep: string, input: { sessionId?: string; agentId?: string }) => {
        dispatchedRpcs.push(`${ep}:${input?.sessionId ?? input?.agentId ?? ''}`)
        return { ok: true, value: {} }
      },
      openWireStream: async () => (async function* () {})(),
    } as never)
    let releaseDailyUsage!: () => void
    const fakeStore = {
      getDailyUsage: async () => {
        await new Promise<void>((r) => {
          releaseDailyUsage = r
        })
        return { requestCount: 0, totalTokens: 0 }
      },
      recordUsage: async () => {},
      listUserProviderKeys: async () => [],
    } as never
    const bridge = mountTenantBridge(ctx, {
      store: fakeStore,
      quotaManager: new QuotaConcurrencyManager(fakeStore),
      user: {
        id: 'u1',
        username: 'u1',
        displayName: 'u1',
        email: null,
        role: 'user',
        status: 'active',
        sandboxRoot: path.join(tmpRoot, 'u1'),
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      quota: {
        userId: 'u1',
        maxActiveSessions: 5,
        maxSubagentsPerTree: 3,
        maxTotalActiveAgents: 10,
        dailyRequestLimit: 1000,
        dailyTokenLimit: 1_000_000,
        workspaceQuotaMb: 2048,
        allowSandboxAuto: true,
        allowSandboxNetwork: false,
        allowByok: true,
        allowPlatformKeys: true,
        updatedAt: new Date().toISOString(),
      },
      usersRoot: tmpRoot,
      workspaceRoot: wsRoot,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    })
    await new Promise((r) => setTimeout(r, 20))
    const ag = ctx.get('agents') as typeof fakeAgents
    await ag.create({ sessionId: 's_slow', slowDispose: true })
    await ag.create({ sessionId: 's_touched' })
    await ag.create({ sessionId: 's_inbox', hasPending: true })
    await ag.create({ sessionId: 's_maint', phaseKind: 'maintenance' })

    // Start sweep wanting to evict 2 candidates (s_slow and s_touched); s_inbox & s_maint MUST be skipped
    const sweepP = bridge.reapIdleSessions({ nowMs: Date.now() + 60_000, maxLiveSessions: 2, idleMs: 1_000 })
    await new Promise((r) => setTimeout(r, 20))

    // R3-P2: Non-session.* RPC carrying top-level `agentId` sibling next to `request` (e.g. `goals.create`)
    // MUST wait on `evictingSessions` barrier while `s_slow` is mid-dispose!
    const gw = ctx.get('typertGateway') as { dispatchRpc: (e: string, p: unknown) => Promise<unknown> }
    const goalP = gw.dispatchRpc('goals.create', { agentId: 's_slow', request: { title: 'Q4 earnings' } })
    await new Promise((r) => setTimeout(r, 20))
    expect(dispatchedRpcs).not.toContain('goals.create:s_slow')

    // While s_slow is disposing, session.prompt arrives for s_touched and suspends inside async PG getDailyUsage!
    const promptP = gw.dispatchRpc('session.prompt', { sessionId: 's_touched' })
    await new Promise((r) => setTimeout(r, 20))

    // Now finish s_slow dispose -> sweep advances to s_touched, MUST see mid-sweep touch & skip s_touched;
    // goalP MUST now proceed AFTER s_slow finished disposing!
    releaseSlow()
    const evicted = await sweepP
    await goalP
    releaseDailyUsage()
    await promptP

    expect(evicted).toBe(1) // ONLY s_slow evicted; s_touched, s_inbox, and s_maint ALL preserved!
    expect(disposedIds).toEqual(['s_slow'])
    expect(dispatchedRpcs).toContain('goals.create:s_slow')
    expect(dispatchedRpcs).toContain('session.prompt:s_touched')
    await ctx.fiber.dispose()

    // 9C. P2-1: Legacy `light` sandbox node rejects `spec.profile='unified'` carrying a heavy command with HTTP 409!
    process.env.DSH_INTERNAL_SECRET = 'test-secret-r2-p21'
    const dshLightHome = await makeTempDir('dsh-home-r2-light-')
    const lightRunner = await startSandboxRunnerServer({
      nodeId: 'sandbox-r2-light',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4103',
      dshHome: dshLightHome,
      usersRoot: path.join(dshLightHome, 'users'),
      sandboxProfile: 'light',
    })
    runningServers.push(lightRunner)
    const lightPort = (lightRunner.server.address() as net.AddressInfo).port
    const rejected = await sendRawUpgrade(lightPort, {
      userId: 'u1',
      profile: 'unified',
      mode: 'workspace-write',
      argv: ['bash', '-lc', 'g++ -O2 main.cpp -o main'],
    })
    expect(rejected.statusCode).toBe(409)
    expect(rejected.headers['x-dsh-queue-reason']).toBe('profile-mismatch')
    rejected.socket.destroy()
  })

  it('10. Real-Soak Gap Fixes: 429 emits non-fatal dsh-sandbox-busy (exit 75) without Install-bubblewrap misdiagnosis, slot adjust cooldown + 14% CPU hysteresis kills sawtooth, AppVM RAM blip debounce, per-class Prometheus & unified benchmark metrics', async () => {
    // 10A. Native C proxy AND JS proxy emit `dsh-sandbox-busy: Sandbox runner queue full` (exit 75, NOT fatal `dsh-sandbox-proxy:`)
    // on pure 429/503 overload exhaustion, while keeping `dsh-sandbox-proxy:` (exit 126) on genuine ECONNREFUSED outage!
    process.env.DSH_INTERNAL_SECRET = 'test-secret-soak-429-semantics'
    const nativeProxyBin = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/dsh-sandbox-proxy')
    const jsProxyBin = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/proxy-client.js')
    const tmpHome = await makeTempDir('dsh-soak-429-')
    const wsDir = path.join(tmpHome, 'users', 'u1', 'workspace')
    await fs.mkdir(wsDir, { recursive: true })

    let busyAttempts = 0
    const busySrv = net.createServer((sock) => {
      busyAttempts++
      sock.once('data', () => {
        sock.end(
          'HTTP/1.1 429 Too Many Requests\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: full\r\nRetry-After: 1\r\nX-Dsh-Retry-After-Ms: 400\r\nConnection: close\r\n\r\n',
        )
      })
    })
    await new Promise<void>((resolve) => busySrv.listen(0, '127.0.0.1', () => resolve()))
    const busyPort = (busySrv.address() as net.AddressInfo).port

    // Find a guaranteed-closed port for ECONNREFUSED test
    const closedSrv = net.createServer()
    await new Promise<void>((resolve) => closedSrv.listen(0, '127.0.0.1', () => resolve()))
    const closedPort = (closedSrv.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => closedSrv.close(() => resolve()))

    const spawnCapture = (bin: string, argv: string[], extraEnv: Record<string, string>) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(bin, argv, {
          cwd: wsDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...extraEnv },
        })
        let stderr = ''
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8')
        })
        child.on('close', (code) => resolve({ code, stderr }))
      })

    try {
      const auth = buildServiceAuthHeaders()
      const specB64 = Buffer.from(
        JSON.stringify({
          userId: 'u1',
          mode: 'read-only',
          profile: 'unified',
          execClass: 'batch',
          workspaceRoot: wsDir,
          cwd: wsDir,
          allowNetwork: false,
          argv: ['echo', 'hi'],
        }),
        'utf8',
      ).toString('base64')

      busyAttempts = 0
      const nativeBusy = await spawnCapture(
        nativeProxyBin,
        [
          '--host',
          '127.0.0.1',
          '--port',
          String(busyPort),
          '--endpoints',
          `127.0.0.1:${busyPort}`,
          '--auth-ts',
          auth['x-dsh-service-ts']!,
          '--auth-sig',
          auth['x-dsh-service-sig']!,
          '--spec-b64',
          specB64,
        ],
        { DSH_SANDBOX_RETRY_BUDGET_MS: '1200' },
      )
      expect(nativeBusy.code).toBe(75)
      expect(nativeBusy.stderr).toContain('dsh-sandbox-busy:')
      expect(nativeBusy.stderr).toContain('Sandbox runner queue full')
      expect(nativeBusy.stderr).not.toContain('dsh-sandbox-proxy:')
      expect(busyAttempts).toBeGreaterThanOrEqual(2)

      busyAttempts = 0
      const jsBusy = await spawnCapture(
        process.execPath,
        [
          jsProxyBin,
          '--user',
          'u1',
          '--mode',
          'read-only',
          '--profile',
          'unified',
          '--exec-class',
          'batch',
          '--workspace',
          wsDir,
          '--sandbox-urls',
          `http://127.0.0.1:${busyPort}`,
          '--',
          'echo',
          'hi',
        ],
        {
          DSH_INTERNAL_SECRET: 'test-secret-soak-429-semantics',
          DSH_USERS_ROOT: path.join(tmpHome, 'users'),
          DSH_SANDBOX_RETRY_BUDGET_MS: '1200',
        },
      )
      expect(jsBusy.code).toBe(75)
      expect(jsBusy.stderr).toContain('dsh-sandbox-busy:')
      expect(jsBusy.stderr).toContain('Sandbox runner queue full')
      expect(jsBusy.stderr).not.toContain('dsh-sandbox-proxy:')
      expect(busyAttempts).toBeGreaterThanOrEqual(2)

      // Genuine ECONNREFUSED outage MUST still emit fatal `dsh-sandbox-proxy:` + exit 126
      const nativeDown = await spawnCapture(
        nativeProxyBin,
        [
          '--host',
          '127.0.0.1',
          '--port',
          String(closedPort),
          '--endpoints',
          `127.0.0.1:${closedPort}`,
          '--auth-ts',
          auth['x-dsh-service-ts']!,
          '--auth-sig',
          auth['x-dsh-service-sig']!,
          '--spec-b64',
          specB64,
        ],
        { DSH_SANDBOX_RETRY_BUDGET_MS: '150' },
      )
      expect(nativeDown.code).toBe(126)
      expect(nativeDown.stderr).toContain('dsh-sandbox-proxy:')

      // Upstream @deepseek-ai/dsh-sandbox classifyRunnerFailure MUST NOT classify exit 75 / dsh-sandbox-busy as fatal
      // (eliminates false "no sandbox backend is usable... Install bubblewrap" on 429 overload),
      // while genuine exit 126 / dsh-sandbox-proxy outage MUST still classify as fatal!
      const remoteRunnerRules = [{ fatalSignatures: ['bwrap:', 'dsh-sandbox-proxy:'] }]
      const remoteDenialSignatures = ['read-only file system', 'permission denied', 'dsh-sandbox:']
      expect(classifyRunnerFailure(nativeBusy.code, nativeBusy.stderr, remoteRunnerRules)).toBeUndefined()
      expect(classifyRunnerFailure(jsBusy.code, jsBusy.stderr, remoteRunnerRules)).toBeUndefined()
      expect(matchesSignature(nativeBusy.code, nativeBusy.stderr, remoteDenialSignatures)).toBe(false)
      expect(matchesSignature(jsBusy.code, jsBusy.stderr, remoteDenialSignatures)).toBe(false)
      expect(classifyRunnerFailure(nativeDown.code, nativeDown.stderr, remoteRunnerRules)?.detail).toContain(
        'dsh-sandbox-proxy:',
      )

      // Mixed multi-endpoint [429 busy, ECONNREFUSED down] MUST classify as fatal (exit 126 + dsh-sandbox-proxy:)
      const nativeMixed = await spawnCapture(
        nativeProxyBin,
        [
          '--host',
          '127.0.0.1',
          '--port',
          String(busyPort),
          '--endpoints',
          `127.0.0.1:${busyPort},127.0.0.1:${closedPort}`,
          '--auth-ts',
          auth['x-dsh-service-ts']!,
          '--auth-sig',
          auth['x-dsh-service-sig']!,
          '--spec-b64',
          specB64,
        ],
        { DSH_SANDBOX_RETRY_BUDGET_MS: '150' },
      )
      expect(nativeMixed.code).toBe(126)
      expect(nativeMixed.stderr).toContain('dsh-sandbox-proxy:')

      const jsMixed = await spawnCapture(
        process.execPath,
        [
          jsProxyBin,
          '--user',
          'u1',
          '--mode',
          'read-only',
          '--profile',
          'unified',
          '--exec-class',
          'batch',
          '--workspace',
          wsDir,
          '--sandbox-urls',
          `http://127.0.0.1:${busyPort},http://127.0.0.1:${closedPort}`,
          '--',
          'echo',
          'hi',
        ],
        {
          DSH_INTERNAL_SECRET: 'test-secret-soak-429-semantics',
          DSH_USERS_ROOT: path.join(tmpHome, 'users'),
          DSH_SANDBOX_RETRY_BUDGET_MS: '150',
        },
      )
      expect(jsMixed.code).toBe(126)
      expect(jsMixed.stderr).toContain('dsh-sandbox-proxy:')

      // Verify mock-llm SANDBOX_INFRA_ERROR_RE compatibility for unified profile outage message (P2-4)
      const mockLlmInfraRe = /No online(?: heavy)? sandbox nodes available|Sandbox runner queue full/i
      expect(mockLlmInfraRe.test(nativeBusy.stderr)).toBe(true)
      expect(mockLlmInfraRe.test('No online sandbox nodes available (profile=unified, online sandboxes=0)')).toBe(true)
      const remotePluginSrc = await fs.readFile(
        path.resolve(process.cwd(), 'apps/worker/src/seams/remote-sandbox-plugin.ts'),
        'utf8',
      )
      expect(remotePluginSrc).not.toContain('No online unified sandbox nodes available')
    } finally {
      await new Promise<void>((resolve) => busySrv.close(() => resolve()))
    }

    // 10B. Slot oscillation fixed: asymmetric cooldown (30s down / 60s up), 14% CPU wide hysteresis (82% down / <68% up),
    // backwards clock-skew safety (P2-1), shared-host contention guard (P1-3), updateConfig clamping, and tickOnce rollback (P1-4)
    const splitCfg = readDefaultAutoscaleConfig({ DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true' })
    expect(splitCfg.sandboxAdjustUpCooldownMs).toBe(60_000)
    expect(splitCfg.sandboxAdjustDownCooldownMs).toBe(30_000)
    expect(splitCfg.hostContentionConsecutiveTicks).toBe(2)

    const makeUnifiedNodes = (sbxCpu: number, slots: number, queued = 10, appMemPct = 40, running = slots) => [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 30, memPct: appMemPct, eventLoopP99Ms: 12 }),
      makeHb({
        nodeId: 'sandbox-runner-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'unified',
        cpuCores: 8,
        cpuPct: sbxCpu,
        containerCpuPct: sbxCpu,
        containerCpuLimitCores: 7,
        memPct: 35,
        containerMemUsedMb: 3000,
        containerMemLimitMb: 13312,
        activeSandboxes: running,
        sandboxQueued: queued,
        metadata: {
          sandboxProfile: 'unified',
          limits: { maxConcurrentGlobal: slots, maxConcurrentPerUser: 1, maxQueuedGlobal: 48 },
          execClasses: {
            fast: { running: 2, capacity: 32, queued: 0 },
            batch: { running, capacity: slots, queued },
            background: { running: 0, capacity: 16, queued: 0 },
          },
          poolPressure: {
            rejectedPressure: 7,
          },
        },
      }),
    ]

    let st = createInitialPolicyState()
    // 3 consecutive ticks of VM-2 contention (85% CPU) -> contracts 8 -> 6 on tick 3
    for (let i = 0; i < 3; i++) {
      const dec = evaluateResourcePolicy({
        now: 1_000_000 + i * 5_000,
        config: splitCfg,
        state: st,
        autoscaledWorkerIds: [],
        nodes: makeUnifiedNodes(85, 8, 12),
      })
      st = dec.nextState
      if (i < 2) expect(dec.sandboxTargetGlobal).toBeNull()
      else expect(dec.sandboxTargetGlobal).toBe(6)
    }

    // 10s later, CPU drops to 74% (inside 68%..82% deadband) -> MUST NOT snap back up!
    const decDeadband = evaluateResourcePolicy({
      now: 1_020_000,
      config: splitCfg,
      state: st,
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(74, 6, 12),
    })
    expect(decDeadband.sandboxTargetGlobal).toBeNull()
    st = decDeadband.nextState

    // 25s after contraction, CPU drops to 55% (<68%) -> STILL blocked by 60s up-cooldown!
    const decCooldown = evaluateResourcePolicy({
      now: 1_035_000,
      config: splitCfg,
      state: st,
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(55, 6, 12),
    })
    expect(decCooldown.sandboxTargetGlobal).toBeNull()
    st = decCooldown.nextState

    // Backwards wall-clock jump (now < lastSandboxAdjustAt) MUST NOT freeze recovery (P2-1)
    const decClockSkew = evaluateResourcePolicy({
      now: 500_000,
      config: splitCfg,
      state: st,
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(55, 6, 12),
    })
    expect(decClockSkew.sandboxTargetGlobal).toBe(8)

    // 65s after contraction, CPU 55% (<68%) -> NOW cleanly recovers 6 -> 8!
    const decRecover = evaluateResourcePolicy({
      now: 1_075_000,
      config: splitCfg,
      state: st,
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(55, 6, 12),
    })
    expect(decRecover.sandboxTargetGlobal).toBe(8)

    // Shared-host mode (separateSandboxHost=false): when containers have calm containerCpuPct (20%/40%)
    // with dedicated CPU caps while host CPU spikes to 86%, tick 1 MUST block Light/Heavy expansion,
    // tick 2 enters sustained contention and steps down, and tick 3 respects the 30s step-down cooldown (P1-3)
    const sharedCfg = readDefaultAutoscaleConfig({ DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'false' })
    const makeSharedNodes = (hostCpu: number, heavySlots: number, lightSlots = 16, lightQueued = 12) => [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuCores: 8, cpuPct: hostCpu, memPct: 45, eventLoopP99Ms: 12 }),
      makeHb({
        nodeId: 'sandbox-heavy-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        cpuCores: 8,
        cpuPct: hostCpu,
        containerCpuPct: 40,
        containerCpuLimitCores: 4,
        memPct: 45,
        containerMemUsedMb: 1000,
        containerMemLimitMb: 8192,
        activeSandboxes: heavySlots,
        sandboxQueued: 8,
        metadata: {
          sandboxProfile: 'heavy',
          limits: { maxConcurrentGlobal: heavySlots, maxConcurrentPerUser: 2, maxQueuedGlobal: 48 },
        },
      }),
      makeHb({
        nodeId: 'sandbox-light-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'light',
        cpuCores: 8,
        cpuPct: hostCpu,
        containerCpuPct: 20,
        containerCpuLimitCores: 2,
        memPct: 45,
        containerMemUsedMb: 400,
        containerMemLimitMb: 2048,
        activeSandboxes: lightSlots,
        sandboxQueued: lightQueued,
        metadata: {
          sandboxProfile: 'light',
          limits: { maxConcurrentGlobal: lightSlots, maxConcurrentPerUser: 4, maxQueuedGlobal: 48 },
        },
      }),
    ]
    const sharedTick1 = evaluateResourcePolicy({
      now: 3_000_000,
      config: sharedCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeSharedNodes(86, 8, 16, 12),
    })
    expect(sharedTick1.lightSandboxTargetGlobal).toBeNull()
    expect(sharedTick1.sandboxTargetGlobal).toBeNull()

    const sharedTick2 = evaluateResourcePolicy({
      now: 3_005_000,
      config: sharedCfg,
      state: sharedTick1.nextState,
      autoscaledWorkerIds: [],
      nodes: makeSharedNodes(86, 8, 16, 12),
    })
    expect(sharedTick2.regime).toBe('contention')
    expect(sharedTick2.sandboxTargetGlobal).toBe(6)
    expect(sharedTick2.lightSandboxTargetGlobal).toBe(12)
    expect(sharedTick2.nextState.lastSandboxAdjustAt).toBe(3_005_000)
    expect(sharedTick2.nextState.lastLightSandboxAdjustAt).toBe(3_005_000)

    // 10s later under continued contention -> MUST respect 30s step-down cooldown (no rapid 6 -> 4 or 16 -> 12)
    const sharedTick3 = evaluateResourcePolicy({
      now: 3_015_000,
      config: sharedCfg,
      state: sharedTick2.nextState,
      autoscaledWorkerIds: [],
      nodes: makeSharedNodes(86, 6, 16, 0),
    })
    expect(sharedTick3.sandboxTargetGlobal).toBeNull()
    expect(sharedTick3.lightSandboxTargetGlobal).toBeNull()

    // Round-2 P1 regression: Shared-Host tick-1 moderate host RAM (85%) or host CPU (86% WITHOUT dedicated container CPU cap)
    // MUST NOT bypass hostContentionConsecutiveTicks debounce via REGIME 2.5 or computeLightTarget, nor un-throttle bootLimit!
    const makeSharedUnpinnedNodes = (hostCpu: number, hostMem: number, containerMemMb = 1000) => [
      makeHb({
        nodeId: 'worker-1',
        nodeRole: 'worker',
        cpuCores: 8,
        cpuPct: hostCpu,
        memPct: hostMem,
        eventLoopP99Ms: 12,
        metadata: { maxConcurrentBoots: 1 },
      }),
      makeHb({
        nodeId: 'sandbox-heavy-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        cpuCores: 8,
        cpuPct: hostCpu,
        memPct: hostMem,
        containerMemUsedMb: containerMemMb,
        containerMemLimitMb: 8192,
        activeSandboxes: 8,
        sandboxQueued: 8,
        metadata: {
          sandboxProfile: 'heavy',
          limits: { maxConcurrentGlobal: 8, maxConcurrentPerUser: 2, maxQueuedGlobal: 48 },
        },
      }),
      makeHb({
        nodeId: 'sandbox-light-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'light',
        cpuCores: 8,
        cpuPct: hostCpu,
        memPct: hostMem,
        containerMemUsedMb: 200,
        containerMemLimitMb: 2048,
        activeSandboxes: 16,
        sandboxQueued: 8,
        metadata: {
          sandboxProfile: 'light',
          limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 4, maxQueuedGlobal: 48 },
        },
      }),
    ]
    const sharedRamTick1 = evaluateResourcePolicy({
      now: 3_100_000,
      config: sharedCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeSharedUnpinnedNodes(30, 85, 1000),
    })
    expect(sharedRamTick1.regime).toBe('balanced')
    expect(sharedRamTick1.sandboxTargetGlobal).toBeNull()
    expect(sharedRamTick1.lightSandboxTargetGlobal).toBeNull()
    expect(sharedRamTick1.workerBootLimit).toBeNull()
    expect(sharedRamTick1.nextState.hostContentionTicks).toBe(1)

    const sharedCpuNoCapTick1 = evaluateResourcePolicy({
      now: 3_110_000,
      config: sharedCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeSharedUnpinnedNodes(86, 40, 1000),
    })
    expect(sharedCpuNoCapTick1.regime).toBe('balanced')
    expect(sharedCpuNoCapTick1.sandboxTargetGlobal).toBeNull()
    expect(sharedCpuNoCapTick1.lightSandboxTargetGlobal).toBeNull()
    expect(sharedCpuNoCapTick1.workerBootLimit).toBeNull()

    // Tick 2 sustained unpinned host CPU=86% -> now enters contention and contracts cleanly
    const sharedCpuNoCapTick2 = evaluateResourcePolicy({
      now: 3_115_000,
      config: sharedCfg,
      state: sharedCpuNoCapTick1.nextState,
      autoscaledWorkerIds: [],
      nodes: makeSharedUnpinnedNodes(86, 40, 1000),
    })
    expect(sharedCpuNoCapTick2.regime).toBe('contention')
    expect(sharedCpuNoCapTick2.sandboxTargetGlobal).toBe(6)
    expect(sharedCpuNoCapTick2.lightSandboxTargetGlobal).toBe(12)

    // Genuine container-local working-set RAM overload (85.4%) with calm host RAM (40%) STILL contracts immediately via REGIME 2.5
    const sharedContainerRamHot = evaluateResourcePolicy({
      now: 3_120_000,
      config: sharedCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeSharedUnpinnedNodes(30, 40, 7000),
    })
    expect(sharedContainerRamHot.regime).toBe('sandbox_pressure')
    expect(sharedContainerRamHot.sandboxTargetGlobal).toBe(6)

    // Round-3 P2-1 regression: Shared-Host REGIME 2 (busy worker elP99=95ms) STILL contracts primary sandbox on container-local RAM overload
    const sharedRegime2Hot = makeSharedUnpinnedNodes(30, 40, 7000)
    sharedRegime2Hot[0]!.eventLoopP99Ms = 95
    const sharedRegime2Dec = evaluateResourcePolicy({
      now: 3_125_000,
      config: sharedCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: sharedRegime2Hot,
    })
    expect(sharedRegime2Dec.regime).toBe('worker_pressure')
    expect(sharedRegime2Dec.sandboxTargetGlobal).toBe(6)

    // Monotonicity when operator configures max >= base + 4 (e.g. cur=14, base=8): contention MUST reclaim at least to base (8), not 12
    const sharedExpandedHot = makeSharedUnpinnedNodes(30, 40, 7000)
    sharedExpandedHot[0]!.eventLoopP99Ms = 95
    sharedExpandedHot[1]!.metadata = {
      sandboxProfile: 'heavy',
      limits: { maxConcurrentGlobal: 14, maxConcurrentPerUser: 2, maxQueuedGlobal: 48 },
    }
    const sharedExpandedDec = evaluateResourcePolicy({
      now: 3_126_000,
      config: { ...sharedCfg, sandboxBaseSlots: 8, sandboxMaxSlots: 14 },
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: sharedExpandedHot,
    })
    expect(sharedExpandedDec.regime).toBe('worker_pressure')
    expect(sharedExpandedDec.sandboxTargetGlobal).toBe(8)

    // Round-2 P2 regression: Custom low hostContentionMemPct=65 -> expandContainerMemCap=55 blocks expansion at 60% container RAM
    const lowMemCfg = { ...splitCfg, hostContentionMemPct: 65 }
    const lowMemNodes = makeUnifiedNodes(40, 8, 12, 35, 8)
    lowMemNodes[1]!.containerMemUsedMb = 8000 // 8000 / 13312 = 60.1% (> 55% deadband, < 65% threshold)
    const lowMemDec = evaluateResourcePolicy({
      now: 3_200_000,
      config: lowMemCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: lowMemNodes,
    })
    expect(lowMemDec.sandboxTargetGlobal).toBeNull()

    // Round-3 P2-3 regression: Worker scale-up (REGIME 1 & REGIME 2) and scale-down (REGIME 4)
    // MUST NOT stall when wall clock jumps backwards (now < lastWorkerScaleUpAt / lastWorkerScaleDownAt)
    const workerCfg = { ...splitCfg, minWorkers: 2, maxWorkers: 5 }
    const busyWorkerNodes = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 50, memPct: 55, eventLoopP99Ms: 120, activeUsers: 12, activeAgents: 6 }),
      makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: 50, memPct: 55, eventLoopP99Ms: 120, activeUsers: 12, activeAgents: 6 }),
    ]
    const skewScaleUpR2 = evaluateResourcePolicy({
      now: 1_000_000,
      config: workerCfg,
      state: {
        ...createInitialPolicyState(),
        highWorkerTicks: workerCfg.workerScaleUpConsecutiveTicks - 1,
        lastWorkerScaleUpAt: 5_000_000,
      },
      autoscaledWorkerIds: [],
      nodes: busyWorkerNodes,
    })
    expect(skewScaleUpR2.regime).toBe('worker_pressure')
    expect(skewScaleUpR2.scaleWorker).toBe('up')

    const contentionBusyNodes = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 86, memPct: 60, eventLoopP99Ms: 120, activeUsers: 12, activeAgents: 6 }),
      makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: 86, memPct: 60, eventLoopP99Ms: 120, activeUsers: 12, activeAgents: 6 }),
    ]
    const skewScaleUpR1 = evaluateResourcePolicy({
      now: 1_000_000,
      config: workerCfg,
      state: {
        ...createInitialPolicyState(),
        hostContentionTicks: (workerCfg.hostContentionConsecutiveTicks ?? 2) - 1,
        highWorkerTicks: workerCfg.workerScaleUpConsecutiveTicks - 1,
        lastWorkerScaleUpAt: 5_000_000,
      },
      autoscaledWorkerIds: [],
      nodes: contentionBusyNodes,
    })
    expect(skewScaleUpR1.regime).toBe('contention')
    expect(skewScaleUpR1.scaleWorker).toBe('up')

    const calmWorkersWithElastic = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 10, memPct: 20, eventLoopP99Ms: 5, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: 10, memPct: 20, eventLoopP99Ms: 5, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-3', nodeRole: 'worker', cpuPct: 10, memPct: 20, eventLoopP99Ms: 5, activeUsers: 0, activeAgents: 0 }),
    ]
    const skewScaleDownR4 = evaluateResourcePolicy({
      now: 1_000_000,
      config: workerCfg,
      state: {
        ...createInitialPolicyState(),
        lowWorkerTicks: workerCfg.workerScaleDownConsecutiveTicks - 1,
        lastWorkerScaleUpAt: 5_000_000,
        lastWorkerScaleDownAt: 5_000_000,
      },
      autoscaledWorkerIds: ['worker-3'],
      nodes: calmWorkersWithElastic,
    })
    expect(skewScaleDownR4.regime).toBe('balanced')
    expect(skewScaleDownR4.scaleWorker).toBe('down')
    expect(skewScaleDownR4.drainTargetNodeId).toBe('worker-3')

    // ClusterResourceCoordinator: updateConfig clamping + tickOnce() rollback on publishControl failure (P1-4)
    let publishCalls = 0
    const mockNodes = makeUnifiedNodes(85, 8, 12)
    const mockBus = {
      listLiveNodes: async () => mockNodes,
      publishControl: async () => {
        publishCalls++
        if (publishCalls === 1) throw new Error('redis transient disconnect')
      },
      removeNode: async () => {},
    } as unknown as RedisClusterBus
    const mockScaler = {
      isAvailable: async () => ({ available: false, socketPath: '/var/run/docker.sock', reason: 'mock' }),
      listAutoscaledWorkers: async () => [],
      detectDriftedWorkers: async () => [],
    }
    const coord = new ClusterResourceCoordinator({
      bus: mockBus,
      store: { recordAudit: async () => {} } as never,
      scaler: mockScaler as never,
      controlPlaneNodeId: 'cp-test',
      initialConfig: { separateSandboxHost: true },
    })
    const clamped = coord.updateConfig({
      hostContentionConsecutiveTicks: 99,
      sandboxAdjustUpCooldownMs: 100,
      sandboxAdjustDownCooldownMs: 9_999_999,
    })
    expect(clamped.hostContentionConsecutiveTicks).toBe(10)
    expect(clamped.sandboxAdjustUpCooldownMs).toBe(5_000)
    expect(clamped.sandboxAdjustDownCooldownMs).toBe(600_000)
    coord.updateConfig({
      hostContentionConsecutiveTicks: 2,
      sandboxContentionConsecutiveTicks: 3,
      sandboxAdjustUpCooldownMs: 60_000,
      sandboxAdjustDownCooldownMs: 30_000,
    })
    await coord.tickOnce()
    await coord.tickOnce()
    const tick3 = await coord.tickOnce()
    expect(tick3.sandboxTargetGlobal).toBe(6)
    expect(publishCalls).toBe(1)
    const statusAfterFail = await coord.getStatus(false)
    expect(statusAfterFail.recentActions[0]?.ok).toBe(false)
    // Because tick 3 rolled back lastSandboxAdjustAt, tick 4 immediately retries instead of stalling 30s!
    const tick4 = await coord.tickOnce()
    expect(tick4.sandboxTargetGlobal).toBe(6)
    expect(publishCalls).toBe(2)
    const statusAfterRetry = await coord.getStatus(false)
    expect(statusAfterRetry.recentActions[0]?.ok).toBe(true)

    // 10C. AppVM single-frame RAM blip (86.9%) MUST NOT clamp bootLimit=1; 2 consecutive ticks OR >=92% acute DOES!
    const blip1 = evaluateResourcePolicy({
      now: 2_000_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(40, 8, 0, 86.9, 0),
    })
    expect(blip1.regime).toBe('balanced')
    expect(blip1.workerBootLimit).toBeNull()
    expect(blip1.nextState.hostContentionTicks).toBe(1)

    // Tick 2: sustained 86.9% RAM -> now enters contention and clamps bootLimit=1
    const sustainedRam = evaluateResourcePolicy({
      now: 2_005_000,
      config: splitCfg,
      state: blip1.nextState,
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(40, 8, 0, 86.9, 0),
    })
    expect(sustainedRam.regime).toBe('contention')
    expect(sustainedRam.workerBootLimit).toBe(1)

    // Acute 94% RAM -> enters contention IMMEDIATELY on tick 1
    const acuteRam = evaluateResourcePolicy({
      now: 2_010_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: makeUnifiedNodes(40, 8, 0, 94, 0),
    })
    expect(acuteRam.regime).toBe('contention')
    expect(acuteRam.workerBootLimit).toBe(1)

    // 10D. computeDirSizeMb TTL cache + non-poisoning on root ENOENT (P2-2),
    // summarizeSandboxPools.totalRejectedPressure (P2-3), computeSandboxHealthDelta counter-reset invariants (P1-1),
    // and per-class Prometheus gauges + unified benchmark wiring (P1-2)
    const dirProbe = await makeTempDir('dsh-dirsize-cache-')
    const dirProbeExpire = await makeTempDir('dsh-dirsize-expire-')
    await fs.writeFile(path.join(dirProbe, 'a.bin'), Buffer.alloc(256 * 1024, 1))
    await fs.writeFile(path.join(dirProbeExpire, 'c.bin'), Buffer.alloc(512 * 1024, 3))
    const prevTtlEnv = process.env.DSH_CP_INVENTORY_CACHE_TTL_MS
    try {
      process.env.DSH_CP_INVENTORY_CACHE_TTL_MS = '60000'
      const firstMb = await computeDirSizeMb(dirProbe)
      expect(firstMb).toBe(0.25)
      // Add another 256 KiB while TTL is active -> cached value returned without re-walking
      await fs.writeFile(path.join(dirProbe, 'b.bin'), Buffer.alloc(256 * 1024, 2))
      expect(await computeDirSizeMb(dirProbe)).toBe(0.25)
      // TTL=0 bypasses cache -> sees updated 0.5 MB
      process.env.DSH_CP_INVENTORY_CACHE_TTL_MS = '0'
      expect(await computeDirSizeMb(dirProbe)).toBe(0.5)
      // Prime a fresh dir with short 25ms TTL, let TTL expire, delete rootDir -> root ENOENT MUST NOT poison cache with 0 MB!
      process.env.DSH_CP_INVENTORY_CACHE_TTL_MS = '25'
      expect(await computeDirSizeMb(dirProbeExpire)).toBe(0.5)
      await new Promise((r) => setTimeout(r, 45))
      await fs.rm(dirProbeExpire, { recursive: true, force: true })
      process.env.DSH_CP_INVENTORY_CACHE_TTL_MS = '60000'
      expect(await computeDirSizeMb(dirProbeExpire)).toBe(0.5)
      // Brand-new missing dir returns 0 and does not throw
      expect(await computeDirSizeMb(path.join(dirProbeExpire, 'never-existed'))).toBe(0)
    } finally {
      if (prevTtlEnv === undefined) delete process.env.DSH_CP_INVENTORY_CACHE_TTL_MS
      else process.env.DSH_CP_INVENTORY_CACHE_TTL_MS = prevTtlEnv
    }

    const poolSummary = summarizeSandboxPools(makeUnifiedNodes(45, 8, 4))
    expect(poolSummary.unified.totalRejectedPressure).toBe(7)
    expect(poolSummary.totalRejectedPressure).toBe(7)

    // computeSandboxHealthDelta: normal monotonic run including rejectedPressure
    const monotonicHealth = computeSandboxHealthDelta(
      { admitted: 10, completed: 8, exitedNonZero: 2, execInfraFailed: 0, infraFailed: 1, timedOut: 1, rejectedFull: 5, rejectedPressure: 2 },
      { admitted: 110, completed: 88, exitedNonZero: 22, execInfraFailed: 2, infraFailed: 13, timedOut: 11, rejectedFull: 25, rejectedPressure: 12 },
    )
    expect(monotonicHealth.rejectedFull).toBe(20)
    expect(monotonicHealth.rejectedPressure).toBe(10)
    expect(monotonicHealth.rejected429).toBe(30)
    expect(monotonicHealth.timedOut).toBe(10)
    expect(monotonicHealth.execInfraFailed).toBe(2)
    expect(monotonicHealth.infraFailed).toBe(12)
    expect(monotonicHealth.execInfraHealthPct).toBe(98.04)
    expect(monotonicHealth.admissionHealthPct).toBe(70.42)
    expect(monotonicHealth.backpressureRatePct).toBe(28.17)
    expect(monotonicHealth.admissionHealthPct).toBeLessThanOrEqual(monotonicHealth.execInfraHealthPct)

    // computeSandboxHealthDelta: counter reset across runner restart MUST preserve invariants (P1-1)
    const resetHealth = computeSandboxHealthDelta(
      { admitted: 500, completed: 400, exitedNonZero: 40, execInfraFailed: 50, infraFailed: 60, timedOut: 10, rejectedFull: 100, rejectedPressure: 20 },
      { admitted: 30, completed: 10, exitedNonZero: 5, execInfraFailed: 5, infraFailed: 25, timedOut: 20, rejectedFull: 5, rejectedPressure: 25 },
    )
    expect(resetHealth.infraFailed).toBe(resetHealth.execInfraFailed + resetHealth.timedOut)
    expect(resetHealth.rejected429).toBe(resetHealth.rejectedFull + resetHealth.rejectedPressure)
    expect(resetHealth.admissionHealthPct).toBeLessThanOrEqual(resetHealth.execInfraHealthPct)
    expect(resetHealth.backpressureRatePct).toBeGreaterThanOrEqual(0)
    expect(resetHealth.backpressureRatePct).toBeLessThanOrEqual(100)

    // Round-3 P2-2 regression: mergeSandboxPoolTotal / mergeSandboxExecClassTotal / sandboxPoolsToCounterSnapshot
    // MUST reflect live nodes=0/capacity=0 while preserving last-seen cumulative counters if unified nodes disconnect before final poll
    const zeroPool = {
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
    }
    const onlineUnified = mergeSandboxPoolTotal(zeroPool, {
      onlineNodes: 1,
      capacity: 8,
      totalAdmitted: 250,
      totalCompleted: 240,
      totalExitedNonZero: 8,
      totalExecInfraFailed: 1,
      totalInfraFailed: 2,
      totalQueued: 30,
      totalTimedOut: 1,
      totalRejectedFull: 12,
      totalRejectedPressure: 4,
    })
    expect(onlineUnified.nodes).toBe(1)
    expect(onlineUnified.admitted).toBe(250)
    expect(onlineUnified.rejectedPressure).toBe(4)

    const disconnectedUnified = mergeSandboxPoolTotal(onlineUnified, {
      onlineNodes: 0,
      capacity: 0,
      totalAdmitted: 0,
      totalCompleted: 0,
      totalExitedNonZero: 0,
      totalExecInfraFailed: 0,
      totalInfraFailed: 0,
      totalQueued: 0,
      totalTimedOut: 0,
      totalRejectedFull: 0,
      totalRejectedPressure: 0,
    })
    expect(disconnectedUnified.nodes).toBe(0)
    expect(disconnectedUnified.capacity).toBe(0)
    expect(disconnectedUnified.admitted).toBe(250)
    expect(disconnectedUnified.completed).toBe(240)
    expect(disconnectedUnified.exitedNonZero).toBe(8)
    expect(disconnectedUnified.execInfraFailed).toBe(1)
    expect(disconnectedUnified.timedOut).toBe(1)
    expect(disconnectedUnified.rejectedFull).toBe(12)
    expect(disconnectedUnified.rejectedPressure).toBe(4)

    const onlineBatchLane = mergeSandboxExecClassTotal(
      { capacity: 0, peakRunning: 0, peakQueued: 0, peakQueueWaitP95Ms: 0, admitted: 0, timedOut: 0, rejectedFull: 0 },
      { running: 7, capacity: 8, queued: 10, queueWaitP95Ms: 420, totalAdmitted: 180, totalTimedOut: 1, totalRejectedFull: 12 },
      true,
    )
    const disconnectedBatchLane = mergeSandboxExecClassTotal(
      onlineBatchLane,
      { running: 0, capacity: 0, queued: 0, queueWaitP95Ms: 0, totalAdmitted: 0, totalTimedOut: 0, totalRejectedFull: 0 },
      false,
    )
    expect(disconnectedBatchLane.capacity).toBe(0)
    expect(disconnectedBatchLane.peakRunning).toBe(7)
    expect(disconnectedBatchLane.peakQueued).toBe(10)
    expect(disconnectedBatchLane.peakQueueWaitP95Ms).toBe(420)
    expect(disconnectedBatchLane.admitted).toBe(180)
    expect(disconnectedBatchLane.timedOut).toBe(1)
    expect(disconnectedBatchLane.rejectedFull).toBe(12)

    const preservedAfterSnap = sandboxPoolsToCounterSnapshot([disconnectedUnified])
    const preservedHealth = computeSandboxHealthDelta(
      { admitted: 50, completed: 40, exitedNonZero: 8, execInfraFailed: 0, infraFailed: 0, timedOut: 0, rejectedFull: 2, rejectedPressure: 0 },
      preservedAfterSnap,
    )
    expect(preservedHealth.admitted).toBe(200)
    expect(preservedHealth.completed).toBe(200)
    expect(preservedHealth.rejected429).toBe(14)
    expect(preservedHealth.execInfraFailed).toBe(1)

    const promText = renderPrometheusMetrics(makeUnifiedNodes(45, 8, 4), {
      config: splitCfg,
      regime: 'balanced',
      dockerScaler: { available: false, socketPath: '/var/run/docker.sock', reason: 'test' },
      autoscaledWorkers: [],
      lastTickAt: new Date().toISOString(),
      lastDecision: null,
      inFlightScaleOp: null,
      recentActions: [],
    })
    expect(promText).toContain('dsh_sandbox_class_running{node="sandbox-runner-1",class="fast"} 2')
    expect(promText).toContain('dsh_sandbox_class_capacity{node="sandbox-runner-1",class="fast"} 32')
    expect(promText).toContain('dsh_sandbox_class_running{node="sandbox-runner-1",class="batch"} 8')
    expect(promText).toContain('dsh_sandbox_class_queued{node="sandbox-runner-1",class="batch"} 4')
    expect(promText).toContain('dsh_sandbox_class_capacity{node="sandbox-runner-1",class="background"} 16')

    const benchSrc = await fs.readFile(path.resolve(process.cwd(), 'benchmarks/cluster-e2e-load.ts'), 'utf8')
    expect(benchSrc).toContain('sbx.pools?.unified')
    expect(benchSrc).toContain('sbx.pools?.execClasses')
    expect(benchSrc).toContain('computeSandboxHealthDelta(')
    expect(benchSrc).toContain('mergeSandboxPoolTotal(')
    expect(benchSrc).toContain('mergeSandboxExecClassTotal(')
    expect(benchSrc).toContain('readSandboxOutcomeSnapshot(telemetry.sandboxPoolTotals)')
    expect(benchSrc).toContain('totalRejectedPressure')
    expect(benchSrc).toContain('UNIFIED')
    expect(benchSrc).toContain('execInfraErr=')
  }, 30_000)

  it('11. Explicit run_in_background propagation via real Cordis + upstream LocalJobRegistry AsyncLocalStorage & standalone http.server background rules', async () => {
    // 11A. Standalone local static HTTP servers & pure waits -> background; compound scripts, substitutions & help/version probes -> fast
    expect(classifySandboxExecClass(['bash', '-c', 'python3 -m http.server 8000'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'python3 -u -m http.server 8000 --bind 127.0.0.1'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'npx http-server -p 8080'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'npx -y serve dist'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f /tmp/app.log'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'sleep 30'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'watch -n 2 ls -la'])).toBe('background')
    // `watch` subcommand flags like `-h` (`df -h`, `free -h`) MUST stay background, while `watch --help` / `watch -h` stays fast (P2-2)
    expect(classifySandboxExecClass(['bash', '-c', 'watch -n 2 df -h'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'watch free -h'])).toBe('background')
    expect(classifySandboxExecClass(['bash', '-c', 'watch --help'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'watch -h'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'watch   '])).toBe('fast')

    // Must NOT misclassify non-follow tail, compound verification scripts, command substitutions, or --help/--version probes
    expect(classifySandboxExecClass(['bash', '-c', 'tail -n 20 /tmp/app.log'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f /tmp/app.log | head -n 5'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f $(g++ -O2 main.cpp -o main && echo /tmp/a.log)'])).toBe('batch')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f <(g++ -O2 main.cpp -o main)'])).toBe('batch')
    expect(classifySandboxExecClass(['bash', '-c', 'python3 -m http.server --help'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'npx http-server --version'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f --help'])).toBe('fast')
    expect(
      classifySandboxExecClass([
        'bash',
        '-c',
        'python3 -m http.server 8000 & sleep 1 && curl -s http://127.0.0.1:8000 && kill $!',
      ]),
    ).toBe('fast')

    // Strict O(N) ReDoS regression guard (P0-1): pathological trailing spaces before rejected `;` MUST complete in <50ms
    const redosStart = performance.now()
    expect(classifySandboxExecClass(['bash', '-c', 'python3 -m http.server ' + ' '.repeat(10_000) + ';'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'watch ' + ' '.repeat(10_000) + ';'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'npx serve ' + ' '.repeat(10_000) + ';'])).toBe('fast')
    expect(classifySandboxExecClass(['bash', '-c', 'tail -f ' + ' '.repeat(50_000) + ';'])).toBe('fast')
    expect(performance.now() - redosStart).toBeLessThan(50)

    // 11B. Real Cordis Context + TenantRemoteSandboxProvider mounted BEFORE real upstream @deepseek-ai/dsh-jobs-local
    process.env.DSH_INTERNAL_SECRET = 'test-secret-bg-job-propagation'
    const wsDir = await makeTempDir('dsh-bg-jobs-')
    const dshPkgDir = await fs.realpath(path.resolve(process.cwd(), 'apps/worker/node_modules/@deepseek-ai/dsh'))
    const dshRequire = createRequire(path.join(dshPkgDir, 'package.json'))
    const { LocalJobRegistry } = dshRequire('@deepseek-ai/dsh-jobs-local') as {
      LocalJobRegistry: {
        new (ctx: WorkerCordisContext, config: Record<string, unknown>): unknown
        prototype: { start: unknown }
      }
    }

    const rootCtx = new Context() as WorkerCordisContext & {
      plugin: (plugin: unknown, config?: unknown) => { dispose: () => Promise<void> }
      fiber: { dispose: () => Promise<void> }
      jobs?: {
        attachController: (name: string) => () => void
        start: (spec: Record<string, unknown>) => string
      }
    }

    // Mount TenantRemoteSandboxProvider inside a disposable child plugin BEFORE LocalJobRegistry (exact production boot order)
    let provider!: TenantRemoteSandboxProvider
    const providerFiber = rootCtx.plugin({
      name: 'test-remote-sandbox-mount',
      apply(pCtx: WorkerCordisContext) {
        provider = new TenantRemoteSandboxProvider(pCtx as never, {
          userId: 'u-bg-test',
          username: 'bguser',
          workspaceRoot: wsDir,
          allowNetwork: false,
          sandboxPoolUrl: 'http://127.0.0.1:4101',
        })
      },
    })
    rootCtx.plugin(LocalJobRegistry, {})
    await new Promise((r) => setImmediate(r))

    try {
      expect(rootCtx.jobs).toBeDefined()
      rootCtx.jobs!.attachController('test-controller')

      const extractExecClass = (argv: readonly string[]): string => {
        const specIdx = argv.indexOf('--spec-b64')
        if (specIdx !== -1 && argv[specIdx + 1]) {
          const decoded = JSON.parse(Buffer.from(argv[specIdx + 1]!, 'base64').toString('utf8')) as {
            execClass?: string
          }
          return decoded.execClass ?? ''
        }
        const clsIdx = argv.indexOf('--exec-class')
        if (clsIdx !== -1 && argv[clsIdx + 1]) return argv[clsIdx + 1]!
        return ''
      }

      let bgExecClass = ''
      let fgBatchExecClass = ''
      let fgFastExecClass = ''
      let nonBashDirectExecClass = ''
      let protoFgExecClass = ''

      // Launch concurrent background bash job, foreground bash job, non-bash background job, and prototype-inherited spec
      const bgDone = new Promise<void>((resolve, reject) => {
        rootCtx.jobs!.start({
          kind: 'bash',
          label: 'bg-compile',
          run: () => ({
            done: (async () => {
              await new Promise((r) => setTimeout(r, 20))
              const confined = await provider.confine(['bash', '-c', 'g++ -O2 main.cpp -o main'], {
                mode: 'workspace-write',
                workspaceRoot: wsDir,
              })
              bgExecClass = extractExecClass(confined.argv)
              resolve()
              return { status: 'completed', detail: 'ok' }
            })().catch((err) => {
              reject(err)
              return { status: 'failed', detail: String(err) }
            }),
            cancel: () => {},
          }),
        })
      })

      const fgDone = new Promise<void>((resolve, reject) => {
        rootCtx.jobs!.start({
          kind: 'bash',
          label: 'fg-compile',
          attached: true,
          run: () => ({
            done: (async () => {
              await new Promise((r) => setTimeout(r, 10))
              const confinedHeavy = await provider.confine(['bash', '-c', 'g++ -O2 main.cpp -o main'], {
                mode: 'workspace-write',
                workspaceRoot: wsDir,
              })
              const confinedFast = await provider.confine(['bash', '-c', 'ls -la'], {
                mode: 'read-only',
                workspaceRoot: wsDir,
              })
              fgBatchExecClass = extractExecClass(confinedHeavy.argv)
              fgFastExecClass = extractExecClass(confinedFast.argv)
              resolve()
              return { status: 'completed', detail: 'ok' }
            })().catch((err) => {
              reject(err)
              return { status: 'failed', detail: String(err) }
            }),
            cancel: () => {},
          }),
        })
      })

      // Non-bash background job (`kind: 'subagent'`, attached omitted) calling provider.confine directly MUST NOT leak background (P1-2)
      const nonBashDone = new Promise<void>((resolve, reject) => {
        rootCtx.jobs!.start({
          kind: 'subagent',
          label: 'subagent-bg',
          run: () => ({
            done: (async () => {
              await new Promise((r) => setTimeout(r, 12))
              const confined = await provider.confine(['bash', '-c', 'g++ -O2 main.cpp -o main'], {
                mode: 'workspace-write',
                workspaceRoot: wsDir,
              })
              nonBashDirectExecClass = extractExecClass(confined.argv)
              resolve()
              return { status: 'completed', detail: 'ok' }
            })().catch((err) => {
              reject(err)
              return { status: 'failed', detail: String(err) }
            }),
            cancel: () => {},
          }),
        })
      })

      // Spec with prototype-inherited fields (`attached: true`, `kind`, `label`, `run`) MUST preserve prototype & stay foreground (P2-1)
      const protoDone = new Promise<void>((resolve, reject) => {
        const protoSpec = Object.create({
          kind: 'bash',
          label: 'proto-fg',
          attached: true,
          run() {
            return {
              done: (async () => {
                const confined = await provider.confine(['bash', '-c', 'g++ -O2 main.cpp -o main'], {
                  mode: 'workspace-write',
                  workspaceRoot: wsDir,
                })
                protoFgExecClass = extractExecClass(confined.argv)
                resolve()
                return { status: 'completed', detail: 'ok' }
              })().catch((err) => {
                reject(err)
                return { status: 'failed', detail: String(err) }
              }),
              cancel: () => {},
            }
          },
        }) as Record<string, unknown>
        rootCtx.jobs!.start(protoSpec)
      })

      await Promise.all([bgDone, fgDone, nonBashDone, protoDone])
      expect(bgExecClass).toBe('background')
      expect(fgBatchExecClass).toBe('batch')
      expect(fgFastExecClass).toBe('fast')
      expect(nonBashDirectExecClass).toBe('batch')
      expect(protoFgExecClass).toBe('batch')

      // Direct call outside any jobs.start MUST also keep normal classification
      const directConfined = await provider.confine(['bash', '-c', 'g++ -O2 main.cpp -o main'], {
        mode: 'workspace-write',
        workspaceRoot: wsDir,
      })
      expect(extractExecClass(directConfined.argv)).toBe('batch')

      // Real Cordis consumer plugin fiber (`inject: ['jobs']`, matching dsh-tool-bash's exact `locate()` path) (P2-3)
      let pluginBgExecClass = ''
      await new Promise<void>((resolve, reject) => {
        rootCtx.plugin({
          name: 'test-bash-consumer-fiber',
          inject: ['jobs'],
          apply(consumerCtx: typeof rootCtx) {
            consumerCtx.jobs!.start({
              kind: 'bash',
              label: 'plugin-fiber-bg',
              run: () => ({
                done: (async () => {
                  const confined = await provider.confine(['bash', '-c', 'pytest tests/'], {
                    mode: 'workspace-write',
                    workspaceRoot: wsDir,
                  })
                  pluginBgExecClass = extractExecClass(confined.argv)
                  resolve()
                  return { status: 'completed', detail: 'ok' }
                })().catch((err) => {
                  reject(err)
                  return { status: 'failed', detail: String(err) }
                }),
                cancel: () => {},
              }),
            })
          },
        })
      })
      expect(pluginBgExecClass).toBe('background')

      // Disposing providerFiber MUST cleanly unwrap rawJobs.start back to LocalJobRegistry.prototype.start (P1-1)
      const CORDIS_ORIGINAL = Symbol.for('cordis.original')
      const rawJobs = (rootCtx.jobs as unknown as Record<symbol, { start?: unknown }>)[CORDIS_ORIGINAL]!
      expect(Object.prototype.hasOwnProperty.call(rawJobs, 'start')).toBe(true)
      await providerFiber.dispose()
      expect(Object.prototype.hasOwnProperty.call(rawJobs, 'start')).toBe(false)
      expect(rawJobs.start).toBe(LocalJobRegistry.prototype.start)
    } finally {
      await rootCtx.fiber.dispose()
    }
  })
})
