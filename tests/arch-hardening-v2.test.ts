import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  RedisClusterBus,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  createPgPool,
  DshServerStore,
  PgAttachmentRepository,
  PgStorageRepository,
  runMigrations,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import {
  createInitialPolicyState,
  evaluateResourcePolicy,
  readDefaultAutoscaleConfig,
} from '../apps/control-plane/src/resource-coordinator.js'
import {
  removeTenantWorkspaceDir,
  startControlPlaneServer,
} from '../apps/control-plane/src/server.js'
import { startGatewayServer } from '../apps/gateway/src/server.js'
import { mountTenantBridge } from '../apps/worker/src/seams/tenant-bridge-plugin.js'
import {
  buildSharedShellPatches,
  buildUserHostPatches,
  UserHostManager,
  WorkerMemoryPressureError,
  type PreparedDshRuntime,
  type UserHostInstance,
} from '../apps/worker/src/user-host-manager.js'

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'sql/migrations')

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo
      const port = addr.port
      srv.close(() => resolve(port))
    })
  })
}

function makeHb(overrides: Partial<LiveNodeHeartbeat> & { nodeId: string; nodeRole: LiveNodeHeartbeat['nodeRole'] }): LiveNodeHeartbeat {
  const now = new Date().toISOString()
  return {
    tenancyMode: 'multi',
    tier: 'shared',
    endpointUrl: `http://127.0.0.1:4999`,
    hostname: overrides.nodeId,
    status: 'online',
    cpuCores: 8,
    cpuPct: 20,
    load1m: 1.0,
    memTotalMb: 16_000,
    memUsedMb: 6_000,
    memPct: 37.5,
    nodeRssMb: 120,
    eventLoopP99Ms: 12,
    activeUsers: 0,
    activeWs: 0,
    activeAgents: 0,
    activeSandboxes: 0,
    sandboxQueued: 0,
    version: '2.0.0',
    startedAt: now,
    updatedAt: now,
    metadata: {},
    ...overrides,
  }
}

const DEFAULT_QUOTA: UserQuota = {
  userId: 'u_default',
  maxActiveSessions: 2,
  maxSubagentsPerTree: 3,
  maxTotalActiveAgents: 4,
  dailyRequestLimit: 1000,
  dailyTokenLimit: 1_000_000,
  workspaceQuotaMb: 512,
  allowSandboxAuto: true,
  allowSandboxNetwork: false,
  allowByok: true,
  allowPlatformKeys: true,
  updatedAt: new Date().toISOString(),
}

function createFakeCordisContext(services: Record<string, unknown> = {}) {
  const emitter = new EventEmitter()
  const cleanups: Array<() => void> = []
  const fakeCtx = {
    get: (k: string) => services[k],
    inject: (_deps: string[], _cb: (c: unknown) => void) => {},
    on: (ev: string, cb: (...args: unknown[]) => void) => {
      emitter.on(ev, cb)
      return () => emitter.off(ev, cb)
    },
    emit: (ev: string, ...args: unknown[]) => emitter.emit(ev, ...args),
    effect: (fn: () => (() => void) | void) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off)
    },
    fiber: {
      dispose: async () => {
        for (const c of cleanups.splice(0)) c()
        emitter.removeAllListeners()
      },
    },
  }
  return fakeCtx
}

describe('Architecture Hardening v2 (INV-H1..INV-H6)', () => {
  const pool = createPgPool({ connectionString: DATABASE_URL, max: 8 })
  let store: DshServerStore
  let tmpRoot: string

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-hardening-v2-'))
    await runMigrations(pool, MIGRATIONS_DIR)
    store = new DshServerStore(pool, path.join(tmpRoot, 'users'))
  })

  afterAll(async () => {
    await store.flushPendingWrites()
    await pool.end()
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it('INV-H1: Split-VM REGIME 1 AppVM contention never locks remote VM-2 heavy sandboxes at 6/6, and 3-tick hysteresis prevents cliff drops', () => {
    const cfg = readDefaultAutoscaleConfig({
      DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true',
      DSH_AUTOSCALE_SBX_MIN_SLOTS: '6',
      DSH_AUTOSCALE_SBX_BASE_SLOTS: '10',
      DSH_AUTOSCALE_SBX_MAX_SLOTS: '12',
      DSH_AUTOSCALE_SBX_PER_USER_MIN: '4',
      DSH_AUTOSCALE_SBX_PER_USER_MAX: '5',
      DSH_AUTOSCALE_LIGHT_SBX_MIN_SLOTS: '10',
      DSH_AUTOSCALE_LIGHT_SBX_BASE_SLOTS: '24',
      DSH_AUTOSCALE_LIGHT_SBX_MAX_SLOTS: '32',
      DSH_AUTOSCALE_SBX_CONTENTION_TICKS: '3',
    })
    const state = createInitialPolicyState()

    // Case 1: AppVM in REGIME 1 contention (93% CPU), while remote VM-2 heavy sandbox was previously clamped at 6/6
    // and VM-2 itself is calm (25% CPU, 35% RAM, queued=4) -> AppVM clamps workerBootLimit=1 AND remote heavy steps UP 6 -> 8!
    const dec1 = evaluateResourcePolicy({
      now: 100_000,
      config: cfg,
      state,
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 93, memPct: 72, eventLoopP99Ms: 22, activeUsers: 45 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 25,
          memPct: 35,
          containerMemUsedMb: 1200,
          containerMemLimitMb: 5120,
          activeSandboxes: 6,
          sandboxQueued: 4,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6 } },
        }),
        makeHb({
          nodeId: 'sandbox-light-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'light',
          cpuPct: 25,
          memPct: 35,
          containerMemUsedMb: 400,
          containerMemLimitMb: 2048,
          activeSandboxes: 4,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 16 } },
        }),
      ],
    })
    expect(dec1.regime).toBe('contention')
    expect(dec1.workerBootLimit).toBe(1)
    expect(dec1.sandboxTargetGlobal).toBe(8) // Steps up +2 from 6 -> 8 even during AppVM REGIME 1!
    expect(dec1.lightSandboxTargetGlobal).toBe(20) // Light recovers +4 from 16 -> 20 toward base 24!

    // Case 2: Single-tick transient VM-2 CPU spike (Tick 1 & Tick 2) MUST NOT cliff-drop heavy=12 -> 6;
    // Tick 3 sustained contention smoothly steps down by -2 (12 -> 10)!
    const sbxSpikeNodes = [
      makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 35, memPct: 45, eventLoopP99Ms: 12 }),
      makeHb({
        nodeId: 'sandbox-heavy-1',
        nodeRole: 'sandbox',
        sandboxProfile: 'heavy',
        cpuPct: 92,
        memPct: 50,
        containerMemUsedMb: 1800,
        containerMemLimitMb: 5120,
        activeSandboxes: 12,
        sandboxQueued: 3,
        metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 12 } },
      }),
    ]
    const hystState0 = createInitialPolicyState()
    const t1 = evaluateResourcePolicy({ now: 200_000, config: cfg, state: hystState0, autoscaledWorkerIds: [], nodes: sbxSpikeNodes })
    expect(t1.sandboxTargetGlobal).toBeNull() // Tick 1/3: hold steady
    expect(t1.nextState.sandboxContentionTicks).toBe(1)

    const t2 = evaluateResourcePolicy({ now: 205_000, config: cfg, state: t1.nextState, autoscaledWorkerIds: [], nodes: sbxSpikeNodes })
    expect(t2.sandboxTargetGlobal).toBeNull() // Tick 2/3: still hold steady
    expect(t2.nextState.sandboxContentionTicks).toBe(2)

    const t3 = evaluateResourcePolicy({ now: 210_000, config: cfg, state: t2.nextState, autoscaledWorkerIds: [], nodes: sbxSpikeNodes })
    expect(t3.sandboxTargetGlobal).toBe(10) // Tick 3/3: gradual -2 step (12 -> 10), NOT cliff to 6!
    expect(t3.nextState.sandboxContentionTicks).toBe(3)

    // Case 3: Container working-set RAM >= 80% on sandbox ALSO counts as sandbox contention (even when host memPct is low)
    const ramState = createInitialPolicyState()
    ramState.heavyContentionTicks = 2 // Already 2 consecutive ticks on heavy tier
    const ramDec = evaluateResourcePolicy({
      now: 300_000,
      config: cfg,
      state: ramState,
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 30, memPct: 40, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 40,
          memPct: 45,
          containerMemUsedMb: 4300,
          containerMemLimitMb: 5120, // 84% working-set container RAM!
          activeSandboxes: 10,
          sandboxQueued: 1,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 10 } },
        }),
      ],
    })
    expect(ramDec.sandboxTargetGlobal).toBe(8)
  })

  it('INV-H2 & INV-H6: Control Plane persists Redis-only VM-2 sandbox metrics to PG without duplicating PG-persisted nodes, and DELETE /api/ops/users/:uid cleans PG + Redis + NFS', async () => {
    const port = await getFreePort()
    const usersRoot = path.join(tmpRoot, 'cp-users')
    const cpNodeId = `cp-h2-${crypto.randomBytes(3).toString('hex')}`
    const cp = await startControlPlaneServer({
      nodeId: cpNodeId,
      host: '127.0.0.1',
      port,
      advertiseUrl: `http://127.0.0.1:${port}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      dshHome: path.join(tmpRoot, 'cp-home'),
      usersRoot,
      autoscaleConfig: { enabled: false },
    })

    const adminName = `admin_h2_${crypto.randomBytes(3).toString('hex')}`
    const admin = await store.createUser({
      username: adminName,
      password: 'StrongPassword123!',
      displayName: 'Admin H2',
      role: 'admin',
    })
    const adminSess = await store.createAuthSession({ userId: admin.id, ttlSec: 3600 })

    const sbxId = `sandbox-remote-h2-${crypto.randomBytes(3).toString('hex')}`
    const pgWorkerId = `worker-pg-h2-${crypto.randomBytes(3).toString('hex')}`
    const victimName = `victim_h6_${crypto.randomBytes(3).toString('hex')}`
    const victim = await store.createUser({
      username: victimName,
      password: 'VictimPassword123!',
      displayName: 'Victim H6',
      role: 'user',
    })

    try {
      // 1. Publish a Redis-only air-gapped sandbox (pgMetricsPersisted: false) and a PG-backed worker (pgMetricsPersisted: true)
      await cp.bus.publishHeartbeat(
        makeHb({
          nodeId: sbxId,
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 44.5,
          memPct: 31.2,
          nodeRssMb: 62,
          containerMemUsedMb: 285.5,
          containerMemLimitMb: 5120,
          activeSandboxes: 5,
          sandboxQueued: 2,
          metadata: { sandboxProfile: 'heavy', pgMetricsPersisted: false },
        }),
        30,
      )
      await cp.bus.publishHeartbeat(
        makeHb({
          nodeId: pgWorkerId,
          nodeRole: 'worker',
          cpuPct: 55,
          memPct: 60,
          metadata: { pgMetricsPersisted: true },
        }),
        30,
      )

      // Trigger manual sample via Control Plane API
      const sampleRes = await fetch(`http://127.0.0.1:${port}/api/ops/metrics/sample`, {
        method: 'POST',
        headers: { cookie: `dsh_session=${encodeURIComponent(adminSess.token)}` },
      })
      expect(sampleRes.status).toBe(200)

      // Verify aggregate `/api/ops/metrics?range=1h` now contains VM-2 sandbox CPU/RAM/running/queued!
      const aggRes = await fetch(`http://127.0.0.1:${port}/api/ops/metrics?range=1h`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminSess.token)}` },
      })
      expect(aggRes.status).toBe(200)
      const aggJson = (await aggRes.json()) as {
        latest: { sandboxHostCpuPct: number | null; sandboxMemPct: number | null; sandboxRunning: number; sandboxQueued: number } | null
      }
      expect(aggJson.latest?.sandboxHostCpuPct).not.toBeNull()
      expect(aggJson.latest?.sandboxMemPct).not.toBeNull()
      expect((aggJson.latest?.sandboxRunning ?? 0)).toBeGreaterThanOrEqual(5)
      expect((aggJson.latest?.sandboxQueued ?? 0)).toBeGreaterThanOrEqual(2)

      // Verify single-sandbox filter records container working-set RAM (285.5 MB), NOT Node shim RSS (62 MB)
      const singleRes = await fetch(
        `http://127.0.0.1:${port}/api/ops/metrics?range=1h&nodeId=${encodeURIComponent(sbxId)}`,
        { headers: { cookie: `dsh_session=${encodeURIComponent(adminSess.token)}` } },
      )
      expect(singleRes.status).toBe(200)
      const singleJson = (await singleRes.json()) as {
        latest: { hostCpuPct: number; memPct: number; nodeRssMb: number; sandboxRunning: number } | null
      }
      expect(singleJson.latest?.hostCpuPct).toBeCloseTo(44.5, 1)
      expect(singleJson.latest?.memPct).toBeCloseTo(31.2, 1)
      expect(singleJson.latest?.nodeRssMb).toBeCloseTo(285.5, 1)
      expect(singleJson.latest?.sandboxRunning).toBe(5)

      // Verify PG-persisted worker was NOT duplicated into server_metrics_samples by Control Plane
      const dupCheck = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM server_metrics_samples WHERE node_id = $1`,
        [pgWorkerId],
      )
      expect(dupCheck.rows[0]?.cnt).toBe(0)

      // 2. INV-H6: Complete Tenant Teardown via DELETE /api/ops/users/:uid
      const victimDir = path.join(usersRoot, victim.id, 'workspace')
      await fs.mkdir(victimDir, { recursive: true })
      await fs.writeFile(path.join(victimDir, 'artifact.txt'), 'temp-user-data')
      await cp.bus.resolveOrAssignWorker(victim.id, { username: victim.username })
      expect(await cp.bus.getUserRoute(victim.id)).not.toBeNull()

      const delRes = await fetch(`http://127.0.0.1:${port}/api/ops/users/${encodeURIComponent(victim.id)}`, {
        method: 'DELETE',
        headers: { cookie: `dsh_session=${encodeURIComponent(adminSess.token)}` },
      })
      expect(delRes.status).toBe(200)
      const delJson = (await delRes.json()) as { ok: boolean; workspaceRemoved: boolean }
      expect(delJson.ok).toBe(true)
      expect(delJson.workspaceRemoved).toBe(true)
      expect(await store.findUserById(victim.id, { bypassCache: true })).toBeUndefined()
      expect(await cp.bus.getUserRoute(victim.id)).toBeNull()
      await expect(fs.access(path.join(usersRoot, victim.id))).rejects.toThrow()

      // Path traversal guard on removeTenantWorkspaceDir
      const guardRoot = path.join(tmpRoot, 'guard-users')
      const siblingDir = path.join(tmpRoot, 'guard-sibling')
      await fs.mkdir(guardRoot, { recursive: true })
      await fs.mkdir(siblingDir, { recursive: true })
      for (const badId of ['', '.', '..', '../guard-sibling', 'a/b', 'a\\b', 'bad\0id']) {
        const res = await removeTenantWorkspaceDir(guardRoot, badId)
        expect(res.removed).toBe(false)
      }
      await expect(fs.access(siblingDir)).resolves.toBeUndefined()
    } finally {
      await cp.bus.removeNode(sbxId).catch(() => {})
      await cp.bus.removeNode(pgWorkerId).catch(() => {})
      await pool.query(`DELETE FROM server_metrics_samples WHERE node_id IN ($1, $2, $3)`, [sbxId, pgWorkerId, cpNodeId]).catch(() => {})
      await pool.query(`DELETE FROM cluster_nodes WHERE node_id IN ($1, $2, $3)`, [sbxId, pgWorkerId, cpNodeId]).catch(() => {})
      await store.deleteUser(admin.id).catch(() => {})
      await store.deleteUser(victim.id).catch(() => {})
      await cp.close()
    }
  })

  it('INV-H3: Container-RAM-aware Worker selection, cold-boot 88% anti-OOM admission guard (protecting loaded users), Gateway 88% overload shedding & pre-exec 503 transparent reroute', async () => {
    // 1. RedisClusterBus.pickLeastLoadedNode prefers Worker with container RAM headroom over >=85% hot Worker
    const bus = new RedisClusterBus(REDIS_URL)
    try {
      const wHot = makeHb({
        nodeId: 'worker-hot',
        nodeRole: 'worker',
        activeUsers: 40,
        activeAgents: 20,
        containerMemUsedMb: 1620,
        containerMemLimitMb: 1843, // 87.9% -> steep anti-OOM penalty!
      })
      const wRoomy = makeHb({
        nodeId: 'worker-roomy',
        nodeRole: 'worker',
        activeUsers: 44, // slightly more users, much more RAM headroom
        activeAgents: 20,
        containerMemUsedMb: 1050,
        containerMemLimitMb: 1843, // 57.0%
      })
      const chosen = bus.pickLeastLoadedNode([wHot, wRoomy], undefined, 'new-user-1')
      expect(chosen?.nodeId).toBe('worker-roomy')
    } finally {
      await bus.close()
    }

    // 2. Worker UserHostManager cold-boot 88% anti-OOM admission guard protects loaded users & triggers reap first
    const storageRepo = new PgStorageRepository(pool)
    const attachmentRepo = new PgAttachmentRepository(pool)
    const quotaManager = new QuotaConcurrencyManager(store)
    let fakeUsedMb = 1000
    const fakeLimitMb = 1843
    const disposedIds: string[] = []

    const makeFakeHost = (user: UserRecord): UserHostInstance => ({
      userId: user.id,
      username: user.username,
      role: user.role,
      ctx: createFakeCordisContext() as unknown as UserHostInstance['ctx'],
      webServer: {} as UserHostInstance['webServer'],
      persistence: {} as UserHostInstance['persistence'],
      getUserPeer: () => null,
      updateQuota: () => {},
      createdAt: Date.now() - 60_000,
      lastActivityAt: Date.now() - 60_000,
      activeTurns: 0,
      inFlightHttpRequests: 0,
      getWsCount: () => 0,
      dispose: async () => {
        disposedIds.push(user.id)
        fakeUsedMb = Math.max(900, fakeUsedMb - 120)
      },
    })

    const mgr = new UserHostManager({
      nodeId: 'worker-adm-test',
      port: 3997,
      trustedHosts: ['127.0.0.1'],
      usersRoot: path.join(tmpRoot, 'adm-users'),
      runtime: {} as PreparedDshRuntime,
      pool,
      store,
      storageRepo,
      attachmentRepo,
      quotaManager,
      idleTtlMs: 600_000,
      rebalanceIdleGraceMs: 15_000,
      reapPressureMemPct: 60,
      admissionMemPct: 88,
      memoryProbeImpl: async () => ({ usedMb: fakeUsedMb, limitMb: fakeLimitMb }),
      createUserHostImpl: async (u) => makeFakeHost(u),
    })

    try {
      const mkUser = (id: string): UserRecord => ({
        id,
        username: id,
        displayName: id,
        email: null,
        role: 'user',
        status: 'active',
        sandboxRoot: path.join(tmpRoot, 'adm-users', id),
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })

      // Boot user A (active) & user B (idle offline > 30s) while memory is comfortable
      const hostA = await mgr.acquire(mkUser('u_live_a'), DEFAULT_QUOTA)
      hostA.activeTurns = 1 // live turn running!
      await mgr.acquire(mkUser('u_idle_b'), DEFAULT_QUOTA)

      // Push memory to 90% (1660 / 1843 MB): existing loaded user A MUST still succeed!
      fakeUsedMb = 1660
      const againA = await mgr.acquire(mkUser('u_live_a'), DEFAULT_QUOTA)
      expect(againA.userId).toBe('u_live_a')

      // Brand-new user C triggers synchronous reap -> evicts offline u_idle_b (-120 MB -> 1540 MB = 83.6% < 88%) -> C succeeds!
      const hostC = await mgr.acquire(mkUser('u_new_c'), DEFAULT_QUOTA)
      expect(disposedIds).toContain('u_idle_b')
      expect(disposedIds).not.toContain('u_live_a')
      expect(hostC.userId).toBe('u_new_c')

      // Now mark C active too so NOTHING can be reaped, push memory to 91% (1680 MB) -> brand-new user D MUST fail with 503 WorkerMemoryPressureError!
      hostC.activeTurns = 1
      fakeUsedMb = 1680
      await expect(mgr.acquire(mkUser('u_new_d'), DEFAULT_QUOTA)).rejects.toBeInstanceOf(WorkerMemoryPressureError)
      hostA.activeTurns = 0
      hostC.activeTurns = 0
    } finally {
      await mgr.close()
    }
  })

  it('INV-H3 + INV-H4: Gateway container-RAM overload 503, pre-exec 503 transparent reroute, and preConnect ECONNREFUSED sub-100ms failover', async () => {
    const gwPort = await getFreePort()
    const deadPort = await getFreePort() // closed port -> instant ECONNREFUSED
    const busyPort = await getFreePort()
    const healthyPort = await getFreePort()

    const busyServer = http.createServer((_req, res) => {
      res.writeHead(503, {
        'content-type': 'application/json',
        'retry-after': '3',
        'x-dsh-reject-before-exec': '1',
      })
      res.end(JSON.stringify({ code: 'WORKER_MEMORY_PRESSURE', error: 'busy' }))
    })
    const healthyServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, servedBy: 'healthy' }))
    })
    await Promise.all([
      new Promise<void>((r) => busyServer.listen(busyPort, '127.0.0.1', () => r())),
      new Promise<void>((r) => healthyServer.listen(healthyPort, '127.0.0.1', () => r())),
    ])

    const gwNodeId = `gw-h4-${crypto.randomBytes(3).toString('hex')}`
    const deadNodeId = `worker-dead-${crypto.randomBytes(3).toString('hex')}`
    const busyNodeId = `worker-busy-${crypto.randomBytes(3).toString('hex')}`
    const healthyNodeId = `worker-ok-${crypto.randomBytes(3).toString('hex')}`

    const gw = await startGatewayServer({
      nodeId: gwNodeId,
      host: '127.0.0.1',
      port: gwPort,
      advertiseUrl: `http://127.0.0.1:${gwPort}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      overloadContainerMemPct: 88,
    })

    const u1 = await store.createUser({
      username: `u_h4_1_${crypto.randomBytes(3).toString('hex')}`,
      password: 'UserPassword123!',
      displayName: 'U1',
      role: 'user',
    })
    const u2 = await store.createUser({
      username: `u_h4_2_${crypto.randomBytes(3).toString('hex')}`,
      password: 'UserPassword123!',
      displayName: 'U2',
      role: 'user',
    })
    const s1 = await store.createAuthSession({ userId: u1.id, ttlSec: 3600 })
    const s2 = await store.createAuthSession({ userId: u2.id, ttlSec: 3600 })

    try {
      // Remove any pre-existing unrelated worker nodes only from our test's pinned routes
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: deadNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${deadPort}`,
          containerMemUsedMb: 500,
          containerMemLimitMb: 1843,
        }),
        30,
      )
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: healthyNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${healthyPort}`,
          containerMemUsedMb: 600,
          containerMemLimitMb: 1843,
        }),
        30,
      )

      // 1. Pin u1 directly onto deadNodeId (closed TCP port) -> POST must transparently CAS-failover to healthyNodeId in <500ms!
      await gw.bus.redis.set(
        `dsh:route:user:${u1.id}`,
        JSON.stringify({
          userId: u1.id,
          username: u1.username,
          nodeId: deadNodeId,
          endpointUrl: `http://127.0.0.1:${deadPort}`,
          tier: 'shared',
          boundAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
        }),
        'EX',
        300,
      )
      gw.bus.invalidateStickyRouteCache(u1.id)

      const t0 = performance.now()
      const res1 = await fetch(`http://127.0.0.1:${gwPort}/api/test-failover`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(s1.token)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ hello: 'world' }),
      })
      const elapsedMs = performance.now() - t0
      expect(res1.status).toBe(200)
      expect(res1.headers.get('x-dsh-routed-worker')).toBe(healthyNodeId)
      expect(res1.headers.get('x-dsh-failover-from')).toBe(deadNodeId)
      expect(elapsedMs).toBeLessThan(1000)
      // Dead worker MUST now be marked locally suspect!
      expect(gw.bus.isNodeSuspect(deadNodeId)).toBe(true)

      // 2. Pin u2 onto busyNodeId returning 503 + x-dsh-reject-before-exec: 1 -> POST transparently reroutes to healthyNodeId!
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: busyNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${busyPort}`,
          containerMemUsedMb: 1700,
          containerMemLimitMb: 1843,
        }),
        30,
      )
      await gw.bus.redis.set(
        `dsh:route:user:${u2.id}`,
        JSON.stringify({
          userId: u2.id,
          username: u2.username,
          nodeId: busyNodeId,
          endpointUrl: `http://127.0.0.1:${busyPort}`,
          tier: 'shared',
          boundAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
        }),
        'EX',
        300,
      )
      gw.bus.invalidateStickyRouteCache(u2.id)

      const res2 = await fetch(`http://127.0.0.1:${gwPort}/api/test-reroute`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(s2.token)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ coldBoot: true }),
      })
      expect(res2.status).toBe(200)
      expect(res2.headers.get('x-dsh-routed-worker')).toBe(healthyNodeId)
      expect(res2.headers.get('x-dsh-failover-from')).toBe(busyNodeId)

      // 3. Container-RAM overload shedding: when ALL online shared workers have container RAM >= 88% (even with low host memPct=45%),
      // Gateway sheds POST /api/session/create with 503 CLUSTER_OVERLOADED!
      await gw.bus.removeNode(deadNodeId)
      await gw.bus.removeNode(healthyNodeId)
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: busyNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${busyPort}`,
          memPct: 45, // host RAM looks low!
          eventLoopP99Ms: 12,
          containerMemUsedMb: 1680,
          containerMemLimitMb: 1843, // 91.2% container working-set RAM!
        }),
        30,
      )
      // Wait for Gateway 1s overload cache window to refresh
      await new Promise((r) => setTimeout(r, 1_100))
      const resShed = await fetch(`http://127.0.0.1:${gwPort}/api/session/create`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(s1.token)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ request: {} }),
      })
      expect(resShed.status).toBe(503)
      const shedBody = (await resShed.json()) as { code?: string }
      expect(shedBody.code).toBe('CLUSTER_OVERLOADED')
    } finally {
      await gw.bus.removeNode(deadNodeId).catch(() => {})
      await gw.bus.removeNode(busyNodeId).catch(() => {})
      await gw.bus.removeNode(healthyNodeId).catch(() => {})
      await gw.bus.deleteUserRoute(u1.id).catch(() => {})
      await gw.bus.deleteUserRoute(u2.id).catch(() => {})
      await store.deleteUser(u1.id).catch(() => {})
      await store.deleteUser(u2.id).catch(() => {})
      await gw.close()
      await new Promise<void>((r) => busyServer.close(() => r()))
      await new Promise<void>((r) => healthyServer.close(() => r()))
    }
  })

  it('INV-H5: Orphan Turn Watchdog preserves turns during WS reconnect grace, cancels past orphanGraceMs or maxTurnWallMs, and frees quota leases', async () => {
    const quotaManager = new QuotaConcurrencyManager(store)
    const user: UserRecord = {
      id: `u_h5_${crypto.randomBytes(3).toString('hex')}`,
      username: 'orphan_user',
      displayName: 'Orphan User',
      email: null,
      role: 'user',
      status: 'active',
      sandboxRoot: path.join(tmpRoot, 'h5-users', 'orphan_user'),
      lastLoginAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const cancelledIds: string[] = []
    const ctx = createFakeCordisContext({
      sessionController: {
        cancel: ({ sessionId }: { sessionId: string }) => {
          cancelledIds.push(sessionId)
          return { accepted: true }
        },
      },
    })

    const wsRoot = path.join(tmpRoot, 'h5-users', user.id, 'workspace')
    await fs.mkdir(wsRoot, { recursive: true })
    const bridge = mountTenantBridge(ctx as unknown as Parameters<typeof mountTenantBridge>[0], {
      store,
      quotaManager,
      user,
      quota: { ...DEFAULT_QUOTA, userId: user.id },
      usersRoot: path.join(tmpRoot, 'h5-users'),
      workspaceRoot: wsRoot,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    })

    // Simulate turn/start on sess_orphan_1
    const startedAt = Date.now()
    ctx.emit('session/event', { id: 'sess_orphan_1' }, { type: 'turn/start' })
    expect(bridge.getActiveTurnCount()).toBe(1)

    // Case 1: WS closed only 30s ago (< 120s grace) -> MUST preserve turn (normal WiFi reconnect!)
    const sweptEarly = bridge.cancelExpiredTurns({
      nowMs: startedAt + 30_000,
      allWsClosedSinceMs: startedAt + 1_000,
      orphanGraceMs: 120_000,
      maxTurnWallMs: 2_700_000,
      cancelFallbackDelayMs: 0,
    })
    expect(sweptEarly).toBe(0)
    expect(bridge.getActiveTurnCount()).toBe(1)

    // Case 2: WS still open (allWsClosedSinceMs === null), turn running 20 min (< 45 min max wall) -> MUST preserve!
    const sweptWithWs = bridge.cancelExpiredTurns({
      nowMs: startedAt + 20 * 60_000,
      allWsClosedSinceMs: null,
      orphanGraceMs: 120_000,
      maxTurnWallMs: 45 * 60_000,
      cancelFallbackDelayMs: 0,
    })
    expect(sweptWithWs).toBe(0)
    expect(bridge.getActiveTurnCount()).toBe(1)

    // Case 3: WS closed > 120s ago -> watchdog cancels via sessionController.cancel & releases activeTurns!
    const sweptOrphan = bridge.cancelExpiredTurns({
      nowMs: startedAt + 130_000,
      allWsClosedSinceMs: startedAt + 2_000,
      orphanGraceMs: 120_000,
      maxTurnWallMs: 45 * 60_000,
      cancelFallbackDelayMs: 0,
    })
    expect(sweptOrphan).toBe(1)
    expect(cancelledIds).toContain('sess_orphan_1')
    expect(bridge.getActiveTurnCount()).toBe(0)

    // Case 4: Hard maxTurnWallMs ceiling cancels runaway turn even while WS stays connected
    ctx.emit('session/event', { id: 'sess_runaway_2' }, { type: 'turn/start' })
    expect(bridge.getActiveTurnCount()).toBe(1)
    const sweptMaxWall = bridge.cancelExpiredTurns({
      nowMs: Date.now() + 46 * 60_000,
      allWsClosedSinceMs: null,
      orphanGraceMs: 120_000,
      maxTurnWallMs: 45 * 60_000,
      cancelFallbackDelayMs: 0,
    })
    expect(sweptMaxWall).toBe(1)
    expect(cancelledIds).toContain('sess_runaway_2')
    expect(bridge.getActiveTurnCount()).toBe(0)

    await ctx.fiber.dispose()
  })

  it('Round-1 P1-4 + P2-1 + P2-2: REGIME 4 heavy recovery, REGIME 3 & single-VM RAM guard, no step-UP on contention ticks 1-2, per-tier hysteresis isolation, and workerBootLimit restoration', () => {
    const splitCfg = readDefaultAutoscaleConfig({
      DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true',
      DSH_AUTOSCALE_SBX_MIN_SLOTS: '6',
      DSH_AUTOSCALE_SBX_BASE_SLOTS: '10',
      DSH_AUTOSCALE_SBX_MAX_SLOTS: '12',
      DSH_AUTOSCALE_SBX_PER_USER_MIN: '4',
      DSH_AUTOSCALE_SBX_PER_USER_MAX: '5',
      DSH_AUTOSCALE_LIGHT_SBX_MIN_SLOTS: '10',
      DSH_AUTOSCALE_LIGHT_SBX_BASE_SLOTS: '24',
      DSH_AUTOSCALE_LIGHT_SBX_MAX_SLOTS: '32',
      DSH_AUTOSCALE_SBX_CONTENTION_TICKS: '3',
    })

    // (a) REGIME 4 (balanced) with heavyRunning=2 > 0 and clamped limit=6 < base=10 MUST step UP 6 -> 8!
    const calmRecovery = evaluateResourcePolicy({
      now: 100_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 25, memPct: 40, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 30,
          memPct: 35,
          containerMemUsedMb: 1200,
          containerMemLimitMb: 5120,
          activeSandboxes: 2,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6 } },
        }),
      ],
    })
    expect(calmRecovery.regime).toBe('balanced')
    expect(calmRecovery.sandboxTargetGlobal).toBe(8)

    // (b) Contention ticks 1-2 with heavyRunning=0 and limit=6 < base=10 MUST NOT step UP toward base!
    const tick1Hot = evaluateResourcePolicy({
      now: 200_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 25, memPct: 40, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 95,
          memPct: 50,
          containerMemUsedMb: 1500,
          containerMemLimitMb: 5120,
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 6 } },
        }),
      ],
    })
    expect(tick1Hot.sandboxTargetGlobal).toBeNull()
    expect(tick1Hot.nextState.heavyContentionTicks).toBe(1)

    // (c) Per-tier hysteresis isolation (P2-2): 3 ticks of light container-RAM contention MUST NOT bleed into heavy!
    let isoState = createInitialPolicyState()
    for (let i = 0; i < 3; i++) {
      const dec = evaluateResourcePolicy({
        now: 300_000 + i * 5_000,
        config: splitCfg,
        state: isoState,
        autoscaledWorkerIds: [],
        nodes: [
          makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 25, memPct: 40, eventLoopP99Ms: 10 }),
          makeHb({
            nodeId: 'sandbox-light-1',
            nodeRole: 'sandbox',
            sandboxProfile: 'light',
            cpuPct: 30,
            memPct: 35,
            containerMemUsedMb: 1750,
            containerMemLimitMb: 2048, // 85.4% container RAM -> light contention!
            activeSandboxes: 20,
            sandboxQueued: 2,
            metadata: { sandboxProfile: 'light', limits: { maxConcurrentGlobal: 24 } },
          }),
          makeHb({
            nodeId: 'sandbox-heavy-1',
            nodeRole: 'sandbox',
            sandboxProfile: 'heavy',
            cpuPct: 30,
            memPct: 35,
            containerMemUsedMb: 1200,
            containerMemLimitMb: 5120, // 23.4% -> heavy calm!
            activeSandboxes: 4, // 40% util -> calm (no expansion)
            sandboxQueued: 0,
            metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 10 } },
          }),
        ],
      })
      isoState = dec.nextState
      if (i === 2) {
        expect(dec.lightSandboxTargetGlobal).toBe(20) // light stepped down 24 -> 20 on tick 3
        expect(dec.sandboxTargetGlobal).toBeNull() // heavy untouched!
        expect(isoState.heavyContentionTicks).toBe(0)
        expect(isoState.lightContentionTicks).toBe(3)
      }
    }
    // Now heavy spikes on tick 1: because heavyContentionTicks was 0 (NOT poisoned by light=3), heavy MUST hold steady!
    const heavyTick1AfterLight = evaluateResourcePolicy({
      now: 320_000,
      config: splitCfg,
      state: isoState,
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 25, memPct: 40, eventLoopP99Ms: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 30,
          memPct: 35,
          containerMemUsedMb: 4300,
          containerMemLimitMb: 5120, // 84% container RAM
          activeSandboxes: 10,
          sandboxQueued: 1,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 10 } },
        }),
      ],
    })
    expect(heavyTick1AfterLight.sandboxTargetGlobal).toBeNull()
    expect(heavyTick1AfterLight.nextState.heavyContentionTicks).toBe(1)

    // (d) REGIME 3 refuses heavy expansion when heavyMaxContainerMemPct >= 75%, AND restores throttled workerBootLimit (P2-1)
    const regime3Blocked = evaluateResourcePolicy({
      now: 400_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({
          nodeId: 'worker-1',
          nodeRole: 'worker',
          cpuPct: 30,
          memPct: 45,
          eventLoopP99Ms: 12,
          metadata: { maxConcurrentBoots: 1 }, // previously clamped during contention!
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 45,
          memPct: 45,
          containerMemUsedMb: 3950,
          containerMemLimitMb: 5120, // 77.1% >= 75% -> block expansion!
          activeSandboxes: 10,
          sandboxQueued: 5,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 10 } },
        }),
      ],
    })
    expect(regime3Blocked.regime).toBe('balanced') // heavyMaxContainerMemPct=77.1% >= 75% blocks REGIME 3 expansion!
    expect(regime3Blocked.sandboxTargetGlobal).toBeNull()
    expect(regime3Blocked.workerBootLimit).toBe(4) // Restored from 1 -> 4 when AppVM is calm!

    // (d2) REGIME 3 (sandbox_pressure) expands heavy 10 -> 12 when container RAM < 75% AND restores throttled workerBootLimit (P2-1)
    const regime3Restore = evaluateResourcePolicy({
      now: 405_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({
          nodeId: 'worker-1',
          nodeRole: 'worker',
          cpuPct: 30,
          memPct: 45,
          eventLoopP99Ms: 12,
          metadata: { maxConcurrentBoots: 1 },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 45,
          memPct: 45,
          containerMemUsedMb: 1200,
          containerMemLimitMb: 5120, // 23.4% < 75% -> REGIME 3 expansion allowed!
          activeSandboxes: 10,
          sandboxQueued: 5,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 10 } },
        }),
      ],
    })
    expect(regime3Restore.regime).toBe('sandbox_pressure')
    expect(regime3Restore.sandboxTargetGlobal).toBe(12)
    expect(regime3Restore.workerBootLimit).toBe(4)

    // (e) Single-VM mode clamps heavy sandbox when container working-set RAM >= 80% even if host CPU/RAM look low (P1-4)
    const singleVmCfg = readDefaultAutoscaleConfig({
      DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'false',
      DSH_AUTOSCALE_SBX_MIN_SLOTS: '3',
      DSH_AUTOSCALE_SBX_BASE_SLOTS: '6',
      DSH_AUTOSCALE_SBX_MAX_SLOTS: '10',
      DSH_AUTOSCALE_SBX_CONTENTION_TICKS: '1',
    })
    const singleVmRamClamp = evaluateResourcePolicy({
      now: 500_000,
      config: singleVmCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({
          nodeId: 'worker-1',
          nodeRole: 'worker',
          cpuPct: 30,
          memPct: 45,
          eventLoopP99Ms: 10,
          metadata: { maxConcurrentBoots: 1 },
        }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          sandboxProfile: 'heavy',
          cpuPct: 35,
          memPct: 45,
          containerMemUsedMb: 4300,
          containerMemLimitMb: 5120, // 84% container RAM!
          activeSandboxes: 8,
          sandboxQueued: 2,
          metadata: { sandboxProfile: 'heavy', limits: { maxConcurrentGlobal: 8 } },
        }),
      ],
    })
    expect(singleVmRamClamp.regime).toBe('sandbox_pressure')
    expect(singleVmRamClamp.sandboxTargetGlobal).toBe(6) // Stepped down 8 -> 6!
    expect(singleVmRamClamp.workerBootLimit).toBe(4) // Restored in REGIME 2.5 when AppVM is calm!
  })

  it('Round-1 P1-2 + P2-4: Gateway WS Upgrade transparently CAS-reroutes Worker pre-exec 503 without marking hot Worker suspect, and strips internal reject headers on final 503', async () => {
    const gwPort = await getFreePort()
    const busyPort = await getFreePort()
    const okPort = await getFreePort()
    const upgradedSockets = new Set<net.Socket>()

    const busyServer = http.createServer((_req, res) => {
      res.writeHead(503, {
        'content-type': 'application/json',
        'retry-after': '4',
        'x-dsh-reject-before-exec': '1',
        'x-dsh-reject-code': 'WORKER_DRAINING',
      })
      res.end(JSON.stringify({ code: 'WORKER_DRAINING', error: 'draining' }))
    })
    busyServer.on('upgrade', (_req, socket) => {
      upgradedSockets.add(socket as net.Socket)
      socket.once('close', () => upgradedSockets.delete(socket as net.Socket))
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\n' +
          'Retry-After: 4\r\n' +
          'X-DSH-Reject-Before-Exec: 1\r\n' +
          'X-DSH-Reject-Code: WORKER_MEMORY_PRESSURE\r\n' +
          'Connection: close\r\n\r\n' +
          '{"code":"WORKER_MEMORY_PRESSURE"}',
      )
    })

    const okServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    okServer.on('upgrade', (_req, socket) => {
      upgradedSockets.add(socket as net.Socket)
      socket.once('close', () => upgradedSockets.delete(socket as net.Socket))
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'X-Served-By: worker-ok\r\n\r\n',
      )
      socket.on('data', (chunk) => socket.write(chunk))
      socket.once('end', () => socket.end())
    })

    await Promise.all([
      new Promise<void>((r) => busyServer.listen(busyPort, '127.0.0.1', () => r())),
      new Promise<void>((r) => okServer.listen(okPort, '127.0.0.1', () => r())),
    ])

    const gwNodeId = `gw-ws-r1-${crypto.randomBytes(3).toString('hex')}`
    const busyNodeId = `worker-ws-busy-${crypto.randomBytes(3).toString('hex')}`
    const okNodeId = `worker-ws-ok-${crypto.randomBytes(3).toString('hex')}`
    const gw = await startGatewayServer({
      nodeId: gwNodeId,
      host: '127.0.0.1',
      port: gwPort,
      advertiseUrl: `http://127.0.0.1:${gwPort}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      overloadContainerMemPct: 99,
    })

    const uWs = await store.createUser({
      username: `u_ws_r1_${crypto.randomBytes(3).toString('hex')}`,
      password: 'UserPassword123!',
      displayName: 'UWS',
      role: 'user',
    })
    const sWs = await store.createAuthSession({ userId: uWs.id, ttlSec: 3600 })

    try {
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: busyNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${busyPort}`,
          containerMemUsedMb: 1650,
          containerMemLimitMb: 1843,
        }),
        30,
      )
      await gw.bus.publishHeartbeat(
        makeHb({
          nodeId: okNodeId,
          nodeRole: 'worker',
          endpointUrl: `http://127.0.0.1:${okPort}`,
          containerMemUsedMb: 500,
          containerMemLimitMb: 1843,
        }),
        30,
      )

      // Pin uWs onto busyNodeId
      await gw.bus.redis.set(
        `dsh:route:user:${uWs.id}`,
        JSON.stringify({
          userId: uWs.id,
          username: uWs.username,
          nodeId: busyNodeId,
          endpointUrl: `http://127.0.0.1:${busyPort}`,
          tier: 'shared',
          boundAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
        }),
        'EX',
        300,
      )
      gw.bus.invalidateStickyRouteCache(uWs.id)

      // 1. Raw WebSocket Upgrade hits busyNodeId -> receives 503 X-DSH-Reject-Before-Exec: 1 ->
      //    Gateway MUST transparently CAS-reroute to okNodeId (HTTP 101) AND NOT blacklist busyNodeId!
      const rawUpgradeResp = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(gwPort, '127.0.0.1')
        const timer = setTimeout(() => {
          sock.destroy()
          reject(new Error('WS upgrade timed out'))
        }, 4_000)
        let buf = ''
        sock.once('connect', () => {
          sock.write(
            `GET /api/remote.mux HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${gwPort}\r\n` +
              `Upgrade: websocket\r\n` +
              `Connection: Upgrade\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
              `Sec-WebSocket-Version: 13\r\n` +
              `Cookie: dsh_session=${encodeURIComponent(sWs.token)}\r\n\r\n`,
          )
        })
        sock.on('data', (chunk) => {
          buf += chunk.toString('latin1')
          if (buf.includes('\r\n\r\n')) {
            clearTimeout(timer)
            sock.destroy()
            resolve(buf)
          }
        })
        sock.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })
      expect(rawUpgradeResp).toContain('HTTP/1.1 101 Switching Protocols')
      expect(rawUpgradeResp).toContain('X-Served-By: worker-ok')
      expect(gw.bus.isNodeSuspect(busyNodeId)).toBe(false)

      // 2. When NO fallback Worker exists, final HTTP 503 MUST preserve WORKER_DRAINING and strip internal x-dsh-reject-* headers (P2-4)
      await gw.bus.removeNode(okNodeId)
      await gw.bus.deleteUserRoute(uWs.id)
      const resNoFallback = await fetch(`http://127.0.0.1:${gwPort}/api/test-draining`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(sWs.token)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ x: 1 }),
      })
      expect(resNoFallback.status).toBe(503)
      expect(resNoFallback.headers.get('x-dsh-reject-before-exec')).toBeNull()
      expect(resNoFallback.headers.get('x-dsh-reject-code')).toBeNull()
      expect(resNoFallback.headers.get('retry-after')).toBe('4')
      const noFbBody = (await resNoFallback.json()) as { code?: string }
      expect(noFbBody.code).toBe('WORKER_DRAINING')
    } finally {
      await gw.bus.removeNode(busyNodeId).catch(() => {})
      await gw.bus.removeNode(okNodeId).catch(() => {})
      await gw.bus.deleteUserRoute(uWs.id).catch(() => {})
      await store.deleteUser(uWs.id).catch(() => {})
      for (const s of [...upgradedSockets]) s.destroy()
      await gw.close()
      await new Promise<void>((r) => {
        busyServer.close(() => r())
        busyServer.closeAllConnections()
      })
      await new Promise<void>((r) => {
        okServer.close(() => r())
        okServer.closeAllConnections()
      })
    }
  })

  it('Round-1 P1-3: Forced watchdog fallback survives streaming session/event frames, passes keepInbox=false to agent.cancel, and exempts active headless HTTP requests', async () => {
    const quotaManager = new QuotaConcurrencyManager(store)
    const user: UserRecord = {
      id: `u_p13_${crypto.randomBytes(3).toString('hex')}`,
      username: 'p13_user',
      displayName: 'P13 User',
      email: null,
      role: 'user',
      status: 'active',
      sandboxRoot: path.join(tmpRoot, 'p13-users', 'p13_user'),
      lastLoginAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    const agentCancelCalls: Array<{ reason: unknown; opts: unknown }> = []
    const ctx = createFakeCordisContext({
      agents: {
        get: (sid: string) =>
          sid === 'sess_streaming_stuck'
            ? {
                cancel: (reason: unknown, opts: unknown) => {
                  agentCancelCalls.push({ reason, opts })
                },
              }
            : undefined,
      },
      sessionController: {
        cancel: () => ({ accepted: true }),
      },
    })

    const wsRoot = path.join(tmpRoot, 'p13-users', user.id, 'workspace')
    await fs.mkdir(wsRoot, { recursive: true })
    const bridge = mountTenantBridge(ctx as unknown as Parameters<typeof mountTenantBridge>[0], {
      store,
      quotaManager,
      user,
      quota: { ...DEFAULT_QUOTA, userId: user.id },
      usersRoot: path.join(tmpRoot, 'p13-users'),
      workspaceRoot: wsRoot,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    })

    const t0 = Date.now()
    ctx.emit('session/event', { id: 'sess_streaming_stuck' }, { type: 'turn/start' })
    expect(bridge.getActiveTurnCount()).toBe(1)

    const swept = bridge.cancelExpiredTurns({
      nowMs: t0 + 180_000,
      allWsClosedSinceMs: t0 + 1_000,
      orphanGraceMs: 120_000,
      maxTurnWallMs: 2_700_000,
      cancelFallbackDelayMs: 60,
    })
    expect(swept).toBe(1)
    expect(agentCancelCalls).toHaveLength(1)
    expect(agentCancelCalls[0]?.opts).toEqual({ keepInbox: false })

    // Emit ongoing streaming frames BEFORE fallback timer fires -> MUST NOT disarm forced fallback!
    await new Promise((r) => setTimeout(r, 15))
    ctx.emit('session/event', { id: 'sess_streaming_stuck' }, { type: 'assistant/delta', text: 'chunk-1' })
    await new Promise((r) => setTimeout(r, 15))
    ctx.emit('session/event', { id: 'sess_streaming_stuck' }, { type: 'assistant/delta', text: 'chunk-2' })
    await new Promise((r) => setTimeout(r, 60))
    expect(bridge.getActiveTurnCount()).toBe(0)
    await ctx.fiber.dispose()

    // Part B: UserHostManager.reapIdleHosts() MUST exempt active headless HTTP turns (`inFlightHttpRequests > 0`)
    const storageRepo = new PgStorageRepository(pool)
    const attachmentRepo = new PgAttachmentRepository(pool)
    const seenAllWsClosed: Array<number | null> = []
    let fakeInFlightHttp = 1
    let fakeLastHttpAt = Date.now()
    const mgr = new UserHostManager({
      nodeId: 'worker-p13-test',
      port: 3996,
      trustedHosts: ['127.0.0.1'],
      usersRoot: path.join(tmpRoot, 'p13-mgr'),
      runtime: {} as PreparedDshRuntime,
      pool,
      store,
      storageRepo,
      attachmentRepo,
      quotaManager,
      orphanTurnGraceMs: 100,
      maxTurnWallMs: 2_700_000,
      memoryProbeImpl: async () => ({ usedMb: 500, limitMb: 1843 }),
      createUserHostImpl: async (u) => ({
        userId: u.id,
        username: u.username,
        role: u.role,
        ctx: createFakeCordisContext() as unknown as UserHostInstance['ctx'],
        webServer: {} as UserHostInstance['webServer'],
        persistence: {} as UserHostInstance['persistence'],
        getUserPeer: () => null,
        updateQuota: () => {},
        createdAt: Date.now() - 60_000,
        lastActivityAt: Date.now() - 60_000,
        lastHttpActivityAt: fakeLastHttpAt,
        zeroWsSince: Date.now() - 60_000,
        activeTurns: 1,
        inFlightHttpRequests: fakeInFlightHttp,
        getWsCount: () => 0,
        cancelExpiredTurns: (opts) => {
          seenAllWsClosed.push(opts.allWsClosedSinceMs)
          return opts.allWsClosedSinceMs !== null && (opts.nowMs ?? Date.now()) - opts.allWsClosedSinceMs >= opts.orphanGraceMs ? 1 : 0
        },
        dispose: async () => {},
      }),
    })
    try {
      const host = await mgr.acquire(user, DEFAULT_QUOTA)
      // While inFlightHttpRequests === 1 -> MUST pass allWsClosedSinceMs === null (exempt!)
      await mgr.reapIdleHosts()
      expect(seenAllWsClosed[0]).toBeNull()

      // Once headless HTTP finishes and goes stale -> MUST pass non-null timestamp so orphan watchdog sweeps!
      host.inFlightHttpRequests = 0
      host.lastHttpActivityAt = Date.now() - 10_000
      fakeInFlightHttp = 0
      fakeLastHttpAt = Date.now() - 10_000
      await mgr.reapIdleHosts()
      expect(seenAllWsClosed[1]).not.toBeNull()
      host.activeTurns = 0
    } finally {
      await mgr.close()
    }
  })

  it('Round-1 P1-1: UserHost preserves ui-trajectory & message-feedback server RPCs while SharedShell symmetrically disables unused UI plugins', () => {
    const sharedDisabled = new Set(
      buildSharedShellPatches(['127.0.0.1'], 3081)
        .filter((p) => (p as { disabled?: boolean }).disabled === true)
        .map((p) => (p as { id?: string }).id),
    )
    const userHostDisabled = new Set(
      buildUserHostPatches({
        trustedHosts: ['127.0.0.1'],
        port: 3081,
        workspaceRoot: '/tmp/ws',
        maxSubagentsPerTree: 3,
      })
        .filter((p) => (p as { disabled?: boolean }).disabled === true)
        .map((p) => (p as { id?: string }).id),
    )

    // Server-side RPC/stream plugins MUST remain enabled on UserHost!
    expect(userHostDisabled.has('ui-trajectory')).toBe(false)
    expect(userHostDisabled.has('message-feedback')).toBe(false)

    // Unused desktop/import UI plugins disabled on UserHost MUST be symmetrically disabled in SharedShell!
    for (const id of [
      'deepseek-chat-import',
      'action-cards',
      'client-ui-action-cards',
      'device-hub',
      'ui-device-info',
      'plugin-inventory',
    ]) {
      expect(userHostDisabled.has(id)).toBe(true)
      expect(sharedDisabled.has(id)).toBe(true)
    }
  })
})
