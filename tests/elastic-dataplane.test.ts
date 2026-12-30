import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildServiceAuthHeaders,
  RedisClusterBus,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { installLlmByokBridge, runWithUserContext } from '@dsh-server/server-plugin'
import {
  createPgPool,
  DshServerStore,
  runMigrations,
  type UserRecord,
} from '@dsh-server/storage-pg'
import { startGatewayServer } from '../apps/gateway/src/server.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import { handleInternalRoutes } from '../apps/worker/src/internal-routes.js'
import { UserHostManager, type UserHostInstance } from '../apps/worker/src/user-host-manager.js'

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'sql/migrations')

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

describe('Block 1 Data-Plane Dynamic Controls (Sandbox, Worker, Gateway, Bench Aux Isolation)', () => {
  let tmpDir: string
  let pool: ReturnType<typeof createPgPool>
  let store: DshServerStore
  let adminUser: UserRecord
  let regularUser: UserRecord
  let adminToken: string
  let regularToken: string
  const createdUserIds: string[] = []
  const createdKeyIds: string[] = []
  const prevSecret = process.env.DSH_INTERNAL_SECRET
  const prevEncSecret = process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
  const prevAllowPrivate = process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS

  beforeAll(async () => {
    process.env.DSH_INTERNAL_SECRET = 'block1-test-internal-secret-32chars!'
    process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = 'block1-test-encrypt-secret-32chars!'
    process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS = 'true'

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-block1-test-'))
    pool = createPgPool({ connectionString: DATABASE_URL, max: 10 })
    await runMigrations(pool, MIGRATIONS_DIR)
    store = new DshServerStore(pool, path.join(tmpDir, 'users'))

    const suffix = crypto.randomBytes(4).toString('hex')
    adminUser = await store.createUser({
      username: `b1_admin_${suffix}`,
      password: 'Password123!',
      displayName: 'Block1 Admin',
      role: 'admin',
    })
    regularUser = await store.createUser({
      username: `b1_user_${suffix}`,
      password: 'Password123!',
      displayName: 'Block1 User',
      role: 'user',
    })
    createdUserIds.push(adminUser.id, regularUser.id)

    adminToken = (await store.createAuthSession({ userId: adminUser.id, ttlSec: 3600 })).token
    regularToken = (await store.createAuthSession({ userId: regularUser.id, ttlSec: 3600 })).token
  })

  afterAll(async () => {
    for (const kid of createdKeyIds) {
      await store.deleteProviderKey(kid, adminUser.id, true).catch(() => {})
    }
    for (const uid of createdUserIds) {
      await store.deleteUser(uid).catch(() => {})
    }
    await pool?.end()
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    if (prevSecret === undefined) delete process.env.DSH_INTERNAL_SECRET
    else process.env.DSH_INTERNAL_SECRET = prevSecret
    if (prevEncSecret === undefined) delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
    else process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = prevEncSecret
    if (prevAllowPrivate === undefined) delete process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    else process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS = prevAllowPrivate
  })

  it('1. Sandbox Runner hot-updates limits via POST /internal/limits and Redis set_sandbox_limits, reporting queueWaitP95Ms', async () => {
    const port = await freePort()
    const nodeId = `sbx-b1-${crypto.randomBytes(3).toString('hex')}`
    const bus = new RedisClusterBus(REDIS_URL)
    const sbx = await startSandboxRunnerServer({
      nodeId,
      host: '127.0.0.1',
      port,
      advertiseUrl: `http://127.0.0.1:${port}`,
      dshHome: path.join(tmpDir, 'dsh-home'),
      usersRoot: path.join(tmpDir, 'users'),
      redisUrl: REDIS_URL,
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 1,
    })

    try {
      // Unauthenticated POST /internal/limits must be rejected with 401
      const unauth = await fetch(`http://127.0.0.1:${port}/internal/limits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxConcurrentGlobal: 6 }),
      })
      expect(unauth.status).toBe(401)

      // Authenticated POST /internal/limits updates live queue limits immediately
      const upd = await fetch(`http://127.0.0.1:${port}/internal/limits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
        body: JSON.stringify({ maxConcurrentGlobal: 6, maxConcurrentPerUser: 3, reason: 'test_http_scale' }),
      })
      expect(upd.status).toBe(200)
      const updJson = (await upd.json()) as {
        ok: boolean
        limits: { maxConcurrentGlobal: number; maxConcurrentPerUser: number }
      }
      expect(updJson.ok).toBe(true)
      expect(updJson.limits.maxConcurrentGlobal).toBe(6)
      expect(updJson.limits.maxConcurrentPerUser).toBe(3)

      const h1 = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        limits: { maxConcurrentGlobal: number; maxConcurrentPerUser: number }
        queueWaitP95Ms?: number
      }
      expect(h1.limits.maxConcurrentGlobal).toBe(6)
      expect(h1.limits.maxConcurrentPerUser).toBe(3)
      expect(typeof h1.queueWaitP95Ms).toBe('number')

      // Redis Pub/Sub `set_sandbox_limits` also hot-updates limits and pushes heartbeat metadata
      await new Promise((r) => setTimeout(r, 100))
      await bus.publishControl({
        type: 'set_sandbox_limits',
        sandboxNodeId: nodeId,
        maxConcurrentGlobal: 10,
        maxConcurrentPerUser: 4,
        reason: 'worker_idle_yield',
      })

      let observedMax = 0
      let observedMetaWait: unknown
      const deadline = Date.now() + 2_500
      while (Date.now() < deadline) {
        const hb = await bus.getNode(nodeId)
        const meta = hb?.metadata as
          | { limits?: { maxConcurrentGlobal?: number }; queueWaitP95Ms?: number }
          | undefined
        if (meta?.limits?.maxConcurrentGlobal === 10) {
          observedMax = meta.limits.maxConcurrentGlobal
          observedMetaWait = meta.queueWaitP95Ms
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(observedMax).toBe(10)
      expect(typeof observedMetaWait).toBe('number')
    } finally {
      await sbx.close()
      await bus.removeNode(nodeId)
      await bus.close()
    }
  })

  it('2. Worker UserHostManager supports dynamic boot limit, INV-1 softRebalanceIdle (never evicts activeTurns>0), and two-phase drainAll + internal routes', async () => {
    const bus = new RedisClusterBus(REDIS_URL)
    const mgr = new UserHostManager({
      nodeId: 'worker-b1-test',
      port: 3999,
      trustedHosts: ['127.0.0.1'],
      usersRoot: path.join(tmpDir, 'users'),
      runtime: {} as never,
      pool,
      store,
      storageRepo: {} as never,
      attachmentRepo: {} as never,
      quotaManager: {} as never,
      bus,
      idleTtlMs: 600_000,
    })

    const disposed: string[] = []
    const makeFakeHost = (userId: string, opts: { activeTurns: number; wsCount: number; lastActivityAt: number }): UserHostInstance => {
      let turns = opts.activeTurns
      return {
        userId,
        username: userId,
        role: 'user',
        ctx: {} as never,
        webServer: {} as never,
        persistence: {} as never,
        getUserPeer: () => null,
        updateQuota: () => {},
        createdAt: opts.lastActivityAt,
        lastActivityAt: opts.lastActivityAt,
        get activeTurns() {
          return turns
        },
        getWsCount: () => opts.wsCount,
        dispose: async () => {
          disposed.push(userId)
          ;(mgr as unknown as { hosts: Map<string, UserHostInstance> }).hosts.delete(userId)
        },
      }
    }

    try {
      // Dynamic boot limit contract
      expect(typeof (mgr as unknown as { setMaxConcurrentBoots?: unknown }).setMaxConcurrentBoots).toBe('function')
      expect(typeof (mgr as unknown as { softRebalanceIdle?: unknown }).softRebalanceIdle).toBe('function')

      const nextBoot = (mgr as unknown as { setMaxConcurrentBoots: (n: number) => number }).setMaxConcurrentBoots(1)
      expect(nextBoot).toBe(1)

      const hostsMap = (mgr as unknown as { hosts: Map<string, UserHostInstance> }).hosts
      const now = Date.now()
      hostsMap.set('u-active', makeFakeHost('u-active', { activeTurns: 2, wsCount: 1, lastActivityAt: now - 60_000 }))
      hostsMap.set('u-idle-old', makeFakeHost('u-idle-old', { activeTurns: 0, wsCount: 0, lastActivityAt: now - 30_000 }))
      hostsMap.set('u-idle-ws', makeFakeHost('u-idle-ws', { activeTurns: 0, wsCount: 1, lastActivityAt: now - 10_000 }))

      // INV-1: softRebalanceIdle(maxUsers=3) must ONLY evict activeTurns===0 hosts, preferring wsCount===0 first, NEVER touching u-active!
      const evicted = await (
        mgr as unknown as { softRebalanceIdle: (maxUsers: number, reason?: string) => Promise<string[]> }
      ).softRebalanceIdle(3, 'scale_out_rebalance')

      expect(evicted).toEqual(['u-idle-old', 'u-idle-ws'])
      expect(disposed).toEqual(['u-idle-old', 'u-idle-ws'])
      expect(mgr.getIfLoaded('u-active')).toBeDefined()
      expect(mgr.getIfLoaded('u-idle-old')).toBeUndefined()
      expect(mgr.getIfLoaded('u-idle-ws')).toBeUndefined()

      // Verify internal HTTP routes `/internal/boot-limit` & `/internal/rebalance-idle`
      const routePort = await freePort()
      let status: 'online' | 'draining' | 'offline' = 'online'
      const srv = http.createServer((req, res) => {
        void handleInternalRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), {
          nodeId: 'worker-b1-test',
          tenancyMode: 'multi',
          tier: 'shared',
          userHostManager: mgr,
          getNodeStatus: () => status,
          setNodeStatus: (s) => {
            status = s
          },
          getReporter: () => null,
        })
      })
      await new Promise<void>((resolve) => srv.listen(routePort, '127.0.0.1', () => resolve()))
      try {
        const bootRes = await fetch(`http://127.0.0.1:${routePort}/internal/boot-limit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify({ maxConcurrentBoots: 3 }),
        })
        expect(bootRes.status).toBe(200)
        const bootJson = (await bootRes.json()) as { ok: boolean; maxConcurrentBoots: number }
        expect(bootJson.ok).toBe(true)
        expect(bootJson.maxConcurrentBoots).toBe(3)

        hostsMap.set('u-idle-http', makeFakeHost('u-idle-http', { activeTurns: 0, wsCount: 0, lastActivityAt: now }))
        const rebalRes = await fetch(`http://127.0.0.1:${routePort}/internal/rebalance-idle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify({ maxUsers: 2, reason: 'http_test' }),
        })
        expect(rebalRes.status).toBe(200)
        const rebalJson = (await rebalRes.json()) as { ok: boolean; evictedUserIds: string[] }
        expect(rebalJson.ok).toBe(true)
        expect(rebalJson.evictedUserIds).toEqual(['u-idle-http'])
        expect(mgr.getIfLoaded('u-active')).toBeDefined()
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
      }

      // Two-phase drainAll: wsCount===0 evicted immediately, wsCount>0 gets brief grace window before eviction
      const drainEvents: Array<{ uid: string; at: number }> = []
      const t0 = Date.now()
      hostsMap.clear()
      hostsMap.set('u-zero-ws', {
        ...makeFakeHost('u-zero-ws', { activeTurns: 0, wsCount: 0, lastActivityAt: t0 }),
        dispose: async () => {
          drainEvents.push({ uid: 'u-zero-ws', at: Date.now() - t0 })
          hostsMap.delete('u-zero-ws')
        },
      })
      hostsMap.set('u-idle-with-ws', {
        ...makeFakeHost('u-idle-with-ws', { activeTurns: 0, wsCount: 2, lastActivityAt: t0 }),
        dispose: async () => {
          drainEvents.push({ uid: 'u-idle-with-ws', at: Date.now() - t0 })
          hostsMap.delete('u-idle-with-ws')
        },
      })

      await mgr.drainAll(1_600)
      const zeroEv = drainEvents.find((e) => e.uid === 'u-zero-ws')
      const wsEv = drainEvents.find((e) => e.uid === 'u-idle-with-ws')
      expect(zeroEv).toBeDefined()
      expect(wsEv).toBeDefined()
      // Idle user with live WS must receive a grace window (>= 250ms) after zero-WS user is evicted
      expect((wsEv?.at ?? 0) - (zeroEv?.at ?? 0)).toBeGreaterThanOrEqual(250)
    } finally {
      ;(mgr as unknown as { hosts: Map<string, UserHostInstance> }).hosts.clear()
      await mgr.close()
      await bus.close()
    }
  })

  it('3. Gateway enforces login burst 429 Retry-After: 2 and global worker overload 503 Retry-After: 5 without blocking /health, /logout, or admins', async () => {
    const stubWorkerPort = await freePort()
    const gwPort = await freePort()
    const stubWorkerId = `worker-b1-stub-${crypto.randomBytes(3).toString('hex')}`
    const gwNodeId = `gw-b1-${crypto.randomBytes(3).toString('hex')}`

    // Minimal upstream Worker stub returning 200 JSON for everything
    const stubWorker = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((resolve) => stubWorker.listen(stubWorkerPort, '127.0.0.1', () => resolve()))

    const bus = new RedisClusterBus(REDIS_URL)
    const publishWorkerState = async (elP99: number, cpuPct = 30, memPct = 30) => {
      const now = new Date().toISOString()
      const hb: LiveNodeHeartbeat = {
        nodeId: stubWorkerId,
        nodeRole: 'worker',
        tenancyMode: 'multi',
        tier: 'shared',
        endpointUrl: `http://127.0.0.1:${stubWorkerPort}`,
        hostname: 'stub-worker',
        status: 'online',
        cpuCores: 8,
        cpuPct,
        load1m: 1,
        memTotalMb: 16384,
        memUsedMb: Math.round((memPct / 100) * 16384),
        memPct,
        nodeRssMb: 200,
        eventLoopP99Ms: elP99,
        activeUsers: 1,
        activeWs: 1,
        activeAgents: 1,
        activeSandboxes: 0,
        sandboxQueued: 0,
        version: '2.0.0',
        startedAt: now,
        updatedAt: now,
      }
      await bus.publishHeartbeat(hb, 20)
    }

    // Clear any stale test workers and publish our healthy stub worker
    const gw = await startGatewayServer({
      nodeId: gwNodeId,
      host: '127.0.0.1',
      port: gwPort,
      advertiseUrl: `http://127.0.0.1:${gwPort}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      fallbackWorkers: [`http://127.0.0.1:${stubWorkerPort}`],
      // Block 1 options: tight login burst limit & overload threshold for deterministic test
      ...( { loginBurstLimit: 2, loginBurstWindowMs: 5_000, overloadElP99Ms: 200 } as Record<string, unknown> ),
    })

    try {
      await publishWorkerState(10)

      // (a) Login burst protection: 1st & 2nd pass, 3rd returns 429 + Retry-After: 2
      const login1 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const login2 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const login3 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(login1.status).toBe(200)
      expect(login2.status).toBe(200)
      expect(login3.status).toBe(429)
      expect(login3.headers.get('retry-after')).toBe('2')
      const login3Json = (await login3.json()) as { code?: string }
      expect(login3Json.code).toBe('GATEWAY_LOGIN_RATE_LIMITED')

      // (b) Global Worker overload load shedding (INV-5): mark ALL online shared workers saturated
      const allWorkers = await bus.listLiveNodes('worker')
      for (const w of allWorkers) {
        await bus.publishHeartbeat({ ...w, eventLoopP99Ms: 320 }, 20)
      }
      await publishWorkerState(320)
      // Wait past any 1s Gateway worker cache
      await new Promise((r) => setTimeout(r, 1_100))

      // Non-admin POST /api/session/create -> 503 Retry-After: 5
      const shedCreate = await fetch(`http://127.0.0.1:${gwPort}/api/session/create`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(regularToken)}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      expect(shedCreate.status).toBe(503)
      expect(shedCreate.headers.get('retry-after')).toBe('5')
      const shedJson = (await shedCreate.json()) as { code?: string }
      expect(shedJson.code).toBe('CLUSTER_OVERLOADED')

      // Non-admin POST /api/session/prompt -> 503 Retry-After: 5
      const shedPrompt = await fetch(`http://127.0.0.1:${gwPort}/api/session/prompt`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(regularToken)}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      expect(shedPrompt.status).toBe(503)
      expect(shedPrompt.headers.get('retry-after')).toBe('5')

      // INV-5 bypass checks: /health, /logout, and Admin requests MUST NOT be shed!
      const healthRes = await fetch(`http://127.0.0.1:${gwPort}/health`)
      expect(healthRes.status).toBe(200)

      const adminCreate = await fetch(`http://127.0.0.1:${gwPort}/api/session/create`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      expect(adminCreate.status).toBe(200)

      const logoutRes = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(regularToken)}`,
        },
      })
      expect(logoutRes.status).toBe(200)
    } finally {
      await gw.close()
      await bus.removeNode(stubWorkerId)
      await bus.removeNode(gwNodeId)
      await bus.close()
      await new Promise<void>((resolve) => stubWorker.close(() => resolve()))
    }
  })

  it('4. Bench Mode (DSH_MOCK_LLM_URL) routes modelController.catalog().auxiliaryAutomatic to Mock LLM with zero deepseek-flash leak (INV-6)', async () => {
    const dsKey = await store.createProviderKey({
      scope: 'platform',
      userId: null,
      provider: 'deepseek',
      label: `b1-ds-${Date.now()}`,
      apiKey: 'sk-dummy-deepseek-key',
      defaultModel: 'deepseek-chat',
      allowedModels: ['deepseek-chat', 'deepseek-flash'],
      isDefault: true,
    })
    const mockKey = await store.createProviderKey({
      scope: 'platform',
      userId: null,
      provider: 'openai-compatible',
      label: `b1-mock-${Date.now()}`,
      apiKey: 'sk-mock-bench-key',
      baseUrl: 'http://127.0.0.1:4900/v1',
      defaultModel: 'tbench-replay-v1',
      allowedModels: ['tbench-replay-v1'],
      isDefault: true,
    })
    createdKeyIds.push(dsKey.id, mockKey.id)

    // Minimal Cordis-like context supporting `inject(['modelController'], cb)`
    const mc = {
      catalog: async () => ({
        default: { provider: 'deepseek-official', model: 'deepseek-chat' },
        auxiliaryAutomatic: { provider: 'deepseek-official', model: 'deepseek-flash' },
        routableProviders: ['deepseek-official', 'openai-compatible'],
        groups: [
          {
            id: 'deepseek-official',
            name: 'DeepSeek',
            models: [
              { id: 'deepseek-chat', name: 'DeepSeek Chat' },
              { id: 'deepseek-flash', name: 'DeepSeek Flash' },
            ],
          },
          {
            id: 'openai-compatible',
            name: 'OpenAI Compatible',
            models: [{ id: 'tbench-replay-v1', name: 'Mock Replay' }],
          },
        ],
        failures: [],
      }),
    }
    const stubCtx = {
      get: (k: string) => (k === 'modelController' ? mc : undefined),
      effect: () => () => {},
      inject: (deps: string[], cb: (c: unknown) => void) => {
        if (deps.includes('modelController')) cb(stubCtx)
      },
    }

    installLlmByokBridge(stubCtx as never, store, {
      bumpCachedUsage: () => {},
      checkDailyBudget: async () => ({ allowed: true }),
    } as never)

    const prevMockUrl = process.env.DSH_MOCK_LLM_URL
    const prevMockModel = process.env.DSH_MOCK_LLM_MODEL
    try {
      // Without DSH_MOCK_LLM_URL: normal production keeps deepseek-flash
      delete process.env.DSH_MOCK_LLM_URL
      delete process.env.DSH_MOCK_LLM_MODEL
      const prodCatalog = await runWithUserContext(
        { user: regularUser, quota: regularUser.quota },
        () => mc.catalog(),
      )
      expect(prodCatalog.auxiliaryAutomatic).toEqual({
        provider: 'deepseek-official',
        model: 'deepseek-flash',
      })

      // With DSH_MOCK_LLM_URL: INV-6 MUST redirect auxiliaryAutomatic to openai-compatible/tbench-replay-v1!
      process.env.DSH_MOCK_LLM_URL = 'http://mock-llm:4900/v1'
      process.env.DSH_MOCK_LLM_MODEL = 'tbench-replay-v1'
      const benchCatalog = await runWithUserContext(
        { user: regularUser, quota: regularUser.quota },
        () => mc.catalog(),
      )
      expect(benchCatalog.auxiliaryAutomatic).toEqual({
        provider: 'openai-compatible',
        model: 'tbench-replay-v1',
      })
    } finally {
      if (prevMockUrl === undefined) delete process.env.DSH_MOCK_LLM_URL
      else process.env.DSH_MOCK_LLM_URL = prevMockUrl
      if (prevMockModel === undefined) delete process.env.DSH_MOCK_LLM_MODEL
      else process.env.DSH_MOCK_LLM_MODEL = prevMockModel
    }
  })
})
