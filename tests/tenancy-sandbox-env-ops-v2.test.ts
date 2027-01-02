import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import {
  buildServiceAuthHeaders,
  RedisClusterBus,
  summarizeSandboxPools,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import type { DshServerStore, UserQuota, UserRecord } from '@dsh-server/storage-pg'
import { renderControlPlaneHtml } from '../apps/control-plane/src/ui.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import { runSandboxProxy } from '../apps/sandbox-runner/src/proxy-client.js'
import { mountTenantBridge } from '../apps/worker/src/seams/tenant-bridge-plugin.js'

const execFileAsync = promisify(execFile)
const BWRAP_SCRIPT = path.resolve(process.cwd(), 'packages/sandbox/scripts/bwrap-runner.sh')

async function hasWorkingBwrap(): Promise<boolean> {
  try {
    await execFileAsync('bwrap', ['--ro-bind', '/', '/', '--unshare-pid', '--die-with-parent', '/bin/true'], {
      timeout: 5_000,
    })
    return true
  } catch {
    return false
  }
}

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

function makeWorkerHb(nodeId: string, overrides: Partial<LiveNodeHeartbeat> = {}): LiveNodeHeartbeat {
  const now = new Date().toISOString()
  return {
    nodeId,
    nodeRole: 'worker',
    tenancyMode: 'multi',
    tier: 'shared',
    endpointUrl: `http://${nodeId}:3081`,
    hostname: 'app-vm',
    status: 'online',
    cpuCores: 8,
    cpuPct: 18,
    load1m: 1.0,
    memTotalMb: 16384,
    memUsedMb: 4096,
    memPct: 25,
    nodeRssMb: 300,
    containerMemLimitMb: 1843,
    eventLoopP99Ms: 8,
    activeUsers: 0,
    activeWs: 0,
    activeAgents: 0,
    activeSandboxes: 0,
    sandboxQueued: 0,
    version: '2.0.0',
    startedAt: now,
    updatedAt: now,
    ...overrides,
  }
}

const TEST_USER: UserRecord = {
  id: 'u_inv_t1',
  username: 'alice_t1',
  email: 'alice@example.com',
  displayName: 'Alice T1',
  role: 'user',
  status: 'active',
  sandboxRoot: '/tmp/u_inv_t1/workspace',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  lastLoginAt: null,
}

const TEST_QUOTA: UserQuota = {
  userId: 'u_inv_t1',
  maxActiveSessions: 2,
  maxSubagentsPerTree: 2,
  maxTotalActiveAgents: 4,
  dailyRequestLimit: 1000,
  dailyTokenLimit: 10_000_000,
  workspaceQuotaMb: 512,
  allowSandboxAuto: true,
  allowSandboxNetwork: false,
  allowByok: true,
  allowPlatformKeys: true,
  updatedAt: new Date().toISOString(),
}

describe('INV-T1: Authoritative activeTurns & Quota Lease driven by session/event lifecycle', () => {
  it('keeps activeTurns & quota lease held after 5ms session.prompt RPC resolves, touches activity on stream events, and releases strictly on turn/end or session/disposed', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-inv-t1-'))
    try {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
      const effects: Array<() => void> = []
      let dispatchResult: unknown = { ok: true, value: { accepted: true } }
      let dispatchShouldThrow = false

      const fakeGateway = {
        dispatchRpc: async (_endpoint: string, _input: unknown) => {
          if (dispatchShouldThrow) throw new Error('rpc exploded')
          return dispatchResult
        },
        openWireStream: async () => ({ ok: true }),
      }

      const fakeCtx = {
        inject(deps: string[], cb: (c: unknown) => void) {
          if (deps.includes('typertGateway')) {
            cb({
              get: (name: string) => (name === 'typertGateway' ? fakeGateway : undefined),
              effect: (fn: () => () => void) => effects.push(fn()),
            })
          }
        },
        on(event: string, listener: (...args: unknown[]) => void) {
          const arr = listeners.get(event) ?? []
          arr.push(listener)
          listeners.set(event, arr)
          return () => {
            const next = (listeners.get(event) ?? []).filter((l) => l !== listener)
            listeners.set(event, next)
          }
        },
        effect(fn: () => () => void) {
          effects.push(fn())
          return () => {}
        },
        get: () => undefined,
      }

      const emit = (event: string, ...args: unknown[]) => {
        for (const fn of listeners.get(event) ?? []) fn(...args)
      }

      const fakeStore = {
        getDailyUsage: async () => ({ requestCount: 0, totalTokens: 0 }),
        recordUsage: async () => {},
        listEffectiveModelsForUser: async () => [],
      } as unknown as DshServerStore

      const quotaManager = new QuotaConcurrencyManager(fakeStore, {
        maxActiveAgents: 20,
        maxWsConnections: 50,
        maxWsPerUser: 10,
      })

      let turnStartCount = 0
      let turnEndCount = 0
      let activityTicks = 0
      const bridge = mountTenantBridge(fakeCtx as never, {
        store: fakeStore,
        quotaManager,
        user: TEST_USER,
        quota: TEST_QUOTA,
        usersRoot: tmpDir,
        workspaceRoot: path.join(tmpDir, 'u_inv_t1', 'workspace'),
        onTurnStart: () => {
          turnStartCount++
        },
        onTurnEnd: () => {
          turnEndCount++
        },
        onTurnActivity: () => {
          activityTicks++
        },
      })

      // 1. session.prompt returns ok in <5ms -> activeTurns MUST remain 1 (NOT dropped to 0!)
      const resA = await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-A', text: 'hi' })
      expect((resA as { ok: boolean }).ok).toBe(true)
      expect(bridge.getActiveTurnCount()).toBe(1)
      expect(turnStartCount).toBe(1)
      expect(turnEndCount).toBe(0)
      expect(quotaManager.getTotalActiveAgents()).toBe(1)

      // 2. turn/start confirms authoritative running state; streaming event refreshes activity
      emit('session/event', { id: 'sess-A' }, { type: 'turn/start' })
      expect(bridge.getActiveTurnCount()).toBe(1)
      emit('session/event', { id: 'sess-A' }, { type: 'assistant/delta', text: 'working...' })
      expect(activityTicks).toBeGreaterThanOrEqual(1)

      // 3. Second concurrent session B starts; third session C is rejected by quota (maxActiveSessions=2)!
      const resB = await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-B', text: 'hi B' })
      expect((resB as { ok: boolean }).ok).toBe(true)
      expect(bridge.getActiveTurnCount()).toBe(2)
      expect(quotaManager.getTotalActiveAgents()).toBe(2)

      const resC = await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-C', text: 'hi C' })
      expect((resC as { ok: boolean }).ok).toBe(false)
      expect(bridge.getActiveTurnCount()).toBe(2)

      // 4. Failed duplicate prompt on ALREADY-running sess-A must NOT prematurely clobber sess-A's active turn
      dispatchResult = { ok: false, error: { code: 'BUSY', message: 'already running' } }
      const dupRes = await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-A', text: 'dup' })
      expect((dupRes as { ok: boolean }).ok).toBe(false)
      expect(bridge.getActiveTurnCount()).toBe(2)

      // 5. turn/end on sess-A releases ONLY sess-A
      emit('session/event', { id: 'sess-A' }, { type: 'turn/end' })
      expect(bridge.getActiveTurnCount()).toBe(1)
      expect(turnEndCount).toBe(1)
      expect(quotaManager.getTotalActiveAgents()).toBe(1)

      // 6. Failed prompt on NEW sess-D before turn/start rolls back its pending lease immediately
      dispatchResult = { ok: false, error: { code: 'BAD_INPUT' } }
      await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-D', text: 'bad' })
      expect(bridge.getActiveTurnCount()).toBe(1)
      expect(quotaManager.getTotalActiveAgents()).toBe(1)

      dispatchShouldThrow = true
      await expect(fakeGateway.dispatchRpc('session/prompt', { sessionId: 'sess-E', text: 'throw' })).rejects.toThrow(
        'rpc exploded',
      )
      expect(bridge.getActiveTurnCount()).toBe(1)
      expect(quotaManager.getTotalActiveAgents()).toBe(1)

      // 7. session/disposed on sess-B cleanly releases remaining active turn
      emit('session/disposed', { id: 'sess-B' })
      expect(bridge.getActiveTurnCount()).toBe(0)
      expect(quotaManager.getTotalActiveAgents()).toBe(0)

      // 8. R2-P1-3: Subagent child session `turn/start` must NOT insert into userRootSessions and block a 2nd root session
      dispatchShouldThrow = false
      dispatchResult = { ok: true }
      await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'root-1', text: 'start root 1' })
      emit('session/event', { id: 'root-1' }, { type: 'turn/start' })
      emit('session/event', { id: 'sub-child-1' }, { type: 'turn/start' })
      // User maxActiveSessions=2 -> root-2 MUST still be admitted (root-1 + root-2 = 2, NOT blocked by sub-child-1!)
      const resRoot2 = await fakeGateway.dispatchRpc('session/prompt', { sessionId: 'root-2', text: 'start root 2' })
      expect((resRoot2 as { ok: boolean }).ok).toBe(true)
      emit('session/event', { id: 'sub-child-1' }, { type: 'turn/end' })

      // 9. releaseAllActiveTurns cleans up on UserHost dispose
      bridge.releaseAllActiveTurns()
      expect(bridge.getActiveTurnCount()).toBe(0)
      expect(quotaManager.getTotalActiveAgents()).toBe(0)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('INV-T2: Burst-Proof Balanced Sticky Worker Routing', () => {
  class FakeRedis {
    readonly kv = new Map<string, string>()
    readonly sets = new Map<string, Set<string>>()

    async get(key: string): Promise<string | null> {
      return this.kv.get(key) ?? null
    }
    async set(key: string, val: string): Promise<string> {
      this.kv.set(key, val)
      return 'OK'
    }
    async del(key: string): Promise<number> {
      return this.kv.delete(key) ? 1 : 0
    }
    async sadd(key: string, ...members: string[]): Promise<number> {
      const s = this.sets.get(key) ?? new Set<string>()
      let added = 0
      for (const m of members) {
        if (!s.has(m)) {
          s.add(m)
          added++
        }
      }
      this.sets.set(key, s)
      return added
    }
    async srem(key: string, ...members: string[]): Promise<number> {
      const s = this.sets.get(key)
      if (!s) return 0
      let removed = 0
      for (const m of members) {
        if (s.delete(m)) removed++
      }
      return removed
    }
    async smembers(key: string): Promise<string[]> {
      return [...(this.sets.get(key) ?? new Set<string>())]
    }
    async mget(...keys: string[]): Promise<Array<string | null>> {
      return keys.map((k) => this.kv.get(k) ?? null)
    }
    pipeline() {
      const ops: Array<() => Promise<unknown>> = []
      const p = {
        del: (k: string) => {
          ops.push(() => this.del(k))
          return p
        },
        srem: (k: string, m: string) => {
          ops.push(() => this.srem(k, m))
          return p
        },
        exec: async () => {
          const out: Array<[null, unknown]> = []
          for (const op of ops) out.push([null, await op()])
          return out
        },
      }
      return p
    }
    async eval(
      _script: string,
      _numKeys: number,
      routeKey: string,
      indexKey: string,
      userId: string,
      expectedOldNode: string,
      desiredJson: string,
    ): Promise<[number, string]> {
      const existing = this.kv.get(routeKey)
      if (!existing) {
        this.kv.set(routeKey, desiredJson)
        await this.sadd(indexKey, userId)
        return [1, desiredJson]
      }
      if (expectedOldNode) {
        try {
          const parsed = JSON.parse(existing) as { nodeId?: string }
          if (parsed.nodeId === expectedOldNode) {
            this.kv.set(routeKey, desiredJson)
            await this.sadd(indexKey, userId)
            return [1, desiredJson]
          }
        } catch {
          // fall through
        }
      }
      return [0, existing]
    }
  }

  function createBusWithMockRedis(workers: LiveNodeHeartbeat[]) {
    const fakeRedis = new FakeRedis()
    const bus = Object.create(RedisClusterBus.prototype) as RedisClusterBus
    Object.assign(bus as unknown as Record<string, unknown>, {
      redis: fakeRedis,
      nodeCacheTtlMs: 1_000,
      routeCacheTtlMs: 2_000,
      allNodesCache: { nodes: workers, fetchedAt: Date.now() },
      allNodesInflight: null,
      nodesCacheGen: 0,
      routeCacheGlobalGen: 0,
      routeCacheUserGen: new Map<string, number>(),
      stickyRouteCache: new Map(),
      suspectNodesUntil: new Map<string, number>(),
      recentAssignments: new Map(),
      boundCountsCache: null,
      boundCountsInflight: null,
      boundCountsTtlMs: 2_000,
      listLiveNodes: async () => workers,
    })
    return { bus, fakeRedis }
  }

  it('distributes a 50-user cold-burst evenly across 5 healthy workers even under minor elP99 jitter', async () => {
    const workers = [
      makeWorkerHb('worker-1', { eventLoopP99Ms: 32, cpuPct: 26 }),
      makeWorkerHb('worker-2', { eventLoopP99Ms: 6, cpuPct: 16 }),
      makeWorkerHb('worker-3', { eventLoopP99Ms: 14, cpuPct: 20 }),
      makeWorkerHb('worker-4', { eventLoopP99Ms: 9, cpuPct: 18 }),
      makeWorkerHb('worker-5', { eventLoopP99Ms: 22, cpuPct: 22 }),
    ]
    const { bus } = createBusWithMockRedis(workers)

    const counts = new Map<string, number>()
    for (let i = 0; i < 50; i++) {
      const assigned = await bus.resolveOrAssignWorker(`burst_u_${i}`)
      expect(assigned).not.toBeNull()
      counts.set(assigned!.route.nodeId, (counts.get(assigned!.route.nodeId) ?? 0) + 1)
    }

    const values = workers.map((w) => counts.get(w.nodeId) ?? 0)
    const min = Math.min(...values)
    const max = Math.max(...values)
    // Max skew <= 3 across 5 workers even with jitter (eliminates 2:1 herd skew!)
    expect(max - min).toBeLessThanOrEqual(3)
    expect(values.reduce((a, b) => a + b, 0)).toBe(50)
  })

  it('respects pre-existing Redis sticky routes before stale heartbeats catch up, and avoids degraded workers', async () => {
    const workers = [
      makeWorkerHb('worker-1', { activeUsers: 0, eventLoopP99Ms: 8 }),
      makeWorkerHb('worker-2', { activeUsers: 0, eventLoopP99Ms: 8 }),
      makeWorkerHb('worker-3', { activeUsers: 0, eventLoopP99Ms: 240, cpuPct: 96 }), // genuinely degraded
    ]
    const { bus, fakeRedis } = createBusWithMockRedis(workers)
    const now = new Date().toISOString()

    // Pre-seed 12 sticky routes on worker-1 while heartbeat still says activeUsers=0
    for (let i = 0; i < 12; i++) {
      const uid = `pre_${i}`
      await fakeRedis.set(
        `dsh:route:user:${uid}`,
        JSON.stringify({
          userId: uid,
          nodeId: 'worker-1',
          endpointUrl: 'http://worker-1:3081',
          tier: 'shared',
          boundAt: now,
          lastSeenAt: now,
        }),
      )
      await fakeRedis.sadd('dsh:routes:users', uid)
    }

    // Next 10 new users MUST go to worker-2 (avoiding pre-loaded worker-1 AND degraded worker-3)
    const assignedIds: string[] = []
    for (let i = 0; i < 10; i++) {
      const res = await bus.resolveOrAssignWorker(`new_u_${i}`)
      assignedIds.push(res!.route.nodeId)
    }
    expect(assignedIds.every((id) => id === 'worker-2')).toBe(true)
  })
})

describe('INV-T3 & INV-T4: Unified Sandbox /workspace + Isolated Persistent /opt/user-env', () => {
  const createdRoots: string[] = []

  afterAll(async () => {
    await Promise.all(createdRoots.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})))
  })

  it('provides /workspace continuity, per-user persistent Python venv & CLI tools, zero cross-user leakage, and blocks symlink escapes', async () => {
    const bwrapOk = await hasWorkingBwrap()
    if (!bwrapOk) {
      return
    }
    const baseRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-inv-t4-'))
    createdRoots.push(baseRoot)

    const usersRoot = path.join(baseRoot, 'users')
    const dshHome = baseRoot
    const aliceWs = path.join(usersRoot, 'alice', 'workspace')
    const bobWs = path.join(usersRoot, 'bob', 'workspace')
    await fs.mkdir(aliceWs, { recursive: true })
    await fs.mkdir(bobWs, { recursive: true })
    const bwrapEnv = { ...process.env, DSH_USERS_ROOT: usersRoot, DSH_HOME: dshHome }

    // 1. Alice writes inside /workspace, checks PEP 405 venv, installs custom Python pkg + CLI tool in /opt/user-env
    const aliceRun1 = await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--bind',
        aliceWs,
        aliceWs,
        '--',
        'bash',
        '-lc',
        [
          'set -e',
          'echo "from-alice-ws" > /workspace/proof.txt',
          'WHICH_PY="$(which python3)"',
          'SPFX="$(python3 -c "import sys; print(sys.prefix)")"',
          'SITEDIR="$(python3 -c "import site; print(site.getsitepackages()[0])")"',
          'mkdir -p "$SITEDIR"',
          'printf "VALUE = 42\\n" > "$SITEDIR/alice_custom_mod.py"',
          'printf "#!/bin/sh\\necho alice-cli-ok\\n" > /opt/user-env/bin/alice-cli',
          'chmod +x /opt/user-env/bin/alice-cli',
          'echo "PY=$WHICH_PY"',
          'echo "PREFIX=$SPFX"',
        ].join('\n'),
      ],
      { timeout: 15_000, env: bwrapEnv, cwd: aliceWs },
    )
    expect(aliceRun1.stdout).toContain('PY=/opt/user-env/venv/bin/python3')
    expect(aliceRun1.stdout).toContain('PREFIX=/opt/user-env/venv')
    expect(await fs.readFile(path.join(aliceWs, 'proof.txt'), 'utf8')).toContain('from-alice-ws')

    // 2. Alice's SECOND completely separate bwrap invocation STILL sees her package, CLI tool, and /workspace file
    const aliceRun2 = await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--bind',
        aliceWs,
        aliceWs,
        '--',
        'bash',
        '-lc',
        'python3 -c "import alice_custom_mod; print(alice_custom_mod.VALUE)" && alice-cli && cat /workspace/proof.txt',
      ],
      { timeout: 15_000, env: bwrapEnv, cwd: aliceWs },
    )
    expect(aliceRun2.stdout).toContain('42')
    expect(aliceRun2.stdout).toContain('alice-cli-ok')
    expect(aliceRun2.stdout).toContain('from-alice-ws')

    // 3. Bob on the SAME host has ZERO visibility into Alice's Python module, CLI tool, or /workspace
    const bobRun = await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--bind',
        bobWs,
        bobWs,
        '--',
        'bash',
        '-lc',
        [
          'python3 -c "import alice_custom_mod" 2>/dev/null && echo LEAK_PY || echo NO_PY',
          'command -v alice-cli >/dev/null 2>&1 && echo LEAK_CLI || echo NO_CLI',
          'test -f /workspace/proof.txt && echo LEAK_WS || echo NO_WS',
        ].join('\n'),
      ],
      { timeout: 15_000, env: bwrapEnv, cwd: bobWs },
    )
    expect(bobRun.stdout).toContain('NO_PY')
    expect(bobRun.stdout).toContain('NO_CLI')
    expect(bobRun.stdout).toContain('NO_WS')

    // 4. Symlink escape attempt: replacing $USER_ROOT/env with symlink to /etc MUST exit 126
    const evilRoot = path.join(usersRoot, 'evil')
    const evilWs = path.join(evilRoot, 'workspace')
    await fs.mkdir(evilWs, { recursive: true })
    await fs.symlink('/etc', path.join(evilRoot, 'env'))

    let exitCode = 0
    try {
      await execFileAsync('bash', [BWRAP_SCRIPT, '--bind', evilWs, evilWs, '--', 'echo', 'should-fail'], {
        timeout: 10_000,
        env: bwrapEnv,
        cwd: evilWs,
      })
    } catch (err) {
      exitCode = Number((err as { code?: number }).code ?? 1)
    }
    expect(exitCode).toBe(126)
  })

  it('persists per-user /tmp across sequential bwrap invocations with zero cross-user leakage, symlink rejection, and ephemeral read-only scratchpad', async () => {
    const bwrapOk = await hasWorkingBwrap()
    if (!bwrapOk) {
      return
    }
    const baseRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-user-tmp-'))
    createdRoots.push(baseRoot)

    const usersRoot = path.join(baseRoot, 'users')
    const aliceWs = path.join(usersRoot, 'alice', 'workspace')
    const bobWs = path.join(usersRoot, 'bob', 'workspace')
    await fs.mkdir(aliceWs, { recursive: true })
    await fs.mkdir(bobWs, { recursive: true })
    const bwrapEnv = { ...process.env, DSH_USERS_ROOT: usersRoot, DSH_HOME: baseRoot }

    // 1. Step 1: Alice writes a helper script to /tmp/helper.py in workspace-write mode
    await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--bind',
        aliceWs,
        aliceWs,
        '--',
        'bash',
        '-lc',
        'cat > /tmp/helper.py << "EOF"\nprint("ALICE_TMP_PERSISTED_OK")\nEOF',
      ],
      { timeout: 10_000, env: bwrapEnv, cwd: aliceWs },
    )

    // 2. Step 2: Separate bwrap invocation for Alice executes /tmp/helper.py seamlessly!
    const aliceRun2 = await execFileAsync(
      'bash',
      [BWRAP_SCRIPT, '--bind', aliceWs, aliceWs, '--', 'python3', '/tmp/helper.py'],
      { timeout: 10_000, env: bwrapEnv, cwd: aliceWs },
    )
    expect(aliceRun2.stdout.trim()).toBe('ALICE_TMP_PERSISTED_OK')

    // 3. Bob MUST NOT see Alice's /tmp/helper.py
    const bobRun = await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--bind',
        bobWs,
        bobWs,
        '--',
        'bash',
        '-lc',
        'test -f /tmp/helper.py && echo LEAK_TMP || echo ISOLATED_TMP',
      ],
      { timeout: 10_000, env: bwrapEnv, cwd: bobWs },
    )
    expect(bobRun.stdout.trim()).toBe('ISOLATED_TMP')

    // 4. Read-only mode MUST use an ephemeral writable /tmp scratchpad without mutating $USER_ROOT/tmp
    const roRun = await execFileAsync(
      'bash',
      [
        BWRAP_SCRIPT,
        '--',
        'bash',
        '-lc',
        'echo ro-scratch > /tmp/ro_only.txt && test ! -f /tmp/helper.py && echo RO_TMPFS_OK',
      ],
      { timeout: 10_000, env: bwrapEnv, cwd: aliceWs },
    )
    expect(roRun.stdout.trim()).toBe('RO_TMPFS_OK')
    await expect(fs.access(path.join(usersRoot, 'alice', 'tmp', 'ro_only.txt'))).rejects.toThrow()

    // 5. Symlink escape attempt on $USER_ROOT/tmp -> /etc MUST fail closed with exit 126
    const evilRoot = path.join(usersRoot, 'evil_tmp')
    const evilWs = path.join(evilRoot, 'workspace')
    await fs.mkdir(evilWs, { recursive: true })
    await fs.symlink('/etc', path.join(evilRoot, 'tmp'))
    let exitCode = 0
    try {
      await execFileAsync('bash', [BWRAP_SCRIPT, '--bind', evilWs, evilWs, '--', 'echo', 'nope'], {
        timeout: 10_000,
        env: bwrapEnv,
        cwd: evilWs,
      })
    } catch (err) {
      exitCode = Number((err as { code?: number }).code ?? 1)
    }
    expect(exitCode).toBe(126)
  })
})

describe('INV-T5: Sandbox Outcome Separation & Ops Control Plane v2 UI', () => {
  it('separates exit=0 (completed), user non-zero exit (exited_nonzero), and infra failure (failed/126) across sandbox-runner & summarizeSandboxPools', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-inv-t5-'))
    const usersRoot = path.join(tmpRoot, 'users')
    const userWs = path.join(usersRoot, 'u1', 'workspace')
    await fs.mkdir(userWs, { recursive: true })
    const port = await freePort()
    const prevSecret = process.env.DSH_INTERNAL_SECRET
    const prevUsersRoot = process.env.DSH_USERS_ROOT
    const prevHome = process.env.DSH_HOME
    process.env.DSH_INTERNAL_SECRET = prevSecret || 'test-secret-inv-t5-1234567890'
    process.env.DSH_USERS_ROOT = usersRoot
    process.env.DSH_HOME = tmpRoot

    const runner = await startSandboxRunnerServer({
      nodeId: 'sandbox-light-test',
      host: '127.0.0.1',
      port,
      advertiseUrl: `http://127.0.0.1:${port}`,
      dshHome: tmpRoot,
      usersRoot,
      bwrapScript: BWRAP_SCRIPT,
      sandboxProfile: 'light',
      maxConcurrentGlobal: 4,
      maxConcurrentPerUser: 4,
    })

    try {
      const baseUrl = `http://127.0.0.1:${port}`
      const runCmd = (argv: string[]) =>
        runSandboxProxy([
          '--user',
          'u1',
          '--workspace',
          userWs,
          '--mode',
          'workspace-write',
          '--profile',
          'light',
          '--sandbox-urls',
          `127.0.0.1:${port}`,
          '--',
          ...argv,
        ])

      // 1. exit 0 -> completed
      const rOk = await runCmd(['/bin/sh', '-c', 'echo ok && exit 0'])
      expect(rOk).toBe(0)

      // 2. exit 1 -> exited_nonzero (NOT infra failure!)
      const rNz = await runCmd(['/bin/sh', '-c', 'exit 1'])
      expect(rNz).toBe(1)

      // 3. exit 127 (command not found) -> exited_nonzero (NOT infra failure!)
      const r127 = await runCmd(['/bin/sh', '-c', 'exit 127'])
      expect(r127).toBe(127)

      // 4. exit 126 (sandbox wrapper / permission error) -> infra failed
      const r126 = await runCmd(['/bin/sh', '-c', 'exit 126'])
      expect(r126).toBe(126)

      const healthRes = await fetch(`${baseUrl}/health`)
      const health = (await healthRes.json()) as {
        totalCompleted: number
        totalExitedNonZero: number
        totalInfraFailed: number
      }
      expect(health.totalCompleted).toBe(1)
      expect(health.totalExitedNonZero).toBe(2)
      expect(health.totalInfraFailed).toBe(1)

      const listRes = await fetch(`${baseUrl}/internal/sandboxes`, {
        headers: buildServiceAuthHeaders(),
      })
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as {
        recent: Array<{ status: string; exitCode: number | null }>
      }
      expect(listJson.recent.some((r) => r.status === 'completed' && r.exitCode === 0)).toBe(true)
      expect(listJson.recent.some((r) => r.status === 'exited_nonzero' && r.exitCode === 1)).toBe(true)
      expect(listJson.recent.some((r) => r.status === 'exited_nonzero' && r.exitCode === 127)).toBe(true)
      expect(listJson.recent.some((r) => r.status === 'failed' && r.exitCode === 126)).toBe(true)

      // Verify summarizeSandboxPools aggregates new outcome totals accurately
      const summary = summarizeSandboxPools([
        makeWorkerHb('sandbox-light-1', {
          nodeRole: 'sandbox',
          metadata: {
            sandboxProfile: 'light',
            maxConcurrent: 24,
            totalAdmitted: 100,
            totalCompleted: 70,
            totalExitedNonZero: 29,
            totalInfraFailed: 1,
          },
        }),
        makeWorkerHb('sandbox-heavy-1', {
          nodeRole: 'sandbox',
          metadata: {
            sandboxProfile: 'heavy',
            maxConcurrent: 10,
            totalAdmitted: 50,
            totalCompleted: 45,
            totalExitedNonZero: 5,
            totalInfraFailed: 0,
          },
        }),
      ])
      expect(summary.light.totalCompleted).toBe(70)
      expect(summary.light.totalExitedNonZero).toBe(29)
      expect(summary.light.totalInfraFailed).toBe(1)
      expect(summary.heavy.totalCompleted).toBe(45)
      expect(summary.heavy.totalExitedNonZero).toBe(5)
      expect(summary.heavy.totalInfraFailed).toBe(0)
      expect(summary.totalCompleted).toBe(115)
      expect(summary.totalExitedNonZero).toBe(34)
      expect(summary.totalInfraFailed).toBe(1)
    } finally {
      await runner.close()
      if (prevSecret === undefined) delete process.env.DSH_INTERNAL_SECRET
      else process.env.DSH_INTERNAL_SECRET = prevSecret
      if (prevUsersRoot === undefined) delete process.env.DSH_USERS_ROOT
      else process.env.DSH_USERS_ROOT = prevUsersRoot
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  it('renders Ops v2 UI with dual-host charts, 4-tier sandbox badges, delegated handlers, T/O+Full chips, and 500-user search/filter panel', () => {
    const html = renderControlPlaneHtml({
      ...TEST_USER,
      role: 'admin',
      username: 'admin',
    })
    expect(html).toContain('AppVM')
    expect(html).toContain('SandboxVM')
    expect(html).toContain('INFRA ERR')
    expect(html).toContain('EXIT ')
    expect(html).toContain('userSearchInput')
    expect(html).toContain('userWorkerSelect')
    expect(html).toContain('沙盒健康')
    expect(html).toContain('data-route-act=')
    expect(html).toContain('data-sbx-kill=')
    expect(html).toContain('data-node-act=')
    expect(html).toContain('Full ')
  })

  it('Round-1 Regressions: P0-1/P1-1/P2-2 concurrent fresh-user bwrap init & read-only env hygiene, P1-4 scale-out no double-count, and P1-5 SIGKILL/137 infra failure', async () => {
    // 1. P1-4: Scale-out worker receives traffic until balanced even immediately after 5s heartbeat updates activeUsers
    const workers = [
      makeWorkerHb('worker-1', { activeUsers: 50, eventLoopP99Ms: 10 }),
      makeWorkerHb('worker-2', { activeUsers: 0, eventLoopP99Ms: 10 }),
    ]
    const bus = Object.create(RedisClusterBus.prototype) as RedisClusterBus
    const bound = new Map<string, number>([
      ['worker-1', 50],
      ['worker-2', 20],
    ])
    // Even if recentAssignments recorded 20 assignments 3s ago AND heartbeat already updated worker-2.activeUsers=20,
    // pickLeastLoadedNode MUST score worker-2 at 20 users (NOT 20+20=40!) and still pick worker-2 over worker-1 (50).
    Object.assign(bus as unknown as Record<string, unknown>, {
      recentAssignments: new Map([['worker-2', Array.from({ length: 20 }, () => Date.now())]]),
      suspectNodesUntil: new Map<string, number>(),
    })
    workers[1]!.activeUsers = 20
    const picked = bus.pickLeastLoadedNode(workers, undefined, 'scaleout_u', bound)
    expect(picked?.nodeId).toBe('worker-2')

    // 2. P0-1 / P1-1 / P2-2: Concurrent 6-way fresh-user workspace-write bwrap init + read-only env hygiene
    const bwrapOk = await hasWorkingBwrap()
    if (bwrapOk) {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-r1-reg-'))
      try {
        const usersRoot = path.join(tmpRoot, 'users')
        const freshWs = path.join(usersRoot, 'fresh_concurrent', 'workspace')
        const roWs = path.join(usersRoot, 'ro_user', 'workspace')
        await fs.mkdir(freshWs, { recursive: true })
        await fs.mkdir(roWs, { recursive: true })
        const bwrapEnv = { ...process.env, DSH_USERS_ROOT: usersRoot, DSH_HOME: tmpRoot }

        // 6 concurrent first-ever commands for a brand-new user MUST all exit 0 with valid venv (P1-1)
        const parallelRuns = await Promise.all(
          Array.from({ length: 6 }, (_, idx) =>
            execFileAsync(
              'bash',
              [
                BWRAP_SCRIPT,
                '--bind',
                freshWs,
                freshWs,
                '--',
                'bash',
                '-lc',
                `python3 -c "import sys; assert sys.prefix == '/opt/user-env/venv'; print('ok-${idx}')"`,
              ],
              { timeout: 15_000, env: bwrapEnv, cwd: freshWs },
            ),
          ),
        )
        for (let i = 0; i < 6; i++) {
          expect(parallelRuns[i]!.stdout).toContain(`ok-${i}`)
        }

        // P2-2: Fresh user in read-only mode (no env dir yet) must NOT have VIRTUAL_ENV or PIP_PREFIX exported
        const roRun = await execFileAsync(
          'bash',
          [
            BWRAP_SCRIPT,
            '--',
            'bash',
            '-lc',
            'echo "VENV=${VIRTUAL_ENV:-UNSET} PIPPFX=${PIP_PREFIX:-UNSET}"',
          ],
          { timeout: 10_000, env: bwrapEnv, cwd: roWs },
        )
        expect(roRun.stdout).toContain('VENV=UNSET PIPPFX=UNSET')

        // P0-1: Planting a symlink inside $USER_ENV/venv/pyvenv.cfg pointing to a sentinel host file must NEVER clobber host file!
        const sentinelPath = path.join(tmpRoot, 'host_sentinel.txt')
        await fs.writeFile(sentinelPath, 'DO_NOT_OVERWRITE', 'utf8')
        const envVenvDir = path.join(usersRoot, 'fresh_concurrent', 'env', 'venv')
        await fs.rm(path.join(envVenvDir, 'pyvenv.cfg'), { force: true })
        await fs.symlink(sentinelPath, path.join(envVenvDir, 'pyvenv.cfg'))
        await execFileAsync(
          'bash',
          [BWRAP_SCRIPT, '--bind', freshWs, freshWs, '--', 'echo', 'safe-run'],
          { timeout: 10_000, env: bwrapEnv, cwd: freshWs },
        )
        expect(await fs.readFile(sentinelPath, 'utf8')).toBe('DO_NOT_OVERWRITE')

        // P1-5: SIGKILL / exit 137 inside sandbox-runner is classified as infra failure (`failed`), not `exited_nonzero`
        const port = await freePort()
        const prevSecret = process.env.DSH_INTERNAL_SECRET
        const prevUsers = process.env.DSH_USERS_ROOT
        const prevHome = process.env.DSH_HOME
        process.env.DSH_INTERNAL_SECRET = prevSecret || 'test-secret-r1-1234567890'
        process.env.DSH_USERS_ROOT = usersRoot
        process.env.DSH_HOME = tmpRoot
        const runner = await startSandboxRunnerServer({
          nodeId: 'sandbox-r1-test',
          host: '127.0.0.1',
          port,
          advertiseUrl: `http://127.0.0.1:${port}`,
          dshHome: tmpRoot,
          usersRoot,
          bwrapScript: BWRAP_SCRIPT,
          sandboxProfile: 'light',
          maxConcurrentGlobal: 4,
          maxConcurrentPerUser: 4,
        })
        try {
          const code137 = await runSandboxProxy([
            '--user',
            'fresh_concurrent',
            '--workspace',
            freshWs,
            '--mode',
            'workspace-write',
            '--profile',
            'light',
            '--sandbox-urls',
            `127.0.0.1:${port}`,
            '--',
            '/bin/sh',
            '-c',
            'exit 137',
          ])
          expect(code137).toBe(137)
          const h = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
            totalInfraFailed: number
            totalExitedNonZero: number
          }
          expect(h.totalInfraFailed).toBe(1)
          expect(h.totalExitedNonZero).toBe(0)
        } finally {
          await runner.close()
          if (prevSecret === undefined) delete process.env.DSH_INTERNAL_SECRET
          else process.env.DSH_INTERNAL_SECRET = prevSecret
          if (prevUsers === undefined) delete process.env.DSH_USERS_ROOT
          else process.env.DSH_USERS_ROOT = prevUsers
          if (prevHome === undefined) delete process.env.DSH_HOME
          else process.env.DSH_HOME = prevHome
        }
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    }
  })

  it('computes cgroup v2 working-set memory by subtracting reclaimable inactive_file page cache', async () => {
    const { parseCgroupV2WorkingSetBytes } = await import('../packages/cluster-core/src/telemetry.js')
    const stat = [
      'anon 41525248',
      'file 2020155392',
      'inactive_file 2019880960',
      'active_file 274432',
      'slab 75449536',
    ].join('\n')
    // Real live sample from sandbox-light-1: 2140672000 - 2019880960 = 120791040 (~115 MiB, not 2041 MiB)
    expect(parseCgroupV2WorkingSetBytes('2140672000\n', stat)).toBe(120_791_040)
    // Graceful fallback when memory.stat is unavailable
    expect(parseCgroupV2WorkingSetBytes('536870912', null)).toBe(536_870_912)
    // Never negative even if counter races slightly
    expect(parseCgroupV2WorkingSetBytes('1000', 'inactive_file 5000')).toBe(0)
  })
})
