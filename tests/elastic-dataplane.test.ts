import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildServiceAuthHeaders,
  RedisClusterBus,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import { installLlmByokBridge, runWithUserContext } from '@dsh-server/server-plugin'
import {
  createPgPool,
  DshServerStore,
  PgAttachmentRepository,
  PgStorageRepository,
  runMigrations,
  type UserQuota,
  type UserRecord,
  type UserWithQuota,
} from '@dsh-server/storage-pg'
import { startGatewayServer } from '../apps/gateway/src/server.js'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/src/server.js'
import { handleInternalRoutes } from '../apps/worker/src/internal-routes.js'
import { ScopedWebServer } from '../apps/worker/src/scoped-web-server.js'
import { TenantPgSessionPersistenceService } from '../apps/worker/src/seams/session-persistence-pg-plugin.js'
import {
  prepareDshRuntimeOnce,
  UserHostManager,
  type PreparedDshRuntime,
  type UserHostInstance,
} from '../apps/worker/src/user-host-manager.js'

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'sql/migrations')

type CordisContextBase = Parameters<typeof installLlmByokBridge>[0]

interface CordisContextCtor {
  new (): CordisContextBase & {
    provide: (name: string, value: unknown) => void
    plugin: (plugin: unknown, config?: unknown) => unknown
    get: (name: string) => unknown
    waterfall: (event: string, ...args: unknown[]) => unknown
    on: (event: string, listener: (...args: unknown[]) => unknown) => () => void
  }
}

interface RealAuxiliaryModelCtor {
  bindSlot: (
    ctx: CordisContextBase,
    task: { id: string; label: string; defaultModel: 'auxiliary' | 'primary'; defaultEffort?: string },
  ) => {
    resolve: (primary: { provider: string; model: string }) => Promise<{ route: { provider: string; model: string } }>
  }
}

async function loadRealCordisAndAux(): Promise<{
  ContextCtor: CordisContextCtor
  AuxiliaryModelCtor: RealAuxiliaryModelCtor
}> {
  const rootReq = createRequire(import.meta.url)
  const dshPkg = rootReq.resolve('@deepseek-ai/dsh/package.json')
  const basePkg = createRequire(dshPkg).resolve('@deepseek-ai/dsh-base/package.json')
  const baseReq = createRequire(basePkg)
  const cordisMod = (await import(baseReq.resolve('@deepseek-ai/cordis'))) as { Context: CordisContextCtor }
  const auxMod = (await import(baseReq.resolve('@deepseek-ai/dsh-auxiliary-model'))) as {
    AuxiliaryModel: RealAuxiliaryModelCtor
  }
  return { ContextCtor: cordisMod.Context, AuxiliaryModelCtor: auxMod.AuxiliaryModel }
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

function makeTestUser(id: string, username = id): UserRecord {
  const now = new Date().toISOString()
  return {
    id,
    username,
    email: null,
    displayName: username,
    role: 'user',
    status: 'active',
    sandboxRoot: `/tmp/${id}`,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: now,
  }
}

function runSandboxTunnelExec(
  port: number,
  userId: string,
  argv: string[],
): Promise<{ statusLine: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const specB64 = Buffer.from(
      JSON.stringify({ userId, username: userId, argv, mode: 'read-only', allowNetwork: false }),
      'utf8',
    ).toString('base64')
    const authHeaders = buildServiceAuthHeaders()
    let headerText = ''
    let gotHeaders = false

    sock.once('connect', () => {
      let req =
        `GET /internal/sandbox/stream HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Connection: Upgrade\r\n` +
        `Upgrade: dsh-sandbox\r\n` +
        `x-dsh-sandbox-spec: ${specB64}\r\n`
      for (const [k, v] of Object.entries(authHeaders)) {
        req += `${k}: ${v}\r\n`
      }
      req += '\r\n'
      sock.write(req)
    })

    sock.on('data', (chunk: Buffer) => {
      if (!gotHeaders) {
        headerText += chunk.toString('utf8')
        if (headerText.includes('\r\n\r\n')) {
          gotHeaders = true
        }
      }
    })
    sock.once('end', () => resolve({ statusLine: headerText.split('\r\n')[0] ?? '' }))
    sock.once('error', reject)
  })
}

describe('Block 1 Data-Plane Dynamic Controls & Round-1 C5 Regressions', () => {
  let tmpDir: string
  let pool: ReturnType<typeof createPgPool>
  let store: DshServerStore
  let storageRepo: PgStorageRepository
  let attachmentRepo: PgAttachmentRepository
  let quotaManager: QuotaConcurrencyManager
  let runtime: PreparedDshRuntime
  let adminUser: UserWithQuota
  let regularUser: UserWithQuota
  let regularQuota: UserQuota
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
    storageRepo = new PgStorageRepository(pool)
    attachmentRepo = new PgAttachmentRepository(pool)
    quotaManager = new QuotaConcurrencyManager(store)
    runtime = await prepareDshRuntimeOnce({
      dshHome: path.join(tmpDir, 'dsh-home'),
      trustedHosts: ['127.0.0.1', 'localhost'],
    })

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
    regularQuota = regularUser.quota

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

  it('1. Sandbox Runner hot-updates limits, validates bounds (400 on invalid), and decays queueWaitP95Ms over sliding window (P1-1 / P2-1)', async () => {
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
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      queueWaitWindowMs: 250,
    })

    try {
      // Unauthenticated POST /internal/limits -> 401
      const unauth = await fetch(`http://127.0.0.1:${port}/internal/limits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxConcurrentGlobal: 6 }),
      })
      expect(unauth.status).toBe(401)

      // P2-1: Invalid / empty / out-of-range POST /internal/limits -> 400
      for (const badBody of [{}, { maxConcurrentGlobal: 0 }, { maxConcurrentGlobal: 999 }, { maxConcurrentPerUser: 'abc' }]) {
        const badRes = await fetch(`http://127.0.0.1:${port}/internal/limits`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify(badBody),
        })
        expect(badRes.status).toBe(400)
      }

      // P1-1 C5 Regression: Force two concurrent execs with maxConcurrentGlobal=1 so 2nd waits >= 120ms,
      // then verify queueWaitP95Ms > 0 immediately and decays back to 0 after sliding window (250ms)!
      const [e1, e2] = await Promise.all([
        runSandboxTunnelExec(port, 'u_decay', ['bash', '-lc', 'sleep 0.18']),
        runSandboxTunnelExec(port, 'u_decay2', ['bash', '-lc', 'true']),
      ])
      expect(e1.statusLine).toContain('101')
      expect(e2.statusLine).toContain('101')

      const hImmediate = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        queueWaitP95Ms: number
      }
      expect(hImmediate.queueWaitP95Ms).toBeGreaterThanOrEqual(80)

      await new Promise((r) => setTimeout(r, 320))
      const hDecayed = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        queueWaitP95Ms: number
      }
      expect(hDecayed.queueWaitP95Ms).toBe(0)

      // C5 Regression (caught on LA 8C16G HumanEval+): 24 KB bash script header MUST NOT fail with HTTP 431
      const largeScript = `# ${'x'.repeat(24 * 1024)}\ntrue`
      const eLarge = await runSandboxTunnelExec(port, 'u_large_hdr', ['bash', '-lc', largeScript])
      expect(eLarge.statusLine).toContain('101')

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

      // Redis Pub/Sub `set_sandbox_limits` hot-updates limits and pushes heartbeat metadata
      await new Promise((r) => setTimeout(r, 100))
      await bus.publishControl({
        type: 'set_sandbox_limits',
        sandboxNodeId: nodeId,
        maxConcurrentGlobal: 10,
        maxConcurrentPerUser: 4,
        reason: 'worker_idle_yield',
      })

      let observedMax = 0
      const deadline = Date.now() + 2_500
      while (Date.now() < deadline) {
        const hb = await bus.getNode(nodeId)
        const meta = hb?.metadata as { limits?: { maxConcurrentGlobal?: number } } | undefined
        if (meta?.limits?.maxConcurrentGlobal === 10) {
          observedMax = meta.limits.maxConcurrentGlobal
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(observedMax).toBe(10)
    } finally {
      await sbx.close()
      await bus.removeNode(nodeId)
      await bus.close()
    }
  })

  it('2. UserHostManager enforces strict boot semaphore peak (P0-2), TOCTOU-safe & NaN-safe softRebalanceIdle (P0-4), non-destructive drainAll (P0-3), and 400 validation (P2-1)', async () => {
    const { ContextCtor } = await loadRealCordisAndAux()
    const bus = new RedisClusterBus(REDIS_URL)

    // Probe 1A & 1B (P0-2 C5 Regression): verify boot semaphore NEVER exceeds maxConcurrentBoots
    let inFlightBoots = 0
    let peakBoots = 0
    const turnControllers = new Map<string, { setTurns: (n: number) => void; setWs: (n: number) => void; setLastAct: (ts: number) => void }>()
    const disposedEvents: Array<{ userId: string; turnsAtDispose: number; at: number }> = []
    let deleteRouteHook: ((uid: string) => void) | null = null

    const origDeleteRoute = bus.deleteUserRoute.bind(bus)
    bus.deleteUserRoute = async (uid: string) => {
      deleteRouteHook?.(uid)
      await new Promise((r) => setTimeout(r, 25))
      await origDeleteRoute(uid)
    }

    const mgr = new UserHostManager({
      nodeId: 'worker-b1-test',
      port: 3999,
      trustedHosts: ['127.0.0.1'],
      usersRoot: path.join(tmpDir, 'users'),
      runtime,
      pool,
      store,
      storageRepo,
      attachmentRepo,
      quotaManager,
      bus,
      idleTtlMs: 600_000,
      createUserHostImpl: async (user) => {
        inFlightBoots++
        if (inFlightBoots > peakBoots) peakBoots = inFlightBoots
        await new Promise((r) => setTimeout(r, 40))
        inFlightBoots--

        const hostCtx = new ContextCtor()
        const webServer = new ScopedWebServer(hostCtx, { host: '127.0.0.1', port: 3999 })
        const persistence = new TenantPgSessionPersistenceService(hostCtx, pool, user.id, 'worker-b1-test')
        let turns = 0
        let wsCount = 0
        let inFlightHttp = 0
        let lastAct = Date.now()
        turnControllers.set(user.id, {
          setTurns: (n) => {
            turns = n
          },
          setWs: (n) => {
            wsCount = n
          },
          setLastAct: (ts) => {
            lastAct = ts
          },
        })
        const inst: UserHostInstance = {
          userId: user.id,
          username: user.username,
          role: user.role,
          ctx: hostCtx,
          webServer,
          persistence,
          getUserPeer: () => null,
          updateQuota: () => {},
          createdAt: lastAct,
          get lastActivityAt() {
            return lastAct
          },
          set lastActivityAt(v: number) {
            lastAct = v
          },
          get activeTurns() {
            return turns
          },
          get inFlightHttpRequests() {
            return inFlightHttp
          },
          beginHttpRequest: () => {
            inFlightHttp++
            lastAct = Date.now()
            let released = false
            return () => {
              if (released) return
              released = true
              inFlightHttp = Math.max(0, inFlightHttp - 1)
              lastAct = Date.now()
            }
          },
          getWsCount: () => wsCount,
          dispose: async () => {
            disposedEvents.push({ userId: user.id, turnsAtDispose: turns, at: Date.now() })
            await webServer.closeAllUpgradedSockets()
            await persistence.flushAndReleaseAll()
          },
        }
        return inst
      },
    })

    try {
      // P0-2 Probe 1A: maxConcurrentBoots = 1 with 5 concurrent cold boots -> peak MUST be 1
      expect(mgr.setMaxConcurrentBoots(1)).toBe(1)
      peakBoots = 0
      await Promise.all([1, 2, 3, 4, 5].map((i) => mgr.acquire(makeTestUser(`u-boot-a-${i}`), regularQuota)))
      expect(peakBoots).toBe(1)

      // P0-2 Probe 1B: start 6 concurrent boots at max=1, raise dynamically to 2 mid-flight -> peak MUST be <= 2
      peakBoots = 0
      const batchB = Promise.all([1, 2, 3, 4, 5, 6].map((i) => mgr.acquire(makeTestUser(`u-boot-b-${i}`), regularQuota)))
      await new Promise((r) => setTimeout(r, 15))
      expect(mgr.setMaxConcurrentBoots(2)).toBe(2)
      await batchB
      expect(peakBoots).toBe(2)

      // Clean up boot-test users before rebalance probes
      for (const id of [1, 2, 3, 4, 5].map((i) => `u-boot-a-${i}`).concat([1, 2, 3, 4, 5, 6].map((i) => `u-boot-b-${i}`))) {
        await mgr.evict(id, false)
      }
      disposedEvents.length = 0

      // P0-4 Probe 2B: NaN / negative / 0 maxUsers MUST NOT evict anything
      const now = Date.now()
      await mgr.acquire(makeTestUser('u-active'), regularQuota)
      await mgr.acquire(makeTestUser('u-idle-old'), regularQuota)
      await mgr.acquire(makeTestUser('u-idle-ws'), regularQuota)
      await mgr.acquire(makeTestUser('u-hot-recent'), regularQuota)
      await mgr.acquire(makeTestUser('u-inflight-rpc'), regularQuota)
      turnControllers.get('u-active')?.setTurns(2)
      turnControllers.get('u-active')?.setWs(1)
      turnControllers.get('u-idle-old')?.setLastAct(now - 30_000)
      turnControllers.get('u-idle-ws')?.setWs(1)
      turnControllers.get('u-idle-ws')?.setLastAct(now - 30_000)
      // L-6: u-hot-recent just finished session/create 1s ago (ws=0, turns=0, < 15s grace)
      turnControllers.get('u-hot-recent')?.setLastAct(now - 1_000)
      // L-6 / P2-3: acquire an in-flight HTTP lease via beginHttpRequest() & verify double-release idempotency
      const inflightHost = mgr.getIfLoaded('u-inflight-rpc')
      expect(inflightHost?.beginHttpRequest).toBeTypeOf('function')
      const releaseInflightA = inflightHost!.beginHttpRequest!()
      const releaseInflightB = inflightHost!.beginHttpRequest!()
      expect(inflightHost!.inFlightHttpRequests).toBe(2)
      releaseInflightB()
      releaseInflightB() // double-release must be an idempotent no-op
      expect(inflightHost!.inFlightHttpRequests).toBe(1)
      // Age timestamp past idleTtlMs (600s) to prove inFlightHttpRequests alone protects host from reapIdleHosts() too!
      turnControllers.get('u-inflight-rpc')?.setLastAct(now - 700_000)

      expect(await mgr.softRebalanceIdle(Number.NaN, 'nan_probe')).toEqual([])
      expect(await mgr.softRebalanceIdle(0, 'zero_probe')).toEqual([])
      expect(mgr.getStats().activeUsers).toBe(5)

      await mgr.reapIdleHosts()
      expect(mgr.getIfLoaded('u-inflight-rpc')).toBeDefined()

      // P0-4 Probe 2A (TOCTOU) + L-5 + L-6 C1/C5 Regression:
      // - u-idle-old (wsCount=0, activeTurns=0, inFlightHttpRequests=0, idle=30s >= 15s) IS evicted
      // - u-idle-ws (wsCount=1) MUST NOT be evicted (L-5)
      // - u-hot-recent (idle=1s < 15s grace) MUST NOT be evicted (L-6)
      // - u-inflight-rpc (inFlightHttpRequests=1) MUST NOT be evicted (L-6)
      // - u-active (activeTurns=2) MUST NOT be evicted
      deleteRouteHook = (uid) => {
        turnControllers.get(uid)?.setTurns(1)
      }
      const evicted = await mgr.softRebalanceIdle(5, 'scale_out_rebalance')
      deleteRouteHook = null

      expect(evicted).toEqual(['u-idle-old'])
      expect(disposedEvents.map((e) => e.userId)).toEqual(['u-idle-old'])
      expect(disposedEvents.every((e) => e.turnsAtDispose === 0)).toBe(true)
      expect(mgr.getIfLoaded('u-idle-ws')).toBeDefined()
      expect(mgr.getIfLoaded('u-hot-recent')).toBeDefined()
      expect(mgr.getIfLoaded('u-inflight-rpc')).toBeDefined()
      expect(mgr.getIfLoaded('u-active')).toBeDefined()
      releaseInflightA()
      expect(inflightHost!.inFlightHttpRequests).toBe(0)
      await mgr.evict('u-idle-ws', false)
      await mgr.evict('u-hot-recent', false)
      await mgr.evict('u-inflight-rpc', false)

      // Verify internal HTTP routes `/internal/boot-limit` & `/internal/rebalance-idle` including P2-1 400 checks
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
        for (const bad of [{}, { maxConcurrentBoots: 0 }, { maxConcurrentBoots: 99 }, { maxConcurrentBoots: 'bad' }]) {
          const r = await fetch(`http://127.0.0.1:${routePort}/internal/boot-limit`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
            body: JSON.stringify(bad),
          })
          expect(r.status).toBe(400)
        }
        const badRebal = await fetch(`http://127.0.0.1:${routePort}/internal/rebalance-idle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify({ maxUsers: 'abc' }),
        })
        expect(badRebal.status).toBe(400)

        const bootRes = await fetch(`http://127.0.0.1:${routePort}/internal/boot-limit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify({ maxConcurrentBoots: 3 }),
        })
        expect(bootRes.status).toBe(200)
        expect(((await bootRes.json()) as { maxConcurrentBoots: number }).maxConcurrentBoots).toBe(3)

        await mgr.acquire(makeTestUser('u-idle-http'), regularQuota)
        turnControllers.get('u-idle-http')?.setLastAct(Date.now() - 25_000)
        const rebalRes = await fetch(`http://127.0.0.1:${routePort}/internal/rebalance-idle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...buildServiceAuthHeaders() },
          body: JSON.stringify({ maxUsers: 2, reason: 'http_test' }),
        })
        expect(rebalRes.status).toBe(200)
        expect(((await rebalRes.json()) as { evictedUserIds: string[] }).evictedUserIds).toEqual(['u-idle-http'])
        expect(mgr.getIfLoaded('u-active')).toBeDefined()
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
      }

      // P0-3 + P2-3: Two-phase drainAll(timeoutMs, forceAfterTimeout=false) evicts idle hosts with WS grace,
      // is single-flight, and NEVER kills hosts with activeTurns > 0 OR inFlightHttpRequests > 0!
      disposedEvents.length = 0
      const t0 = Date.now()
      await mgr.acquire(makeTestUser('u-zero-ws'), regularQuota)
      await mgr.acquire(makeTestUser('u-idle-with-ws'), regularQuota)
      await mgr.acquire(makeTestUser('u-inflight-drain'), regularQuota)
      turnControllers.get('u-idle-with-ws')?.setWs(2)
      const releaseDrainHttp = mgr.getIfLoaded('u-inflight-drain')!.beginHttpRequest!()

      await Promise.all([mgr.drainAll(1_000, false), mgr.drainAll(1_000, false)])
      const zeroEv = disposedEvents.find((e) => e.userId === 'u-zero-ws')
      const wsEv = disposedEvents.find((e) => e.userId === 'u-idle-with-ws')
      expect(zeroEv).toBeDefined()
      expect(wsEv).toBeDefined()
      expect((wsEv?.at ?? 0) - (zeroEv?.at ?? 0)).toBeGreaterThanOrEqual(200)
      expect(mgr.getIfLoaded('u-active')).toBeDefined()
      expect(mgr.getIfLoaded('u-inflight-drain')).toBeDefined()
      expect(disposedEvents.some((e) => e.userId === 'u-active')).toBe(false)
      expect(disposedEvents.some((e) => e.userId === 'u-inflight-drain')).toBe(false)
      expect(Date.now() - t0).toBeGreaterThanOrEqual(800)
      releaseDrainHttp()
    } finally {
      mgr.resume()
      turnControllers.get('u-active')?.setTurns(0)
      await mgr.close()
      await bus.close()
    }
  })

  it('3. Gateway enforces per-IP login/register 429 (Probe 9A), trailing-slash-proof 503 overload shedding (Probe 9B), and INV-5 bypasses', async () => {
    const stubWorkerPort = await freePort()
    const gwPort = await freePort()
    const stubWorkerId = `worker-b1-stub-${crypto.randomBytes(3).toString('hex')}`
    const gwNodeId = `gw-b1-${crypto.randomBytes(3).toString('hex')}`

    let upstreamConnections = 0
    const workerSockets = new Set<net.Socket>()
    const stubWorker = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    stubWorker.on('connection', (sock) => {
      upstreamConnections++
      workerSockets.add(sock)
      sock.once('close', () => workerSockets.delete(sock))
    })
    await new Promise<void>((resolve) => stubWorker.listen(stubWorkerPort, '127.0.0.1', () => resolve()))

    const stubCpPort = await freePort()
    const cpSockets = new Set<net.Socket>()
    const stubCp = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, cpPath: req.url }))
    })
    stubCp.on('connection', (sock) => {
      cpSockets.add(sock)
      sock.once('close', () => cpSockets.delete(sock))
    })
    await new Promise<void>((resolve) => stubCp.listen(stubCpPort, '127.0.0.1', () => resolve()))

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

    const gw = await startGatewayServer({
      nodeId: gwNodeId,
      host: '127.0.0.1',
      port: gwPort,
      advertiseUrl: `http://127.0.0.1:${gwPort}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      controlPlaneUrl: `http://127.0.0.1:${stubCpPort}`,
      fallbackWorkers: [`http://127.0.0.1:${stubWorkerPort}`],
      loginBurstLimit: 2,
      loginGlobalBurstLimit: 10,
      loginBurstWindowMs: 5_000,
      overloadElP99Ms: 200,
    })

    try {
      await publishWorkerState(10)

      // Batch 2 (Keep-Alive pooling): 6 sequential client requests with `Connection: close` MUST NOT
      // tear down upstream Worker TCP sockets — Gateway must strip hop-by-hop headers & reuse pooled sockets!
      const connsBefore = upstreamConnections
      for (let i = 0; i < 6; i++) {
        const r = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: gwPort,
              path: '/api/dsh-server/auth/me',
              method: 'GET',
              headers: {
                cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
                connection: 'close',
              },
              agent: false,
            },
            (res) => {
              res.resume()
              res.once('end', () => resolve(res.statusCode ?? 0))
            },
          )
          req.on('error', reject)
          req.end()
        })
        expect(r).toBe(200)
      }
      expect(upstreamConnections - connsBefore).toBeLessThanOrEqual(2)

      // P1-1 C5 Regression:
      // 1. Gateway server keepAliveTimeout MUST strictly exceed Caddy 2 default (120s)
      expect(gw.server.keepAliveTimeout).toBeGreaterThan(120_000)
      expect(gw.server.headersTimeout).toBeGreaterThan(gw.server.keepAliveTimeout)

      // 2. Idempotent GET FIN-in-flight (`socket.end()` right as Gateway writes on reused socket)
      //    MUST recover on the SAME healthy upstream (200) with ZERO spurious failover!
      const healthBeforeFin = (await (await fetch(`http://127.0.0.1:${gwPort}/health`)).json()) as {
        totalFailovers: number
      }
      for (const s of workerSockets) s.end()
      const getRecovered = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/me`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(getRecovered.status).toBe(200)
      const healthAfterFin = (await (await fetch(`http://127.0.0.1:${gwPort}/health`)).json()) as {
        totalFailovers: number
      }
      expect(healthAfterFin.totalFailovers).toBe(healthBeforeFin.totalFailovers)

      // 3. Control Plane GET FIN-in-flight MUST recover with 200 (not 503!)
      expect((await fetch(`http://127.0.0.1:${gwPort}/api/ops/probe`)).status).toBe(200)
      for (const s of cpSockets) s.end()
      const cpRecovered = await fetch(`http://127.0.0.1:${gwPort}/api/ops/probe`)
      expect(cpRecovered.status).toBe(200)

      // 4. Non-idempotent POST after an idle upstream socket receives FIN evicts the closed socket cleanly
      //    and dials a fresh socket (200) without violating RFC 9112 post-connect replay prohibition!
      for (const s of workerSockets) s.end()
      await new Promise((r) => setTimeout(r, 30))
      const postFresh = await fetch(`http://127.0.0.1:${gwPort}/api/session/prompt`, {
        method: 'POST',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ test: 'post-after-idle-fin' }),
      })
      expect(postFresh.status).toBe(200)

      // Probe 9A (P1-4 C5 Regression): IP A exhausts per-IP quota (200, 200, 429),
      // while innocent IP B MUST STILL get 200! Also verify /register is covered.
      const a1 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.1' },
        body: '{}',
      })
      const a2 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.1' },
        body: '{}',
      })
      const a3 = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.1' },
        body: '{}',
      })
      const innocentB = await fetch(`http://127.0.0.1:${gwPort}/api/dsh-server/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.99' },
        body: '{}',
      })
      expect(a1.status).toBe(200)
      expect(a2.status).toBe(200)
      expect(a3.status).toBe(429)
      expect(a3.headers.get('retry-after')).toBe('2')
      expect(((await a3.json()) as { code?: string }).code).toBe('GATEWAY_LOGIN_RATE_LIMITED')
      expect(innocentB.status).toBe(200)

      // (b) Global Worker overload load shedding (INV-5) + Probe 9B trailing slash & /api/subagents/prompt
      const allWorkers = await bus.listLiveNodes('worker')
      for (const w of allWorkers) {
        await bus.publishHeartbeat({ ...w, eventLoopP99Ms: 320 }, 20)
      }
      await publishWorkerState(320)
      await new Promise((r) => setTimeout(r, 1_100))

      for (const shedPath of [
        '/api/session/create',
        '/api/session/create/',
        '/api/session/prompt',
        '/api/subagents/prompt',
      ]) {
        const res = await fetch(`http://127.0.0.1:${gwPort}${shedPath}`, {
          method: 'POST',
          headers: {
            cookie: `dsh_session=${encodeURIComponent(regularToken)}`,
            'content-type': 'application/json',
          },
          body: '{}',
        })
        expect(res.status).toBe(503)
        expect(res.headers.get('retry-after')).toBe('5')
        expect(((await res.json()) as { code?: string }).code).toBe('CLUSTER_OVERLOADED')
      }

      // INV-5 bypass checks: /health, /logout, and Admin requests MUST NOT be shed!
      expect((await fetch(`http://127.0.0.1:${gwPort}/health`)).status).toBe(200)
      const adminCreate = await fetch(`http://127.0.0.1:${gwPort}/api/session/create/`, {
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
        headers: { cookie: `dsh_session=${encodeURIComponent(regularToken)}` },
      })
      expect(logoutRes.status).toBe(200)
    } finally {
      await gw.close()
      await bus.removeNode(stubWorkerId)
      await bus.removeNode(gwNodeId)
      await bus.close()
      await new Promise<void>((resolve) => stubWorker.close(() => resolve()))
      await new Promise<void>((resolve) => stubCp.close(() => resolve()))
    }
  })

  it('4. Bench Mode (DSH_MOCK_LLM_URL) isolates real AuxiliaryModel.select() AND hard-blocks external llm/stream calls (P0-1 / INV-6)', async () => {
    const { ContextCtor, AuxiliaryModelCtor } = await loadRealCordisAndAux()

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

    // Boot a REAL Cordis Context with REAL `@deepseek-ai/dsh-auxiliary-model` (default candidates = deepseek-account + deepseek-official!)
    const ctx = new ContextCtor()
    const llmService = {
      isModelInCatalog: async (provider: string, model: string) =>
        (provider === 'deepseek-official' && model === 'deepseek-flash') ||
        (provider === 'openai-compatible' && model === 'tbench-replay-v1'),
      listModels: async (provider: string) => {
        if (provider === 'deepseek-official') return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }]
        if (provider === 'openai-compatible') return [{ id: 'tbench-replay-v1', name: 'Mock Replay' }]
        return []
      },
    }
    const modelController = {
      catalog: async () => ({
        default: { provider: 'deepseek-official', model: 'deepseek-chat' },
        auxiliaryAutomatic: 'primary' as const,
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
    ctx.provide('llm', llmService)
    ctx.provide('modelController', modelController)
    ctx.plugin(AuxiliaryModelCtor)
    installLlmByokBridge(ctx, store, quotaManager, {
      defaultUserContext: { user: regularUser, quota: regularQuota },
    })
    const auxDeadline = Date.now() + 2_000
    while (!ctx.get('auxiliaryModel') && Date.now() < auxDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(ctx.get('auxiliaryModel')).toBeDefined()

    const slot = AuxiliaryModelCtor.bindSlot(ctx, {
      id: 'session-title',
      label: 'Session Title',
      defaultModel: 'auxiliary',
      defaultEffort: 'lowest',
    })

    const prevMockUrl = process.env.DSH_MOCK_LLM_URL
    const prevMockModel = process.env.DSH_MOCK_LLM_MODEL
    try {
      // (a) Production mode (DSH_MOCK_LLM_URL unset): real AuxiliaryModel resolves deepseek-official/deepseek-flash,
      //     and modelController.catalog() safely preserves string 'primary' without crashing.
      delete process.env.DSH_MOCK_LLM_URL
      delete process.env.DSH_MOCK_LLM_MODEL
      const prodSel = await runWithUserContext({ user: regularUser, quota: regularQuota }, () =>
        slot.resolve({ provider: 'openai-compatible', model: 'tbench-replay-v1' }),
      )
      expect(prodSel.route).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash' })

      const prodCat = await runWithUserContext({ user: regularUser, quota: regularQuota }, () =>
        modelController.catalog(),
      )
      expect(prodCat.auxiliaryAutomatic).toBe('primary')

      // (b) Bench Mode (DSH_MOCK_LLM_URL set): Probe 3 C5 Regression!
      //     1. Real AuxiliaryModel.select() MUST resolve to openai-compatible/tbench-replay-v1 (0% leak to deepseek-official)
      //     2. modelController.catalog().auxiliaryAutomatic MUST also resolve to openai-compatible/tbench-replay-v1
      //     3. llm/stream hard circuit breaker MUST reject any direct deepseek-official call (even as admin!) before hitting next()
      process.env.DSH_MOCK_LLM_URL = 'http://mock-llm:4900/v1'
      process.env.DSH_MOCK_LLM_MODEL = 'tbench-replay-v1'

      const benchSel = await runWithUserContext({ user: regularUser, quota: regularQuota }, () =>
        slot.resolve({ provider: 'openai-compatible', model: 'tbench-replay-v1' }),
      )
      expect(benchSel.route).toEqual({ provider: 'openai-compatible', model: 'tbench-replay-v1' })

      const benchCat = await runWithUserContext({ user: regularUser, quota: regularQuota }, () =>
        modelController.catalog(),
      )
      expect(benchCat.auxiliaryAutomatic).toEqual({ provider: 'openai-compatible', model: 'tbench-replay-v1' })

      // Capture the registered `llm/stream` listener directly through Cordis event dispatch
      let upstreamCalled = false
      const fakeUpstream = () =>
        (async function* () {
          upstreamCalled = true
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
        })()

      // Invoke `llm/stream` for forbidden external provider as admin -> MUST be blocked before calling upstream!
      const blockedIter = ctx.waterfall(
        'llm/stream',
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        fakeUpstream,
      ) as AsyncIterable<{ type?: string; reason?: { kind?: string; failure?: { code?: string } } }>
      const blockedChunks: Array<{ type?: string; reason?: { kind?: string; failure?: { code?: string } } }> = []
      await runWithUserContext({ user: adminUser, quota: regularQuota }, async () => {
        for await (const ch of blockedIter) blockedChunks.push(ch)
      })
      expect(upstreamCalled).toBe(false)
      expect(blockedChunks[0]?.reason?.kind).toBe('error')
      expect(blockedChunks[0]?.reason?.failure?.code).toBe('FORBIDDEN')

      // Invoke `llm/stream` for allowed openai-compatible mock provider -> MUST reach upstream!
      const allowedIter = ctx.waterfall(
        'llm/stream',
        { provider: 'openai-compatible', model: 'tbench-replay-v1' },
        fakeUpstream,
      ) as AsyncIterable<{ type?: string }>
      const allowedChunks: Array<{ type?: string }> = []
      await runWithUserContext({ user: regularUser, quota: regularQuota }, async () => {
        for await (const ch of allowedIter) allowedChunks.push(ch)
      })
      expect(upstreamCalled).toBe(true)
      expect(allowedChunks.some((c) => c.type === 'text-delta')).toBe(true)
    } finally {
      if (prevMockUrl === undefined) delete process.env.DSH_MOCK_LLM_URL
      else process.env.DSH_MOCK_LLM_URL = prevMockUrl
      if (prevMockModel === undefined) delete process.env.DSH_MOCK_LLM_MODEL
      else process.env.DSH_MOCK_LLM_MODEL = prevMockModel
      await ctx.fiber?.dispose?.().catch(() => {})
    }
  })
})
