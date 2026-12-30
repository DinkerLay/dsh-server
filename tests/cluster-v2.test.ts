import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildInternalUserHeaders,
  getInternalSecret,
  RedisClusterBus,
} from '@dsh-server/cluster-core'
import {
  createPgPool,
  DshServerStore,
  PgAttachmentRepository,
  PgSessionLogStore,
  PgStorageRepository,
  runMigrations,
} from '@dsh-server/storage-pg'
import { testProviderKeyConnectivity } from '@dsh-server/server-plugin'
import { startSandboxRunnerServer } from '../apps/sandbox-runner/dist/index.js'
import {
  CordisContext,
  DSH_LAUNCH_ENVIRONMENT_KEY,
  isNativeSandboxProxyAvailable,
  SessionAlreadyOwnedError,
  startWorkerServer,
  TenantPgSessionPersistenceService,
  type LaunchEnvironmentSnapshot,
} from '../apps/worker/dist/index.js'
import { startGatewayServer } from '../apps/gateway/dist/index.js'
import { startControlPlaneServer } from '../apps/control-plane/dist/index.js'

const PG_ADMIN_URL = 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/postgres'
const TEST_DB = 'dsh_cluster_v2_test'
const TEST_DB_URL = `postgres://dsh:dsh_dev_password@127.0.0.1:5432/${TEST_DB}`
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'sql/migrations')

async function callDshRpc(
  baseUrl: string,
  cookie: string,
  method: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: { type?: string; result?: { ok: boolean; value?: unknown; error?: { code?: string; message?: string } } } }> {
  const res = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    }),
  })
  const text = await res.text()
  let body: { type?: string; result?: { ok: boolean; value?: unknown; error?: { code?: string; message?: string } } } = {}
  try {
    body = JSON.parse(text)
  } catch {
    body = { result: { ok: false, error: { code: 'NON_JSON', message: text } } }
  }
  return { status: res.status, body }
}

/** Open a real WebSocket to `/api/remote.mux` and collect decoded server JSON frames. */
async function openMuxStreamAndAwaitItem(
  wsUrl: string,
  openMsg: { streamId: string; endpoint: string; payload: unknown },
  timeoutMs = 10_000,
): Promise<{ ws: WebSocket; firstItem: { type: string; streamId: string; value?: unknown; error?: unknown } }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // ignore
      }
      reject(new Error(`Timed out waiting for mux item on ${openMsg.endpoint}`))
    }, timeoutMs)

    ws.addEventListener('error', (ev) => {
      clearTimeout(timer)
      reject(new Error(`WebSocket error on ${wsUrl}: ${String((ev as { message?: string }).message ?? 'error')}`))
    })
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'open', ...openMsg }))
    })
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; streamId: string; value?: unknown; error?: unknown }
        if (msg.streamId === openMsg.streamId && (msg.type === 'item' || msg.type === 'error')) {
          clearTimeout(timer)
          resolve({ ws, firstItem: msg })
        }
      } catch {
        // wait for JSON frame
      }
    })
  })
}

async function runSpawnedCmd(
  argv: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end()
  })
}

describe('DSH Server v2 Distributed Multi-Container Architecture', () => {
  let tmpRoot = ''
  let usersRoot = ''

  beforeAll(async () => {
    const adminPool = createPgPool({ connectionString: PG_ADMIN_URL, max: 2 })
    try {
      await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [TEST_DB])
      await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`)
      await adminPool.query(`CREATE DATABASE ${TEST_DB}`)
    } finally {
      await adminPool.end()
    }
    const pool = createPgPool({ connectionString: TEST_DB_URL, max: 4 })
    try {
      await runMigrations(pool, MIGRATIONS_DIR)
    } finally {
      await pool.end()
    }

    // Clear stale test keys from local dev Redis so every run starts deterministically
    const bus = new RedisClusterBus(REDIS_URL)
    try {
      const keys = await bus.redis.keys('dsh:*')
      if (keys.length > 0) await bus.redis.del(...keys)
    } finally {
      await bus.close()
    }

    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-v2-test-'))
    usersRoot = path.join(tmpRoot, 'users')
    await fs.mkdir(usersRoot, { recursive: true })
  }, 30_000)

  afterAll(async () => {
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    const adminPool = createPgPool({ connectionString: PG_ADMIN_URL, max: 2 })
    try {
      await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [TEST_DB])
      await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`)
    } finally {
      await adminPool.end()
    }
  }, 20_000)

  it('closes BYOK SSRF bypass and enforces fail-fast internal secret validation in production', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevInternal = process.env.DSH_INTERNAL_SECRET
    const prevEnc = process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
    const prevAllowPriv = process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    try {
      // 1. Production mode MUST fail fast when internal secret is unset or < 16 chars
      process.env.NODE_ENV = 'production'
      delete process.env.DSH_INTERNAL_SECRET
      delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
      expect(() => getInternalSecret()).toThrow(/DSH_INTERNAL_SECRET/)

      process.env.DSH_INTERNAL_SECRET = 'short'
      expect(() => getInternalSecret()).toThrow(/at least 16/)

      process.env.DSH_INTERNAL_SECRET = 'super-strong-prod-secret-32-chars'
      expect(getInternalSecret()).toBe('super-strong-prod-secret-32-chars')

      // 2. BYOK connectivity test MUST block loopback, metadata & RFC1918 SSRF targets
      delete process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
      for (const badUrl of [
        'http://127.0.0.1:8080/v1',
        'http://169.254.169.254/latest/meta-data',
        'http://10.0.0.5/v1',
      ]) {
        const res = await testProviderKeyConnectivity({
          provider: 'openai-compatible',
          apiKey: 'sk-test-1234',
          baseUrl: badUrl,
        })
        expect(res.ok).toBe(false)
        expect(res.error?.toLowerCase()).toMatch(/ssrf|private|reserved|loopback|blocked|禁止|内网|保留|元数据|localhost/)
      }
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv
      else delete process.env.NODE_ENV
      if (prevInternal !== undefined) process.env.DSH_INTERNAL_SECRET = prevInternal
      else delete process.env.DSH_INTERNAL_SECRET
      if (prevEnc !== undefined) process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = prevEnc
      else delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
      if (prevAllowPriv !== undefined) process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS = prevAllowPriv
      else delete process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    }
  })

  it('enforces closed-loop owner_fence state machine (local double-open, live-owner guard, dead-owner takeover, fence-checked renewLeases), PG FTS/CJK, storage-pg & attachments-pg', async () => {
    const pool = createPgPool({ connectionString: TEST_DB_URL, max: 8 })
    try {
      const userStore = new DshServerStore(pool, usersRoot)
      const uAlice = await userStore.createUser({ username: 'fence_alice', password: 'password123', displayName: 'Alice', role: 'user' })
      const uBob = await userStore.createUser({ username: 'fence_bob', password: 'password123', displayName: 'Bob', role: 'user' })

      const storeW1 = new PgSessionLogStore(pool, { nodeId: 'worker-1' })
      const storeW2 = new PgSessionLogStore(pool, { nodeId: 'worker-2' })

      // 1. Worker-1 creates session (fence=1) and appends event 0
      const created = await storeW1.createSession(
        { id: 'sess-fence-1', version: 4, cwd: '/ws/alice', createdAt: Date.now() },
        { userId: uAlice.id },
      )
      expect(created.ownerFence).toBe(1)
      await storeW1.appendEvents('sess-fence-1', [
        { seq: 0, type: 'prompt', timestamp: Date.now(), text: '你好分布式集群架构测试' },
      ])

      // 2. Same-worker double-open MUST fail with SESSION_ALREADY_OWNED
      await expect(storeW1.acquireFence('sess-fence-1')).rejects.toMatchObject({ code: 'SESSION_ALREADY_OWNED' })

      // 3. Non-force acquire by Worker-2 while Worker-1 lease is active MUST fail!
      await expect(storeW2.acquireFence('sess-fence-1', { forceTakeover: false })).rejects.toMatchObject({
        code: 'SESSION_ALREADY_OWNED',
      })

      // 4. TenantPgSessionPersistenceService.open('write') respects cluster liveness:
      //    refuses takeover when Worker-1 is alive, succeeds when Worker-1 is dead!
      const ctx2 = new CordisContext()
      let worker1Alive = true
      const svcW2 = new TenantPgSessionPersistenceService(ctx2, pool, uAlice.id, 'worker-2', {
        isNodeAlive: async (nid) => (nid === 'worker-1' ? worker1Alive : false),
      })
      await expect(svcW2.open('sess-fence-1' as never, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)

      worker1Alive = false
      const takeoverHandle = await svcW2.open('sess-fence-1' as never, 'write')
      expect(svcW2.logStore.getHeldFence('sess-fence-1')).toBe(2)

      // 5. Zombie Worker-1 calls renewLeases() with stale fence=1 -> MUST renew 0 rows & evict local stale writer!
      const renewRes = await storeW1.renewLeases()
      expect(renewRes.renewed).toBe(0)
      expect(renewRes.lostSessionIds).toContain('sess-fence-1')
      expect(storeW1.isWriterHeld('sess-fence-1')).toBe(false)

      // 6. Zombie Worker-1 forced write with stale fence -> MUST BE REJECTED!
      await expect(
        storeW1.appendEvents('sess-fence-1', [
          { seq: 1, type: 'response', timestamp: Date.now(), text: 'zombie split-brain write' },
        ]),
      ).rejects.toMatchObject({ code: 'SESSION_OWNERSHIP_LOST' })

      // 7. Worker-2 writes cleanly with fence=2 and closes handle
      await takeoverHandle.append([
        { seq: 1, type: 'response', timestamp: Date.now(), text: 'Worker-2 正常接管写入成功' } as never,
      ])
      await takeoverHandle.close()
      await ctx2.fiber.dispose()

      // 8. PG CJK full-text search: Alice finds her session, Bob finds zero!
      const aliceHits = await storeW2.searchSessions({ userId: uAlice.id, query: '分布式集群' })
      const bobHits = await storeW2.searchSessions({ userId: uBob.id, query: '分布式集群' })
      expect(aliceHits.length).toBe(1)
      expect(aliceHits[0]!.sessionId).toBe('sess-fence-1')
      expect(bobHits.length).toBe(0)

      // 9. storage-pg (`storage_kv`) strict tenant isolation
      const kv = new PgStorageRepository(pool)
      await kv.putRecord(uAlice.id, 'workspace', 3, 'workspaces', 'ws_a', { path: '/alice/proj' })
      await kv.putRecord(uBob.id, 'workspace', 3, 'workspaces', 'ws_b', { path: '/bob/proj' })
      const aLoaded = await kv.loadUnit(uAlice.id, 'workspace', ['workspaces'])
      const bLoaded = await kv.loadUnit(uBob.id, 'workspace', ['workspaces'])
      expect(Object.keys(aLoaded.tables.workspaces!)).toEqual(['ws_a'])
      expect(Object.keys(bLoaded.tables.workspaces!)).toEqual(['ws_b'])

      // 10. attachments-pg strict tenant isolation
      const att = new PgAttachmentRepository(pool)
      const saved = await att.saveAttachment({
        tenantId: uAlice.id,
        kind: 'file',
        bytes: Buffer.from('secret-alice-bytes'),
        filename: 'report.txt',
      })
      const aRead = await att.readAttachment(uAlice.id, saved.attachmentId)
      const bRead = await att.readAttachment(uBob.id, saved.attachmentId)
      expect(aRead?.bytes.toString('utf8')).toBe('secret-alice-bytes')
      expect(bRead).toBeNull()
    } finally {
      await pool.end()
    }
  })

  it('enforces Gateway 413 body limit and NEVER replays non-idempotent POST on upstream 502 while retrying idempotent GET', async () => {
    let postHits = 0
    let badWorkerGetHits = 0
    let goodWorkerGetHits = 0

    const badWorker = http.createServer((req, res) => {
      req.resume()
      if (req.method === 'POST') {
        postHits++
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'simulated upstream 502' }))
        return
      }
      badWorkerGetHits++
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'simulated GET 502' }))
    })
    const goodWorker = http.createServer((req, res) => {
      req.resume()
      if (req.method === 'POST') {
        postHits++
      } else {
        goodWorkerGetHits++
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, from: 'good-worker' }))
    })

    await new Promise<void>((r) => badWorker.listen(3291, '127.0.0.1', () => r()))
    await new Promise<void>((r) => goodWorker.listen(3292, '127.0.0.1', () => r()))

    const bus = new RedisClusterBus(REDIS_URL)
    let gw: Awaited<ReturnType<typeof startGatewayServer>> | undefined
    try {
      const now = new Date().toISOString()
      const baseHb = {
        nodeRole: 'worker' as const,
        tenancyMode: 'multi' as const,
        tier: 'shared' as const,
        hostname: 'test',
        status: 'online' as const,
        cpuCores: 2,
        cpuPct: 1,
        load1m: 0.1,
        memTotalMb: 4096,
        memUsedMb: 512,
        memPct: 12,
        nodeRssMb: 64,
        eventLoopP99Ms: 1,
        activeWs: 0,
        activeAgents: 0,
        activeSandboxes: 0,
        sandboxQueued: 0,
        version: '2.0.0',
        startedAt: now,
        updatedAt: now,
      }
      // Make badWorker least-loaded so Gateway picks it FIRST
      await bus.publishHeartbeat({ ...baseHb, nodeId: 'mock-bad-w1', endpointUrl: 'http://127.0.0.1:3291', activeUsers: 0 }, 60)
      await bus.publishHeartbeat({ ...baseHb, nodeId: 'mock-good-w2', endpointUrl: 'http://127.0.0.1:3292', activeUsers: 10 }, 60)

      gw = await startGatewayServer({
        nodeId: 'gateway-retry-test',
        host: '127.0.0.1',
        port: 3290,
        advertiseUrl: 'http://127.0.0.1:3290',
        databaseUrl: TEST_DB_URL,
        redisUrl: REDIS_URL,
        maxBodyBytes: 32 * 1024, // 32 KiB cap
      })

      // 1. Oversized POST (> 32 KiB) MUST immediately fail with 413 Payload Too Large and 0 upstream hits
      const bigPayload = 'x'.repeat(64 * 1024)
      const res413 = await fetch('http://127.0.0.1:3290/api/mock/upload', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: bigPayload,
      })
      expect(res413.status).toBe(413)
      expect(postHits).toBe(0)

      // 2. Non-idempotent POST hitting 502 on mock-bad-w1 MUST NOT replay onto mock-good-w2!
      const resPost502 = await fetch('http://127.0.0.1:3290/api/mock/charge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: 100 }),
      })
      expect(resPost502.status).toBe(502)
      expect(postHits).toBe(1)

      // 3. Idempotent GET hitting 502 on mock-bad-w1 MUST transparently fail over to mock-good-w2!
      const resGetOk = await fetch('http://127.0.0.1:3290/api/mock/read')
      expect(resGetOk.status).toBe(200)
      expect(badWorkerGetHits).toBe(1)
      expect(goodWorkerGetHits).toBe(1)
    } finally {
      await gw?.close().catch(() => {})
      await bus.removeNode('mock-bad-w1').catch(() => {})
      await bus.removeNode('mock-good-w2').catch(() => {})
      await bus.close().catch(() => {})
      badWorker.close()
      goodWorker.close()
    }
  }, 30_000)

  it(
    'runs complete end-to-end cluster: anti-spoofing, cross-Gateway logout/password, real WS /api/remote.mux, real DSH RPC + 4 Seams + native C proxy -> Redis Sandbox Pool + live failover continuation',
    async () => {
      process.env.DSH_HOME = tmpRoot
      process.env.DSH_USERS_ROOT = usersRoot
      process.env.DATABASE_URL = TEST_DB_URL

      let sandbox1: Awaited<ReturnType<typeof startSandboxRunnerServer>> | undefined
      let sandbox2: Awaited<ReturnType<typeof startSandboxRunnerServer>> | undefined
      let worker1: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let worker2: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let gateway: Awaited<ReturnType<typeof startGatewayServer>> | undefined
      let cp: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined
      let worker1Closed = false
      let worker2Closed = false

      try {
        // Boot TWO independent Sandbox Runners; Workers have NO hardcoded sandboxPoolUrl -> pure Redis discovery!
        sandbox1 = await startSandboxRunnerServer({
          nodeId: 'sandbox-test-1',
          host: '127.0.0.1',
          port: 4181,
          advertiseUrl: 'http://127.0.0.1:4181',
          dshHome: tmpRoot,
          usersRoot,
          redisUrl: REDIS_URL,
          databaseUrl: TEST_DB_URL,
        })
        sandbox2 = await startSandboxRunnerServer({
          nodeId: 'sandbox-test-2',
          host: '127.0.0.1',
          port: 4182,
          advertiseUrl: 'http://127.0.0.1:4182',
          dshHome: tmpRoot,
          usersRoot,
          redisUrl: REDIS_URL,
          databaseUrl: TEST_DB_URL,
        })

        worker1 = await startWorkerServer({
          nodeId: 'worker-test-1',
          host: '127.0.0.1',
          port: 3181,
          advertiseUrl: 'http://127.0.0.1:3181',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          dshHome: tmpRoot,
          usersRoot,
          trustedHosts: ['127.0.0.1', 'localhost'],
        })

        worker2 = await startWorkerServer({
          nodeId: 'worker-test-2',
          host: '127.0.0.1',
          port: 3182,
          advertiseUrl: 'http://127.0.0.1:3182',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          dshHome: tmpRoot,
          usersRoot,
          trustedHosts: ['127.0.0.1', 'localhost'],
        })

        gateway = await startGatewayServer({
          nodeId: 'gateway-test-1',
          host: '127.0.0.1',
          port: 3180,
          advertiseUrl: 'http://127.0.0.1:3180',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          controlPlaneUrl: 'http://127.0.0.1:3190',
        })

        cp = await startControlPlaneServer({
          nodeId: 'cp-test-1',
          host: '127.0.0.1',
          port: 3190,
          advertiseUrl: 'http://127.0.0.1:3190',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          dshHome: tmpRoot,
          usersRoot,
        })

        // Seed admin, alice, bob
        const admin = await cp.store.createUser({
          username: 'admin',
          password: 'password123',
          displayName: 'Cluster Admin',
          role: 'admin',
        })
        const alice = await cp.store.createUser({
          username: 'alice',
          password: 'password123',
          displayName: 'Alice',
          role: 'user',
        })
        const bob = await cp.store.createUser({
          username: 'bob',
          password: 'password123',
          displayName: 'Bob',
          role: 'user',
        })

        const adminSess = await cp.store.createAuthSession({ userId: admin.id, ttlSec: 3600 })
        const aliceSess1 = await cp.store.createAuthSession({ userId: alice.id, ttlSec: 3600 })
        const aliceSess2 = await cp.store.createAuthSession({ userId: alice.id, ttlSec: 3600 })
        const bobSess = await cp.store.createAuthSession({ userId: bob.id, ttlSec: 3600 })

        // ── 1. SECURITY: Gateway MUST strip forged client `x-dsh-*` headers ──────────────
        const forgedHeaders = buildInternalUserHeaders({
          userId: admin.id,
          username: admin.username,
          role: 'admin',
        })
        const spoofRes = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: forgedHeaders,
        })
        expect(spoofRes.status).toBe(401)

        // ── 2. CROSS-GATEWAY PASSWORD CHANGE & LOGOUT REVOCATION ─────────────────────────
        // Password change on aliceSess1 MUST keep aliceSess1 alive while IMMEDIATELY revoking aliceSess2!
        const pwRes = await fetch('http://127.0.0.1:3180/api/dsh-server/account/password', {
          method: 'POST',
          headers: {
            cookie: `dsh_session=${aliceSess1.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ currentPassword: 'password123', newPassword: 'newpassword456' }),
        })
        expect(pwRes.status).toBe(200)
        // Wait briefly for Redis Pub/Sub revoke_token delivery
        await new Promise((r) => setTimeout(r, 80))

        const aliceSess1AfterPw = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${aliceSess1.token}` },
        })
        expect(aliceSess1AfterPw.status).toBe(200)

        const aliceSess2AfterPw = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${aliceSess2.token}` },
        })
        expect(aliceSess2AfterPw.status).toBe(401)

        // Logout on bobSess via Gateway MUST revoke bobSess in PG AND Gateway authCache immediately!
        const bobCheckBefore = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${bobSess.token}` },
        })
        expect(bobCheckBefore.status).toBe(200)

        const bobLogoutRes = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/logout', {
          method: 'POST',
          headers: { cookie: `dsh_session=${bobSess.token}` },
        })
        expect(bobLogoutRes.status).toBe(200)

        const bobCheckAfter = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${bobSess.token}` },
        })
        expect(bobCheckAfter.status).toBe(401)

        // ── 3. BRANCH 2: GET / renders __DSH_BOOT__ with ZERO UserHost wakeups ───────────
        const idxRes = await fetch('http://127.0.0.1:3180/', {
          headers: { cookie: `dsh_session=${aliceSess1.token}`, accept: 'text/html' },
        })
        const idxHtml = await idxRes.text()
        const aliceWorker1 = idxRes.headers.get('x-dsh-routed-worker')
        expect(idxRes.status).toBe(200)
        expect(idxHtml).toContain('__DSH_BOOT__')
        expect(idxHtml).toContain('/dsh-server/overlay.js')
        expect(aliceWorker1).toMatch(/^worker-test-[12]$/)
        expect(worker1.userHostManager.getStats().activeUsers).toBe(0)
        expect(worker2.userHostManager.getStats().activeUsers).toBe(0)

        // ── 4. TRUE E2E WEBSOCKET `/api/remote.mux` THROUGH GATEWAY -> WORKER -> USERHOST ─
        const { ws: aliceWs1, firstItem: readyFrame } = await openMuxStreamAndAwaitItem(
          `ws://127.0.0.1:3180/api/remote.mux?dsh_session=${encodeURIComponent(aliceSess1.token)}`,
          { streamId: 'ev1', endpoint: '$events', payload: { args: {} } },
        )
        expect(readyFrame.type).toBe('item')
        expect((readyFrame.value as { type?: string }).type).toBe('ready')
        aliceWs1.close()

        // Confirm UserHost was lazily woken ONLY on Alice's sticky Worker
        const stickyWorker = aliceWorker1 === 'worker-test-1' ? worker1 : worker2
        const aliceHost = stickyWorker.userHostManager.getIfLoaded(alice.id)
        expect(aliceHost).toBeDefined()

        // ── 5. SECURITY: UserHost env stripped of secrets & terminal-controller disabled ──
        const hostEnv = (aliceHost!.ctx as unknown as { get?: (k: string) => unknown }).get?.(
          DSH_LAUNCH_ENVIRONMENT_KEY,
        ) as LaunchEnvironmentSnapshot | undefined
        expect(hostEnv).toBeDefined()
        expect(hostEnv?.get('DATABASE_URL')).toBeUndefined()
        expect(hostEnv?.get('REDIS_URL')).toBeUndefined()
        expect(hostEnv?.get('DSH_INTERNAL_SECRET')).toBeUndefined()
        expect(hostEnv?.get('DSH_SERVER_KEY_ENCRYPTION_SECRET')).toBeUndefined()
        expect(hostEnv?.get('HOME')?.value).toContain(alice.id)
        expect((aliceHost!.ctx as unknown as { get?: (k: string) => unknown }).get?.('terminalController')).toBeUndefined()

        // ── 6. TRUE E2E DSH HTTP RPCs + DEFAULT-DENY RBAC + QUOTA THROUGH GATEWAY ────────
        const aliceCookie = `dsh_session=${aliceSess1.token}`

        // Default-Deny RBAC over REAL HTTP wire RPC: `permissionPresets/set` with `danger-full-access`
        // MUST reach UserHost's `typertGateway` (HTTP 200 RPC envelope) and be rejected with FORBIDDEN code!
        const presetDenied = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'permissionPresets/set', {
          sessionId: 'x',
          preset: 'danger-full-access',
        })
        expect(presetDenied.status).toBe(200)
        expect(presetDenied.body.result?.ok).toBe(false)
        expect(presetDenied.body.result?.error?.code).toBe('FORBIDDEN')
        expect(presetDenied.body.result?.error?.message ?? '').toMatch(/danger-full-access|workspace-auto|prohibited/i)

        // Default-Deny RBAC inside UserHost `typertGateway.dispatchRpc` for unmounted/admin-only namespaces
        const aliceGw = (aliceHost!.ctx as unknown as {
          get?: (k: string) => { dispatchRpc?: (ep: string, input: unknown) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }> }
        }).get?.('typertGateway')
        for (const forbiddenEp of ['dynamicCordisRunner/list', 'desktopFiles/list', 'cuaAccess/status', 'connectors/list']) {
          const deniedRes = await aliceGw!.dispatchRpc!(forbiddenEp, { args: {} })
          expect(deniedRes.ok).toBe(false)
          expect(deniedRes.error?.code).toBe('FORBIDDEN')
        }

        // Verify llm/listConfigurableProviders returns canonical `{ ok: true, value: [] }` for standard user
        const cfgProv = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'llm/listConfigurableProviders', {})
        expect(cfgProv.status).toBe(200)
        expect(cfgProv.body.result?.ok).toBe(true)
        expect(cfgProv.body.result?.value).toEqual([])

        // Real Seam 2 (`storage-pg`): create Alice's default workspace via REAL HTTP wire RPC -> persists to PostgreSQL!
        const initWs = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'workspace/initializeDefault', {})
        expect(initWs.status).toBe(200)
        expect(initWs.body.result?.ok).toBe(true)
        const wsObj = (initWs.body.result?.value as { workspace?: { workspaceId?: string; path?: string } })?.workspace
        expect(wsObj?.workspaceId).toBeTruthy()
        expect(wsObj?.path).toContain(alice.id)

        // Real Seam 1 (`session-persistence-pg`): create a session inside Alice's UserHost -> persisted in PG!
        const createdSession = await aliceHost!.persistence.create({
          id: 'sess-e2e-failover-1',
          version: 4,
          cwd: wsObj!.path!,
          createdAt: Date.now(),
        } as never)
        await createdSession.append([
          { seq: 0, type: 'prompt', timestamp: Date.now(), text: 'hello before worker failover' } as never,
        ])
        await createdSession.flush()

        // Real Quota enforcement over REAL HTTP wire RPC `POST /api/session/prompt` through Gateway!
        await cp.store.updateQuota(bob.id, { dailyRequestLimit: 1 })
        await cp.store.recordUsage({ userId: bob.id, sessionId: 'sess-quota-prior', action: 'prompt' })
        const bobSessQuota = await cp.store.createAuthSession({ userId: bob.id, ttlSec: 3600 })
        const quotaDenied = await callDshRpc(
          'http://127.0.0.1:3180',
          `dsh_session=${bobSessQuota.token}`,
          'session/prompt',
          {
            request: {
              requestId: 'req-quota-test-1',
              sessionId: 'sess-quota-test',
              mode: 'queue',
              content: [{ type: 'text', text: 'blocked' }],
            },
          },
        )
        expect(quotaDenied.status).toBe(200)
        expect(quotaDenied.body.result?.ok).toBe(false)
        expect(quotaDenied.body.result?.error?.code).toBe('DAILY_REQUEST_LIMIT_REACHED')

        // ── 7. TRUE SEAM 4: UserHost `ctx.sandbox.confine()` -> Native C Proxy -> Redis Sandbox Pool ─
        expect(isNativeSandboxProxyAvailable()).toBe(true)
        const sandboxSvc = (aliceHost!.ctx as unknown as {
          get?: (k: string) => { confine?: (argv: readonly string[], policy: Record<string, unknown>) => Promise<{ argv: string[] }> }
        }).get?.('sandbox')
        expect(sandboxSvc?.confine).toBeTypeOf('function')

        const aliceWs = path.join(usersRoot, alice.id, 'workspace')
        const confined = await sandboxSvc!.confine!(
          ['bash', '-c', 'echo NATIVE_C_E2E_OK && test ! -e /app && test ! -e /etc/shadow && pwd'],
          { mode: 'workspace-write', workspaceRoot: aliceWs, sessionId: 'sess-e2e-failover-1' },
        )
        // Confirm native C binary (NOT node proxy-client.js) was chosen AND dynamic Redis endpoint resolved!
        expect(confined.argv[0]).toMatch(/dsh-sandbox-proxy$/)
        const execOut = await runSpawnedCmd(confined.argv, aliceWs)
        expect(execOut.code).toBe(0)
        expect(execOut.stdout).toContain('NATIVE_C_E2E_OK')
        expect(execOut.stdout).toContain('/workspace')

        // ── 8. LIVE CONTROL PLANE: RBAC, Inventory, Connectivity & Sandbox SIGKILL ──────
        const userOpsRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: aliceCookie },
        })
        expect(userOpsRes.status).toBe(403)

        const clusterRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(clusterRes.status).toBe(200)
        const clusterData = (await clusterRes.json()) as {
          summary: { sharedWorkers: number; sandboxNodes: number; gateways: number }
        }
        expect(clusterData.summary.sharedWorkers).toBeGreaterThanOrEqual(2)
        expect(clusterData.summary.sandboxNodes).toBeGreaterThanOrEqual(2)
        expect(clusterData.summary.gateways).toBeGreaterThanOrEqual(1)

        // Long-running native C proxy command killed cleanly via Control Plane API -> exit 137
        const sleepConfined = await sandboxSvc!.confine!(
          ['bash', '-c', 'sleep 30'],
          { mode: 'workspace-write', workspaceRoot: aliceWs, sessionId: 'sess-e2e-failover-1' },
        )
        const longChild = spawn(sleepConfined.argv[0]!, sleepConfined.argv.slice(1), {
          cwd: aliceWs,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let runningExecId = ''
        let runningSandboxNode = ''
        for (let i = 0; i < 20; i++) {
          const sbxRes = await fetch('http://127.0.0.1:3190/api/ops/sandboxes', {
            headers: { cookie: `dsh_session=${adminSess.token}` },
          })
          const sbxJson = (await sbxRes.json()) as {
            executions: Array<{ execId: string; status: string; sandboxNodeId: string }>
          }
          const found = sbxJson.executions.find((e) => e.status === 'running')
          if (found) {
            runningExecId = found.execId
            runningSandboxNode = found.sandboxNodeId
            break
          }
          await new Promise((r) => setTimeout(r, 150))
        }
        expect(runningExecId).toMatch(/^sbx_/)

        const killExitPromise = new Promise<number | null>((resolve) => {
          longChild.once('close', (code) => resolve(code))
        })
        const killRes = await fetch(`http://127.0.0.1:3190/api/ops/sandboxes/${runningExecId}/kill`, {
          method: 'POST',
          headers: { cookie: `dsh_session=${adminSess.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sandboxNodeId: runningSandboxNode }),
        })
        expect(killRes.status).toBe(200)
        expect(await killExitPromise).toBe(137)

        // ── 9. TRUE LIVE FAILOVER + WORKSPACE/SESSION CONTINUATION ON SURVIVOR WORKER ───
        const survivorId = aliceWorker1 === 'worker-test-1' ? 'worker-test-2' : 'worker-test-1'
        const survivor = survivorId === 'worker-test-1' ? worker1 : worker2
        await stickyWorker.close()
        if (aliceWorker1 === 'worker-test-1') worker1Closed = true
        else worker2Closed = true

        // Reconnect real WebSocket `/api/remote.mux` -> Gateway transparently routes to survivor Worker!
        const { ws: aliceWs2, firstItem: readyFrame2 } = await openMuxStreamAndAwaitItem(
          `ws://127.0.0.1:3180/api/remote.mux?dsh_session=${encodeURIComponent(aliceSess1.token)}`,
          { streamId: 'ev2', endpoint: '$events', payload: { args: {} } },
        )
        expect(readyFrame2.type).toBe('item')
        expect((readyFrame2.value as { type?: string }).type).toBe('ready')
        aliceWs2.close()

        // Alice's workspace created on dead victim MUST stream cleanly via `workspace/follow` from PG `storage_kv`!
        const { ws: aliceWsFollow, firstItem: wsBaseline } = await openMuxStreamAndAwaitItem(
          `ws://127.0.0.1:3180/api/remote.mux?dsh_session=${encodeURIComponent(aliceSess1.token)}`,
          { streamId: 'ws1', endpoint: 'workspace/follow', payload: { args: {} } },
        )
        expect(wsBaseline.type).toBe('item')
        expect(JSON.stringify(wsBaseline.value ?? {})).toContain(wsObj!.workspaceId!)
        aliceWsFollow.close()

        // Alice's session created on dead victim MUST be listed via HTTP RPC `session/list` from PG!
        const sessListAfter = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'session/list', { _request: {} })
        expect(sessListAfter.status).toBe(200)
        expect(sessListAfter.body.result?.ok).toBe(true)
        expect(JSON.stringify(sessListAfter.body.result?.value ?? {})).toContain('sess-e2e-failover-1')

        // Survivor UserHost opens Alice's session for write -> bumps owner_fence & appends continuation event!
        const survivorAliceHost = survivor.userHostManager.getIfLoaded(alice.id)
        expect(survivorAliceHost).toBeDefined()
        const resumedHandle = await survivorAliceHost!.persistence.open('sess-e2e-failover-1' as never, 'write')
        expect(survivorAliceHost!.persistence.logStore.getHeldFence('sess-e2e-failover-1')).toBeGreaterThanOrEqual(2)
        await resumedHandle.append([
          { seq: 1, type: 'response', timestamp: Date.now(), text: 'continued seamlessly on survivor worker' } as never,
        ])
        const allEvents = await resumedHandle.read(0)
        expect(allEvents.events).toHaveLength(2)
        await resumedHandle.close()

        // ── 10. CONTROL PLANE OUTAGE RESILIENCE (ALL WORKERS DOWN) ───────────────────────
        await survivor.close()
        if (survivorId === 'worker-test-1') worker1Closed = true
        else worker2Closed = true

        const outageRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(outageRes.status).toBe(200)
        const outageData = (await outageRes.json()) as { alerts: Array<{ code: string }> }
        expect(outageData.alerts.some((a) => a.code === 'NO_ONLINE_WORKERS')).toBe(true)
      } finally {
        if (!worker1Closed) await worker1?.close().catch(() => {})
        if (!worker2Closed) await worker2?.close().catch(() => {})
        await gateway?.close().catch(() => {})
        await sandbox1?.close().catch(() => {})
        await sandbox2?.close().catch(() => {})
        await cp?.close().catch(() => {})
      }
    },
    90_000,
  )
})
