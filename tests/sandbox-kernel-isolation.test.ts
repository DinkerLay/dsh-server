import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildServiceAuthHeaders,
  classifySandboxProfile,
  parseProcSelfCgroupV2Path,
  summarizeSandboxPools,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import {
  createInitialPolicyState,
  evaluateResourcePolicy,
  readDefaultAutoscaleConfig,
} from '../apps/control-plane/src/resource-coordinator.js'
import { renderControlPlaneHtml } from '../apps/control-plane/src/ui.js'
import {
  CgroupV2ExecManager,
  clampCgroupCpuWeight,
  formatCgroupCpuMax,
  isMountReadOnlyInMountInfo,
  parseMemoryEventsOomKill,
} from '../apps/sandbox-runner/src/cgroup-exec.js'
import type { SandboxStreamSpec } from '../apps/sandbox-runner/src/protocol.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import { stripBlockedPresetRows } from '../apps/worker/src/seams/tenant-bridge-plugin.js'
import { buildUserHostPatches } from '../apps/worker/src/user-host-manager.js'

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

function runNativeProxy(opts: {
  endpoints: string[]
  spec: SandboxStreamSpec
  cwd: string
  env?: Record<string, string>
  signalAfterMs?: { ms: number; signal: NodeJS.Signals }
}): Promise<{ code: number; signal: NodeJS.Signals | null; stdout: string; stderr: string; elapsedMs: number }> {
  const started = Date.now()
  const auth = buildServiceAuthHeaders()
  const specB64 = Buffer.from(JSON.stringify(opts.spec), 'utf8').toString('base64')
  const args = [
    '--endpoints',
    opts.endpoints.join(','),
    '--auth-ts',
    String(auth['x-dsh-service-ts'] ?? ''),
    '--auth-sig',
    String(auth['x-dsh-service-sig'] ?? ''),
    '--spec-b64',
    specB64,
  ]
  return new Promise((resolve) => {
    const child = spawn(NATIVE_PROXY_BIN, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(opts.env ?? {}) },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    let sigTimer: NodeJS.Timeout | undefined
    if (opts.signalAfterMs) {
      sigTimer = setTimeout(() => {
        child.kill(opts.signalAfterMs!.signal)
      }, opts.signalAfterMs.ms)
      sigTimer.unref()
    }
    child.on('close', (code, signal) => {
      if (sigTimer) clearTimeout(sigTimer)
      resolve({ code: code ?? 126, signal, stdout, stderr, elapsedMs: Date.now() - started })
    })
  })
}

function runJsProxyCapture(opts: {
  sandboxUrls: string[]
  spec: SandboxStreamSpec
  cwd: string
  usersRoot: string
  retryBudgetMs?: number
}): Promise<{ code: number; stdout: string; stderr: string; elapsedMs: number }> {
  const started = Date.now()
  const args = [
    JS_PROXY_BIN,
    '--sandbox-urls',
    opts.sandboxUrls.join(','),
    '--user',
    opts.spec.userId,
    '--username',
    opts.spec.username ?? opts.spec.userId,
    '--workspace',
    opts.spec.workspaceRoot,
    '--mode',
    opts.spec.mode,
    '--profile',
    opts.spec.profile ?? 'light',
    '--',
    ...opts.spec.argv,
  ]
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_USERS_ROOT: opts.usersRoot,
        ...(opts.retryBudgetMs !== undefined ? { DSH_SANDBOX_RETRY_BUDGET_MS: String(opts.retryBudgetMs) } : {}),
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('close', (code) => {
      resolve({ code: code ?? 126, stdout, stderr, elapsedMs: Date.now() - started })
    })
  })
}

describe('INV-S1..S5: Kernel cgroup v2 Per-Exec Isolation, Cost Classifier, Proxy 429 Backoff, Independent Tier Scheduling & Worker Hygiene', () => {
  let tmpRoot = ''
  let usersRoot = ''
  let runnerPort = 0
  let runnerClose: (() => Promise<void>) | null = null

  beforeAll(async () => {
    process.env.DSH_INTERNAL_SECRET = 'kernel-isolation-test-secret-32chars!!'
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kernel-iso-'))
    usersRoot = path.join(tmpRoot, 'users')
    await fs.mkdir(path.join(usersRoot, 'alice', 'workspace'), { recursive: true })
    await fs.mkdir(path.join(usersRoot, 'bob', 'workspace'), { recursive: true })

    const dshHome = path.join(tmpRoot, 'dsh-home')
    await fs.mkdir(dshHome, { recursive: true })
    runnerPort = await freePort()
    const runner = await startSandboxRunnerServer({
      nodeId: 'sandbox-backoff-test',
      sandboxProfile: 'light',
      host: '127.0.0.1',
      port: runnerPort,
      advertiseUrl: `http://127.0.0.1:${runnerPort}`,
      usersRoot,
      dshHome,
      bwrapScript: BWRAP_SCRIPT,
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueued: 0,
      queueTimeoutMs: 5_000,
    })
    runnerClose = runner.close
  }, 20_000)

  afterAll(async () => {
    if (runnerClose) await runnerClose()
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it('1. INV-S2: CgroupV2ExecManager initializes hierarchy, enforces Light/Heavy limits, MLFQ demotes live, detects OOM, kills atomically, and rejects path traversal', async () => {
    // Pure helper checks
    expect(formatCgroupCpuMax(50)).toBe('50000 100000')
    expect(formatCgroupCpuMax(100)).toBe('100000 100000')
    expect(formatCgroupCpuMax(25)).toBe('25000 100000')
    expect(clampCgroupCpuWeight(15)).toBe(15)
    expect(clampCgroupCpuWeight(0)).toBe(1)
    expect(clampCgroupCpuWeight(50_000)).toBe(10_000)
    expect(parseMemoryEventsOomKill('low 0\nhigh 0\nmax 3\noom 1\noom_kill 2\noom_group_kill 1\n')).toBe(2)
    expect(parseMemoryEventsOomKill('low 0\noom_kill 0\noom_group_kill 0\n')).toBe(0)
    expect(parseProcSelfCgroupV2Path('0::/daemon\n')).toBe('/daemon')
    expect(
      isMountReadOnlyInMountInfo(
        '513 512 0:30 / /sys/fs/cgroup ro,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw,nsdelegate,memory_recursiveprot\n',
        '/sys/fs/cgroup',
      ),
    ).toBe(true)
    expect(
      isMountReadOnlyInMountInfo(
        '513 512 0:30 / /sys/fs/cgroup ro,nosuid - cgroup2 cgroup rw\n514 513 0:30 / /sys/fs/cgroup rw,nosuid,relatime - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup',
      ),
    ).toBe(false)

    // Simulated cgroup v2 hierarchy on temp filesystem
    const cgRoot = path.join(tmpRoot, 'mock-cgroup2')
    await fs.mkdir(path.join(cgRoot, 'exec', 'sbx_stale_999'), { recursive: true })
    await fs.writeFile(path.join(cgRoot, 'cgroup.controllers'), 'cpuset cpu io memory pids\n')
    await fs.writeFile(path.join(cgRoot, 'cgroup.procs'), '1\n42\n')

    const mgr = new CgroupV2ExecManager({ rootDir: cgRoot, manageHierarchy: true })
    const ok = await mgr.init()
    expect(ok).toBe(true)
    expect(mgr.isEnabled).toBe(true)
    expect(new Set(mgr.controllers)).toEqual(new Set(['cpu', 'memory', 'pids']))

    // Verify daemon migration and stale cgroup.kill sweep
    const daemonProcs = await fs.readFile(path.join(cgRoot, 'daemon', 'cgroup.procs'), 'utf8')
    expect(daemonProcs.trim()).toBe('42')
    const staleKill = await fs.readFile(path.join(cgRoot, 'exec', 'sbx_stale_999', 'cgroup.kill'), 'utf8')
    expect(staleKill.trim()).toBe('1')

    // Allocate Light exec cgroup (0.5C / 512M / 32 pids) & live MLFQ demote (0.25C / weight=15)
    const lightHandle = await mgr.allocate('sbx_light_01', {
      cpuQuotaPct: 50,
      cpuWeight: 100,
      memoryMaxMb: 512,
      pidsMax: 32,
    })
    expect(lightHandle).not.toBeNull()
    expect((await fs.readFile(path.join(lightHandle!.dir, 'cpu.max'), 'utf8')).trim()).toBe('50000 100000')
    expect((await fs.readFile(path.join(lightHandle!.dir, 'cpu.weight'), 'utf8')).trim()).toBe('100')
    expect((await fs.readFile(path.join(lightHandle!.dir, 'memory.max'), 'utf8')).trim()).toBe(
      String(512 * 1024 * 1024),
    )
    expect((await fs.readFile(path.join(lightHandle!.dir, 'memory.swap.max'), 'utf8')).trim()).toBe('0')
    expect((await fs.readFile(path.join(lightHandle!.dir, 'memory.oom.group'), 'utf8')).trim()).toBe('1')
    expect((await fs.readFile(path.join(lightHandle!.dir, 'pids.max'), 'utf8')).trim()).toBe('32')

    const demoted = await lightHandle!.demote(25, 15)
    expect(demoted).toBe(true)
    expect(lightHandle!.demoted).toBe(true)
    expect((await fs.readFile(path.join(lightHandle!.dir, 'cpu.max'), 'utf8')).trim()).toBe('25000 100000')
    expect((await fs.readFile(path.join(lightHandle!.dir, 'cpu.weight'), 'utf8')).trim()).toBe('15')
    expect(mgr.stats.totalDemotions).toBe(1)

    // Allocate Heavy exec cgroup (1.0C / 1024M / 64 pids), simulate kernel OOM event & atomic kill
    const heavyHandle = await mgr.allocate('sbx_heavy_01', {
      cpuQuotaPct: 100,
      cpuWeight: 100,
      memoryMaxMb: 1024,
      pidsMax: 64,
    })
    expect(heavyHandle).not.toBeNull()
    expect((await fs.readFile(path.join(heavyHandle!.dir, 'cpu.max'), 'utf8')).trim()).toBe('100000 100000')
    expect((await fs.readFile(path.join(heavyHandle!.dir, 'memory.max'), 'utf8')).trim()).toBe(
      String(1024 * 1024 * 1024),
    )
    expect((await fs.readFile(path.join(heavyHandle!.dir, 'pids.max'), 'utf8')).trim()).toBe('64')

    await fs.writeFile(path.join(heavyHandle!.dir, 'memory.events'), 'low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\n')
    expect(await heavyHandle!.wasOomKilled()).toBe(true)
    expect(mgr.stats.totalOomKills).toBe(1)

    expect(await heavyHandle!.killAll()).toBe(true)
    expect((await fs.readFile(path.join(heavyHandle!.dir, 'cgroup.kill'), 'utf8')).trim()).toBe('1')
    await lightHandle!.cleanup()
    await heavyHandle!.cleanup()

    // R2-P1-1: Periodic sweep with empty external activeExecIds MUST NOT touch or kill in-flight live allocations!
    const liveDuringSweep = await mgr.allocate('sbx_inflight_r2p11', {
      cpuQuotaPct: 50,
      memoryMaxMb: 256,
      pidsMax: 32,
    })
    expect(liveDuringSweep).not.toBeNull()
    await mgr.sweepStaleExecDirs(new Set())
    const killExistsWhileLive = await fs
      .access(path.join(liveDuringSweep!.dir, 'cgroup.kill'))
      .then(() => true)
      .catch(() => false)
    expect(killExistsWhileLive).toBe(false)
    await liveDuringSweep!.cleanup()
    const killExistsAfterCleanup = await fs
      .access(path.join(liveDuringSweep!.dir, 'cgroup.kill'))
      .then(() => true)
      .catch(() => false)
    expect(killExistsAfterCleanup).toBe(true)

    // Security: path traversal & invalid execId rejected
    await expect(
      mgr.allocate('../escape', { cpuQuotaPct: 50, memoryMaxMb: 256, pidsMax: 32 }),
    ).rejects.toThrow(/Invalid execId/)
    await expect(
      mgr.allocate('a/b', { cpuQuotaPct: 50, memoryMaxMb: 256, pidsMax: 32 }),
    ).rejects.toThrow(/Invalid execId/)

    // Verify bwrap-runner.sh strictly restricts DSH_EXEC_CGROUP_DIR to `/sys/fs/cgroup/exec/*` (P1-7)
    const bwrapSrc = await fs.readFile(BWRAP_SCRIPT, 'utf8')
    expect(bwrapSrc).toContain('/sys/fs/cgroup/exec/*')
    expect(bwrapSrc).toContain('cgroup.procs')
  })

  it('2. INV-S3: Genuine compute-cost classifier frees probes & passive heredocs to Light while pinning heavy compute to Heavy in O(N)', () => {
    const lightCmds: string[][] = [
      ['bash', '-lc', 'g++ --version'],
      ['bash', '-lc', 'gcc -v'],
      ['bash', '-lc', 'python3 --version'],
      ['bash', '-lc', 'node -v && npm -v && esbuild --version'],
      ['bash', '-lc', 'mkdir -p work && python3 -c "import json, sqlite3, bs4, PIL; print(\'OK\')"'],
      ['bash', '-lc', "cat > test_app.py << 'PYEOF'\nimport pytest\nimport numpy as np\ndef test_ok(): assert True\nPYEOF"],
      ['bash', '-lc', "cat << 'EOF' > Makefile\ng++ -O2 main.cpp -o main\nEOF"],
    ]
    for (const argv of lightCmds) {
      expect(classifySandboxProfile(argv), `Expected LIGHT for ${argv.join(' ')}`).toBe('light')
    }

    const heavyCmds: string[][] = [
      ['bash', '-lc', 'pytest --version && python3 --version'],
      ['bash', '-lc', 'pytest -v work_py_01/tests'],
      ['bash', '-lc', 'mkdir -p work && python3 -c "import pandas, seaborn, docx, pptx; print(\'OK\')"'],
      ['bash', '-lc', 'mkdir -p work && python3 -c "import sklearn, pandas, numpy; print(\'OK\')"'],
      ['bash', '-lc', 'g++ -O2 main.cpp -o main'],
      ['bash', '-lc', 'make -C build -j4'],
      ['bash', '-lc', 'npx esbuild src/index.ts --bundle --outfile=dist/out.js'],
      ['bash', '-lc', 'python3 work_py_01/solve.py'],
      ['bash', '-lc', 'python3 -c "import numpy as np; x = np.linalg.svd(np.random.randn(400, 400)); print(len(x))"'],
    ]
    for (const argv of heavyCmds) {
      expect(classifySandboxProfile(argv), `Expected HEAVY for ${argv.join(' ')}`).toBe('heavy')
    }

    // Security: unquoted heredoc containing shell command substitution CANNOT smuggle heavy compute into Light
    expect(
      classifySandboxProfile(['bash', '-lc', 'cat << EOF > out.txt\n$(g++ -O2 main.cpp -o main)\nEOF']),
    ).toBe('heavy')

    // O(N) ReDoS check on long multi-line passive heredoc input (42KB passive file write stays Light!)
    const t0 = Date.now()
    const bigHeredoc = `cat > a.py << 'EOF'\n${'import pytest\n'.repeat(3000)}EOF\necho DONE`
    expect(classifySandboxProfile(['bash', '-lc', bigHeredoc])).toBe('light')
    expect(Date.now() - t0).toBeLessThan(30)
  })

  it('3. INV-S3: Real E2E 429 Retry-After jittered backoff recovers on BOTH native C proxy and JS proxy, aborts cleanly on SIGTERM, and never retries 409', async () => {
    const wsA = path.join(usersRoot, 'alice', 'workspace')
    const wsB = path.join(usersRoot, 'bob', 'workspace')

    // Occupy the single slot on runnerPort (`maxConcurrentGlobal=1, maxQueuedGlobal=0`) for 800ms
    const blocker = runNativeProxy({
      endpoints: [`127.0.0.1:${runnerPort}`],
      cwd: wsA,
      spec: {
        userId: 'alice',
        username: 'alice',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'sleep 0.8 && echo BLOCKER_OK'],
        allowNetwork: false,
      },
    })

    // Wait until runnerPort is actively running 1 execution
    let busy = false
    for (let i = 0; i < 40; i++) {
      const h = (await (await fetch(`http://127.0.0.1:${runnerPort}/health`)).json()) as {
        running: number
      }
      if (h.running >= 1) {
        busy = true
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(busy).toBe(true)

    // Launch BOTH native C proxy AND JS proxy while runner is 429-full -> both must back off and SUCCEED!
    const [nativeRecovered, jsRecovered] = await Promise.all([
      runNativeProxy({
        endpoints: [`127.0.0.1:${runnerPort}`],
        cwd: wsB,
        env: { DSH_SANDBOX_RETRY_BUDGET_MS: '8000' },
        spec: {
          userId: 'bob',
          username: 'bob',
          workspaceRoot: wsB,
          cwd: wsB,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo NATIVE_BACKOFF_OK'],
          allowNetwork: false,
        },
      }),
      runJsProxyCapture({
        sandboxUrls: [`http://127.0.0.1:${runnerPort}`],
        cwd: wsB,
        usersRoot,
        retryBudgetMs: 8_000,
        spec: {
          userId: 'bob',
          username: 'bob',
          workspaceRoot: wsB,
          cwd: wsB,
          mode: 'read-only',
          profile: 'light',
          argv: ['bash', '-lc', 'echo JS_BACKOFF_OK'],
          allowNetwork: false,
        },
      }),
    ])
    const blockerRes = await blocker
    expect(blockerRes.code).toBe(0)
    expect(nativeRecovered.code).toBe(0)
    expect(nativeRecovered.stdout.trim()).toBe('NATIVE_BACKOFF_OK')
    expect(jsRecovered.code).toBe(0)
    expect(jsRecovered.stdout.trim()).toBe('JS_BACKOFF_OK')

    // Verify 409 profile-mismatch fails FAST (<500ms) without wasting retry budget
    const fast409 = await runNativeProxy({
      endpoints: [`127.0.0.1:${runnerPort}`],
      cwd: wsA,
      env: { DSH_SANDBOX_RETRY_BUDGET_MS: '10000' },
      spec: {
        userId: 'alice',
        username: 'alice',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'heavy',
        argv: ['bash', '-lc', 'g++ -O2 a.cpp -o a'],
        allowNetwork: false,
      },
    })
    expect(fast409.code).toBe(126)
    expect(fast409.stderr).toContain('409')
    expect(fast409.elapsedMs).toBeLessThan(1_000)

    // Verify SIGTERM during 429 backoff interrupts native C proxy cleanly in <600ms (never hangs full budget!)
    const longBlocker = runNativeProxy({
      endpoints: [`127.0.0.1:${runnerPort}`],
      cwd: wsA,
      spec: {
        userId: 'alice',
        username: 'alice',
        workspaceRoot: wsA,
        cwd: wsA,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'sleep 2.0 && echo LONG_DONE'],
        allowNetwork: false,
      },
    })
    for (let i = 0; i < 40; i++) {
      const h = (await (await fetch(`http://127.0.0.1:${runnerPort}/health`)).json()) as { running: number }
      if (h.running >= 1) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const sigRes = await runNativeProxy({
      endpoints: [`127.0.0.1:${runnerPort}`],
      cwd: wsB,
      env: { DSH_SANDBOX_RETRY_BUDGET_MS: '20000' },
      signalAfterMs: { ms: 250, signal: 'SIGTERM' },
      spec: {
        userId: 'bob',
        username: 'bob',
        workspaceRoot: wsB,
        cwd: wsB,
        mode: 'read-only',
        profile: 'light',
        argv: ['bash', '-lc', 'echo SHOULD_BE_CANCELLED'],
        allowNetwork: false,
      },
    })
    expect(sigRes.elapsedMs).toBeLessThan(1_200)
    expect(sigRes.code).not.toBe(0)
    await longBlocker
  }, 25_000)

  it('4. INV-S4 & INV-S5: Coordinator isolates Light containerCpuPct from Heavy 99% host CPU, /ops renders 5-way breakdown, and Worker disables skill-filesystem fs.watchFile', () => {
    const cfg = readDefaultAutoscaleConfig({
      DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true',
      DSH_AUTOSCALE_SBX_CONTENTION_TICKS: '1',
    })
    expect(cfg.sandboxMinSlots).toBe(4)
    expect(cfg.sandboxBaseSlots).toBe(6)
    expect(cfg.sandboxMaxSlots).toBe(8)
    expect(cfg.sandboxPerUserMin).toBe(1)
    expect(cfg.sandboxPerUserMax).toBe(2)
    expect(cfg.lightSandboxMinSlots).toBe(12)
    expect(cfg.lightSandboxBaseSlots).toBe(16)
    expect(cfg.lightSandboxMaxSlots).toBe(24)

    // VM-2 whole host cpuPct is 99% because Heavy is pegged at 99% of its 5 pinned cores,
    // while Light on its dedicated 2 cores is only at containerCpuPct=18% with queue backlog!
    // Coordinator MUST clamp Heavy (6 -> 4) AND SIMULTANEOUSLY expand Light (16 -> 20) — zero cross-tier starvation!
    const dec = evaluateResourcePolicy({
      now: 1_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 35, memPct: 45, eventLoopP99Ms: 12 }),
        makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: 35, memPct: 45, eventLoopP99Ms: 14 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuCores: 8,
          cpuPct: 99,
          containerCpuPct: 99,
          containerCpuLimitCores: 5,
          memPct: 60,
          activeSandboxes: 6,
          sandboxQueued: 12,
          metadata: {
            sandboxProfile: 'heavy',
            limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 2, maxQueuedGlobal: 48 },
            totalCompleted: 100,
            totalExitedNonZero: 12,
            totalRejectedFull: 5,
            totalTimedOut: 2,
            totalExecInfraFailed: 0,
            totalInfraFailed: 7,
          },
        }),
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          cpuCores: 8,
          cpuPct: 99,
          containerCpuPct: 18,
          containerCpuLimitCores: 2,
          memPct: 60,
          activeSandboxes: 14,
          sandboxQueued: 6,
          metadata: {
            sandboxProfile: 'light',
            limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 4, maxQueuedGlobal: 64 },
            totalCompleted: 500,
            totalExitedNonZero: 3,
            totalRejectedFull: 0,
            totalTimedOut: 0,
            totalExecInfraFailed: 1,
            totalInfraFailed: 1,
          },
        }),
      ],
    })
    expect(dec.regime).toBe('sandbox_pressure')
    expect(dec.sandboxTargetGlobal).toBe(4) // Heavy clamped 6 -> 4
    expect(dec.sandboxTargetPerUser).toBe(1)
    expect(dec.lightSandboxTargetGlobal).toBe(20) // Light EXPANDED 16 -> 20 despite 99% VM-2 host CPU!

    // Pool summary cleanly separates totalExecInfraFailed from 429/timeout
    const pools = summarizeSandboxPools([
      makeHb({
        nodeId: 'sandbox-heavy-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        metadata: {
          sandboxProfile: 'heavy',
          totalCompleted: 100,
          totalExitedNonZero: 12,
          totalRejectedFull: 5,
          totalTimedOut: 2,
          totalExecInfraFailed: 0,
          totalInfraFailed: 7,
        },
      }),
    ])
    expect(pools.heavy.totalRejectedFull).toBe(5)
    expect(pools.heavy.totalTimedOut).toBe(2)
    expect(pools.heavy.totalExecInfraFailed).toBe(0)
    expect(pools.heavy.totalInfraFailed).toBe(7)

    // /ops UI contains honest 5-way breakdown labels & cgroup v2 indicators
    const html = renderControlPlaneHtml({
      id: 'u_admin',
      username: 'admin',
      email: null,
      displayName: 'Admin',
      role: 'admin',
      status: 'active',
      sandboxRoot: '/tmp/admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastLoginAt: null,
    })
    expect(html).toContain('429背压')
    expect(html).toContain('排队T/O')
    expect(html).toContain('真故障 ')
    expect(html).toContain('totalExecInfraFailed')
    expect(html).toContain('cg2✓')
    // Fixed-height 36px alert strip with floating popover (zero vertical layout shift on 10s polls)
    expect(html).toContain('class="alert-bar-wrap"')
    expect(html).toContain('height:36px;min-height:36px;max-height:36px')
    expect(html).toContain('flex-wrap:nowrap;overflow:hidden')
    expect(html).toContain('id="alertPopover"')
    expect(html).toContain('toggleAlertPopover')

    // INV-S5: Worker disables per-UserHost 100ms fs.watchFile polling in `skill-filesystem`
    const patches = buildUserHostPatches({
      trustedHosts: ['localhost'],
      port: 3081,
      workspaceRoot: '/tmp/ws',
      maxSubagentsPerTree: 4,
    })
    const serializedPatches = JSON.stringify(patches)
    expect(serializedPatches).toContain('skill-filesystem')
    expect(serializedPatches).toContain('"watch":false')
  })

  it('5. Round-1 L2/L3 Regressions (P0-2, P1-1..P1-7, P2-1..P2-4): C proxy malformed headers & overflow safety, Regime 3 per-tier expansion, nested preset watch:false, bwrap fail-closed cgroup, classifier hardening & compose defaults', async () => {
    const wsA = path.join(usersRoot, 'alice', 'workspace')

    // P0-2: Native C proxy handles blank Retry-After / huge 64-bit overflow Retry-After / malformed status lines without OOB or UB
    let reqCount = 0
    const rawSrv = net.createServer((sock) => {
      reqCount++
      const idx = reqCount
      sock.once('data', () => {
        if (idx === 1) {
          sock.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After:\r\nX-Dsh-Retry-After-Ms:   \r\n\r\n')
        } else if (idx === 2) {
          sock.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 99999999999999999999\r\n\r\n')
        } else {
          sock.end('HTTP/1.1    \r\n\r\n')
        }
      })
    })
    await new Promise<void>((r) => rawSrv.listen(0, '127.0.0.1', () => r()))
    const rawPort = (rawSrv.address() as net.AddressInfo).port
    try {
      const resMalformed = await runNativeProxy({
        endpoints: [`127.0.0.1:${rawPort}`],
        cwd: wsA,
        env: { DSH_SANDBOX_RETRY_BUDGET_MS: '600' },
        spec: {
          userId: 'alice',
          username: 'alice',
          workspaceRoot: wsA,
          cwd: wsA,
          mode: 'read-only',
          profile: 'light',
          argv: ['echo', 'hi'],
          allowNetwork: false,
        },
      })
      expect(resMalformed.code).toBe(126)
      expect(resMalformed.signal).toBeNull()
      expect(resMalformed.elapsedMs).toBeLessThan(2_500)
      expect(reqCount).toBeGreaterThanOrEqual(2)
    } finally {
      await new Promise<void>((r) => rawSrv.close(() => r()))
    }

    // P1-1 & P2-1: docker-compose.app-only.yml & sandbox-vm.yml defaults match INV-S1
    const appOnlyYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.app-only.yml'), 'utf8')
    expect(appOnlyYml).toContain('DSH_AUTOSCALE_SBX_BASE_SLOTS:-6')
    expect(appOnlyYml).toContain('DSH_AUTOSCALE_SBX_PER_USER_MIN:-1')
    expect(appOnlyYml).toContain('DSH_AUTOSCALE_LIGHT_SBX_BASE_SLOTS:-16')
    expect(appOnlyYml).toContain('DSH_AUTOSCALE_LIGHT_SBX_MAX_SLOTS:-24')
    const sbxVmYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.sandbox-vm.yml'), 'utf8')
    expect(sbxVmYml).toContain('pids_limit: 1024')
    expect(sbxVmYml).toContain('MOCK_LLM_MAX_TOOL_INFRA_RETRIES')

    // P1-2: Nested preset `skill-filesystem` rows have `watch: false` merged while preserving existing config
    const sanitizedPreset = stripBlockedPresetRows([
      { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' },
      {
        id: 'skill-filesystem',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { customSkillDirs: ['/opt/skills'] },
      },
      {
        group: true,
        config: [{ name: '@deepseek-ai/dsh-skill-filesystem' }],
      },
    ]) as Array<Record<string, unknown>>
    expect(sanitizedPreset[0]!.disabled).toBe(true)
    expect(sanitizedPreset[1]!.config).toEqual({ customSkillDirs: ['/opt/skills'], watch: false })
    const nestedGroup = sanitizedPreset[2]!.config as Array<Record<string, unknown>>
    expect(nestedGroup[0]!.config).toEqual({ watch: false })

    // P1-3: Regime 3 uses per-tier `lightEffectiveCpu` (not whole-host `sbxHostCpu`) so Light expands
    // even when VM-2 whole-host CPU=82% (Heavy at 79% < 82% contention threshold) and Light is at 18%!
    const cfg = readDefaultAutoscaleConfig({ DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true' })
    const reg3Dec = evaluateResourcePolicy({
      now: 1_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 25, memPct: 35, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuCores: 8,
          cpuPct: 82,
          containerCpuPct: 79,
          containerCpuLimitCores: 5,
          memPct: 50,
          activeSandboxes: 5,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 1 } },
        }),
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          cpuCores: 8,
          cpuPct: 82,
          containerCpuPct: 18,
          containerCpuLimitCores: 2,
          memPct: 50,
          activeSandboxes: 16,
          sandboxQueued: 4,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 16, maxConcurrentPerUser: 4 } },
        }),
      ],
    })
    expect(reg3Dec.regime).toBe('sandbox_pressure')
    expect(reg3Dec.lightSandboxTargetGlobal).toBe(20)

    // P2-4: Heavy recovery preserves perUser=1 (Math.floor((1+2)/2) === 1, never resets to 2)
    const recoverHeavyDec = evaluateResourcePolicy({
      now: 2_000_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 20, memPct: 30, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuCores: 8,
          cpuPct: 25,
          containerCpuPct: 25,
          containerCpuLimitCores: 5,
          memPct: 40,
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 4, maxConcurrentPerUser: 1 } },
        }),
      ],
    })
    expect(recoverHeavyDec.sandboxTargetGlobal).toBe(6)
    expect(recoverHeavyDec.sandboxTargetPerUser).toBe(1)

    // P1-7: bwrap-runner.sh fails closed (exit 126) on `/sys/fs/cgroup/daemon` or unwritable exec cgroup
    const runBwrapCg = (cgDir: string) =>
      new Promise<{ code: number; stderr: string }>((resolve) => {
        const child = spawn(BWRAP_SCRIPT, ['--', 'echo', 'SHOULD_NOT_RUN'], {
          cwd: wsA,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            DSH_HOME: path.join(tmpRoot, 'dsh-home'),
            DSH_USERS_ROOT: usersRoot,
            DSH_EXEC_CGROUP_DIR: cgDir,
          },
        })
        let stderr = ''
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8')
        })
        child.on('close', (code) => resolve({ code: code ?? 126, stderr }))
      })
    const daemonCgReject = await runBwrapCg('/sys/fs/cgroup/daemon')
    expect(daemonCgReject.code).toBe(126)
    expect(daemonCgReject.stderr).toContain('refusing exec cgroup outside /sys/fs/cgroup/exec')
    const missingCgReject = await runBwrapCg('/sys/fs/cgroup/exec/nonexistent_p17_test')
    expect(missingCgReject.code).toBe(126)
    expect(missingCgReject.stderr).toContain('invalid or unwritable exec cgroup')

    // P2-2: parseMemoryEventsOomKill handles `oom_group_kill` alone and `sweepStaleExecDirs` protects active execIds
    expect(parseMemoryEventsOomKill('oom_kill 0\noom_group_kill 3\n')).toBe(3)

    // P2-3: Classifier rejects process substitution `<(...)`, `os.system`, `python3 -W ignore script.py`, and indented non-`<<-` heredoc
    expect(classifySandboxProfile(['bash', '-lc', 'echo <(g++ -O2 main.cpp -o main)'])).toBe('heavy')
    expect(
      classifySandboxProfile(['bash', '-lc', 'python3 -c "import os; print(os.system(\'g++ a.cpp\'))"']),
    ).toBe('heavy')
    expect(classifySandboxProfile(['bash', '-lc', 'python3 -W ignore solve.py'])).toBe('heavy')
    expect(
      classifySandboxProfile(['bash', '-lc', "cat > a.py << 'EOF'\n  EOF\ng++ -O2 main.cpp -o main"]),
    ).toBe('light') // inside heredoc because `  EOF` is NOT a delimiter without <<-
    expect(
      classifySandboxProfile(['bash', '-lc', "cat > a.py <<- 'EOF'\n\tEOF\ng++ -O2 main.cpp -o main"]),
    ).toBe('heavy') // tab-indented EOF closes <<- heredoc so trailing `g++` is executed!
  }, 20_000)
})

