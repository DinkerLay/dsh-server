import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildInternalUserHeaders,
  buildServiceAuthHeaders,
  getInternalSecret,
  RedisClusterBus,
} from '@dsh-server/cluster-core'
import {
  createPgPool,
  DshServerStore,
  getMasterKeySecret,
  PgAttachmentRepository,
  PgSessionLogStore,
  PgStorageRepository,
  runMigrations,
  type UserQuota,
} from '@dsh-server/storage-pg'
import {
  assertPublicFetchUrl,
  evaluateMethodPolicy,
  isPrivateOrReservedIp,
  testProviderKeyConnectivity,
} from '@dsh-server/server-plugin'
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
const NATIVE_PROXY_BIN = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/dsh-sandbox-proxy')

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

  it('closes BYOK/IPv6 SSRF bypasses, RBAC whitespace bypasses, and enforces fail-fast production secrets', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevInternal = process.env.DSH_INTERNAL_SECRET
    const prevEnc = process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
    const prevCookie = process.env.DSH_SERVER_COOKIE_SECRET
    const prevAllowPriv = process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    try {
      // 1. Production mode MUST fail fast when internal secret OR key-vault master secret is unset or < 16 chars
      process.env.NODE_ENV = 'production'
      delete process.env.DSH_INTERNAL_SECRET
      delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
      delete process.env.DSH_SERVER_COOKIE_SECRET
      expect(() => getInternalSecret()).toThrow(/DSH_INTERNAL_SECRET/)
      expect(() => getMasterKeySecret()).toThrow(/DSH_SERVER_KEY_ENCRYPTION_SECRET/)

      process.env.DSH_INTERNAL_SECRET = 'short'
      process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = 'short'
      expect(() => getInternalSecret()).toThrow(/at least 16/)
      expect(() => getMasterKeySecret()).toThrow(/at least 16/)

      process.env.DSH_INTERNAL_SECRET = 'super-strong-prod-secret-32-chars'
      process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = 'super-strong-vault-secret-32-chars'
      expect(getInternalSecret()).toBe('super-strong-prod-secret-32-chars')
      expect(getMasterKeySecret()).toBe('super-strong-vault-secret-32-chars')

      // 2. Canonical IPv6 SSRF protection MUST block non-compressed loopback, NAT64, 6to4, Teredo, IPv4-compat/mapped
      for (const badIp of [
        '0:0:0:0:0:0:0:1',
        '::1',
        '::127.0.0.1',
        '::ffff:0:127.0.0.1',
        '64:ff9b::169.254.169.254',
        '2002:7f00:0001::',
        '2001:0::1',
      ]) {
        expect(isPrivateOrReservedIp(badIp), `Expected ${badIp} to be blocked`).toBe(true)
      }
      expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false)

      for (const badIpv6Url of [
        'http://[0:0:0:0:0:0:0:1]/',
        'http://[64:ff9b::169.254.169.254]/latest/meta-data',
        'http://[2002:7f00:0001::]/',
        'http://[2001:0::1]/',
        'http://[::127.0.0.1]/',
      ]) {
        await expect(assertPublicFetchUrl(badIpv6Url)).rejects.toThrow(/SSRF protection blocked/)
      }

      // 3. BYOK connectivity test MUST block loopback, metadata & RFC1918 SSRF targets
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

      // 4. RBAC `commands.execute` MUST block tab, multi-space, and split-arg escalation attempts
      const stdUser = { id: 'u_rbac', role: 'user' as const }
      const strictQuota: UserQuota = {
        userId: 'u_rbac',
        maxActiveSessions: 2,
        maxSubagentsPerTree: 2,
        maxTotalActiveAgents: 4,
        dailyRequestLimit: 50,
        dailyTokenLimit: 100_000,
        workspaceQuotaMb: 512,
        allowSandboxAuto: false,
        allowSandboxNetwork: false,
        allowByok: true,
        allowPlatformKeys: true,
        updatedAt: new Date().toISOString(),
      }
      for (const payload of [
        { command: '/permission\tdanger-full-access' },
        { command: '/permission\tauto' },
        { command: '/permission   workspace-auto' },
        { command: '/permission', args: 'danger-full-access' },
        { command: '/permission', args: '  workspace-auto  ' },
      ]) {
        const decision = evaluateMethodPolicy(stdUser, strictQuota, 'commands/execute', payload)
        expect(decision.allowed, `Expected denied for ${JSON.stringify(payload)}`).toBe(false)
      }
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv
      else delete process.env.NODE_ENV
      if (prevInternal !== undefined) process.env.DSH_INTERNAL_SECRET = prevInternal
      else delete process.env.DSH_INTERNAL_SECRET
      if (prevEnc !== undefined) process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = prevEnc
      else delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
      if (prevCookie !== undefined) process.env.DSH_SERVER_COOKIE_SECRET = prevCookie
      else delete process.env.DSH_SERVER_COOKIE_SECRET
      if (prevAllowPriv !== undefined) process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS = prevAllowPriv
      else delete process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    }
  })

  it('enforces closed-loop owner_fence state machine (sync & concurrent double-open, live-owner CAS takeover guard, fence-checked renewLeases), PG FTS/CJK, storage-pg & attachments-pg', async () => {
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

      // 2. Same-worker synchronous double-open MUST fail with SESSION_ALREADY_OWNED
      await expect(storeW1.acquireFence('sess-fence-1')).rejects.toMatchObject({ code: 'SESSION_ALREADY_OWNED' })

      // 2b. Same-worker CONCURRENT double-open race MUST allow exactly 1 winner and reject the loser!
      const raceSession = await storeW1.createSession(
        { id: 'sess-fence-race', version: 4, cwd: '/ws/alice', createdAt: Date.now() },
        { userId: uAlice.id },
      )
      expect(raceSession.ownerFence).toBe(1)
      await storeW1.releaseWriter('sess-fence-race')
      const concurrentResults = await Promise.allSettled([
        storeW1.acquireFence('sess-fence-race'),
        storeW1.acquireFence('sess-fence-race'),
      ])
      expect(concurrentResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(concurrentResults.filter((r) => r.status === 'rejected')).toHaveLength(1)
      await storeW1.releaseWriter('sess-fence-race')

      // 2c. Same-nodeId Worker crash-restart MUST recover immediately (0ms, no 90s self-lockout!)
      //     while bumping owner_fence so any zombie handle from the crashed process fails cleanly!
      const crashStoreBefore = new PgSessionLogStore(pool, { nodeId: 'worker-crash-1' })
      const crashCreated = await crashStoreBefore.createSession(
        { id: 'sess-crash-restart', version: 4, cwd: '/ws/alice', createdAt: Date.now() },
        { userId: uAlice.id },
      )
      expect(crashCreated.ownerFence).toBe(1)
      // Simulate SIGKILL/OOM restart with SAME static DSH_NODE_ID='worker-crash-1' while Redis reports online
      const ctxCrashAfter = new CordisContext()
      const svcCrashAfter = new TenantPgSessionPersistenceService(ctxCrashAfter, pool, uAlice.id, 'worker-crash-1', {
        isNodeAlive: async () => true,
      })
      const sidCrash = 'sess-crash-restart' as Parameters<TenantPgSessionPersistenceService['open']>[0]
      const recoveredHandle = await svcCrashAfter.open(sidCrash, 'write')
      expect(svcCrashAfter.logStore.getHeldFence('sess-crash-restart')).toBe(2)
      // Old crashed process fence=1 MUST be rejected on renewLeases()!
      const staleCrashRenew = await crashStoreBefore.renewLeases()
      expect(staleCrashRenew.renewed).toBe(0)
      expect(staleCrashRenew.lostSessionIds).toContain('sess-crash-restart')
      await recoveredHandle.close()
      await ctxCrashAfter.fiber.dispose()

      // 3. Non-force acquire by Worker-2 while Worker-1 lease is active MUST fail!
      await expect(storeW2.acquireFence('sess-fence-1', { forceTakeover: false })).rejects.toMatchObject({
        code: 'SESSION_ALREADY_OWNED',
      })

      // 4. TenantPgSessionPersistenceService.open('write') respects cluster liveness & atomic CAS:
      //    (a) refuses takeover when Worker-1 is alive;
      //    (b) refuses CAS takeover if Worker-3 legitimately took ownership while Worker-2 was probing dead Worker-1!
      const ctx2 = new CordisContext()
      const ctx3 = new CordisContext()
      let worker1Alive = true
      const svcW2 = new TenantPgSessionPersistenceService(ctx2, pool, uAlice.id, 'worker-2', {
        isNodeAlive: async (nid) => (nid === 'worker-1' ? worker1Alive : nid === 'worker-3'),
      })
      const sidFence1 = 'sess-fence-1' as Parameters<TenantPgSessionPersistenceService['open']>[0]
      await expect(svcW2.open(sidFence1, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)

      // Simulate race: Worker-2 starts probing dead Worker-1, and BEFORE probe finishes, Worker-3 takes over!
      const ctx2Racer = new CordisContext()
      const ctx2Final = new CordisContext()
      const svcW3 = new TenantPgSessionPersistenceService(ctx3, pool, uAlice.id, 'worker-3', {
        isNodeAlive: async () => false,
      })
      const svcW2Racer = new TenantPgSessionPersistenceService(ctx2Racer, pool, uAlice.id, 'worker-2-racer', {
        isNodeAlive: async () => {
          // While racer probes dead worker-1, live worker-3 legitimately acquires fence=2!
          await svcW3.open(sidFence1, 'write')
          return false
        },
      })
      await expect(svcW2Racer.open(sidFence1, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      expect(svcW3.logStore.getHeldFence('sess-fence-1')).toBe(2)

      // Now Worker-3 crashes (alive=false) -> Worker-2 cleanly takes over via CAS (fence=3)
      worker1Alive = false
      const svcW2Final = new TenantPgSessionPersistenceService(ctx2Final, pool, uAlice.id, 'worker-2', {
        isNodeAlive: async () => false,
      })
      const takeoverHandle = await svcW2Final.open(sidFence1, 'write')
      expect(svcW2Final.logStore.getHeldFence('sess-fence-1')).toBe(3)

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

      // 7. Worker-2 writes cleanly with fence=3 and closes handle
      await takeoverHandle.append([
        { seq: 1, type: 'response', timestamp: Date.now(), text: 'Worker-2 正常接管写入成功' } as unknown as Parameters<
          typeof takeoverHandle.append
        >[0][number],
      ])
      await takeoverHandle.close()
      await ctx2Final.fiber.dispose()
      await ctx2Racer.fiber.dispose()
      await ctx3.fiber.dispose()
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

  it('hardens Gateway against //host SSRF & TCP tunnel, malformed cookies, chunked 413, and post-connect ECONNRESET POST replay', async () => {
    let postHits = 0
    let resetPostHits = 0
    let badWorkerGetHits = 0
    let goodWorkerGetHits = 0
    let evilHttpHits = 0
    let evilTcpHits = 0

    const evilHttp = http.createServer((req, res) => {
      evilHttpHits++
      res.writeHead(200)
      res.end('EVIL_HIT')
    })
    const evilTcp = net.createServer((sock) => {
      evilTcpHits++
      sock.end('EVIL_TCP')
    })

    const badWorker = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/mock/reset') {
        resetPostHits++
        // Accept TCP connection, read body, then forcibly reset mid-flight (ECONNRESET)!
        req.once('end', () => {
          req.socket.destroy()
        })
        req.resume()
        return
      }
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
        if (req.url === '/api/mock/reset') resetPostHits++
      } else {
        goodWorkerGetHits++
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, from: 'good-worker' }))
    })

    await new Promise<void>((r) => evilHttp.listen(0, '127.0.0.1', () => r()))
    await new Promise<void>((r) => evilTcp.listen(0, '127.0.0.1', () => r()))
    await new Promise<void>((r) => badWorker.listen(3291, '127.0.0.1', () => r()))
    await new Promise<void>((r) => goodWorker.listen(3292, '127.0.0.1', () => r()))
    const evilHttpPort = (evilHttp.address() as net.AddressInfo).port
    const evilTcpPort = (evilTcp.address() as net.AddressInfo).port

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

      // 0a. P0-1: Protocol-relative `GET //evil-host/steal` MUST return 400 and NEVER touch evilHttp!
      const rawSsrfResp = await new Promise<string>((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: 3290 }, () => {
          s.write(`GET //127.0.0.1:${evilHttpPort}/steal HTTP/1.1\r\nHost: 127.0.0.1:3290\r\nConnection: close\r\n\r\n`)
        })
        let buf = ''
        s.on('data', (d) => (buf += d.toString('utf8')))
        s.on('end', () => resolve(buf))
      })
      expect(rawSsrfResp).toMatch(/^HTTP\/1\.1 400 /)
      expect(evilHttpHits).toBe(0)

      // 0b. P0-1: Protocol-relative Upgrade `GET //evil-tcp/redis` MUST return 400 and NEVER open raw TCP tunnel!
      const rawTunnelResp = await new Promise<string>((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: 3290 }, () => {
          s.write(
            `GET //127.0.0.1:${evilTcpPort}/redis HTTP/1.1\r\nHost: 127.0.0.1:3290\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
          )
        })
        let buf = ''
        s.on('data', (d) => (buf += d.toString('utf8')))
        s.on('end', () => resolve(buf))
      })
      expect(rawTunnelResp).toMatch(/^HTTP\/1\.1 400 /)
      expect(evilTcpHits).toBe(0)

      // 0c. Malformed percent-encoded cookie MUST NOT throw 500
      const badCookieRes = await fetch('http://127.0.0.1:3290/api/dsh-server/health', {
        headers: { cookie: 'dsh_session=%E0%A4%A' },
      })
      expect(badCookieRes.status).toBe(200)

      // 1a. Oversized Content-Length POST (> 32 KiB) MUST immediately fail with 413 and 0 upstream hits
      const bigPayload = 'x'.repeat(64 * 1024)
      const res413 = await fetch('http://127.0.0.1:3290/api/mock/upload', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: bigPayload,
      })
      expect(res413.status).toBe(413)
      expect(postHits).toBe(0)

      // 1b. Oversized chunked transfer-encoding POST (> 32 KiB) MUST return 413 without buffering OOM
      const chunkedStatus = await new Promise<number>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: 3290,
            path: '/api/mock/chunked-upload',
            method: 'POST',
            headers: { 'transfer-encoding': 'chunked', 'content-type': 'application/octet-stream' },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on('error', () => resolve(413))
        req.write(Buffer.alloc(20 * 1024, 65))
        req.write(Buffer.alloc(20 * 1024, 66))
        req.end()
      })
      expect(chunkedStatus).toBe(413)

      // 2a. Non-idempotent POST hitting 502 on mock-bad-w1 MUST NOT replay onto mock-good-w2!
      const resPost502 = await fetch('http://127.0.0.1:3290/api/mock/charge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: 100 }),
      })
      expect(resPost502.status).toBe(502)
      expect(postHits).toBe(1)

      // 2b. Non-idempotent POST hitting post-connect ECONNRESET MUST NOT replay onto mock-good-w2!
      const resPostReset = await fetch('http://127.0.0.1:3290/api/mock/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'non-idempotent' }),
      })
      expect(resPostReset.status).toBe(502)
      expect(resetPostHits).toBe(1)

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
      evilHttp.close()
      evilTcp.close()
      badWorker.close()
      goodWorker.close()
    }
  }, 30_000)

  it('enforces Sandbox Runner atomic concurrency cap, queued-disconnect anti-zombie abort, and C proxy CRLF-safe Base64 CWD', async () => {
    const sbx = await startSandboxRunnerServer({
      nodeId: 'sandbox-sec-test',
      host: '127.0.0.1',
      port: 0,
      advertiseUrl: 'http://127.0.0.1:4199',
      dshHome: tmpRoot,
      usersRoot,
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 1,
    })
    const sbxPort = (sbx.server.address() as net.AddressInfo).port
    const uid = 'u_sbx_sec_1'
    const wsDir = path.join(usersRoot, uid, 'workspace')
    await fs.mkdir(wsDir, { recursive: true })

    const captureServer = net.createServer()
    let capturedRawReq = ''
    captureServer.on('connection', (sock) => {
      sock.on('data', (d) => {
        capturedRawReq += d.toString('utf8')
        if (capturedRawReq.includes('\r\n\r\n')) {
          sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        }
      })
    })
    await new Promise<void>((r) => captureServer.listen(0, '127.0.0.1', () => r()))
    const capturePort = (captureServer.address() as net.AddressInfo).port

    try {
      // 1. P1-1a: Atomic concurrency cap (maxConcurrentPerUser=1, maxConcurrentGlobal=2) under 4 parallel executions
      let peakActive = 0
      const pollTimer = setInterval(() => {
        const cur = sbx.getActiveCount()
        if (cur > peakActive) peakActive = cur
      }, 15)
      try {
        const auth = buildServiceAuthHeaders()
        const specB64 = Buffer.from(
          JSON.stringify({
            userId: uid,
            mode: 'workspace-write',
            workspaceRoot: wsDir,
            cwd: wsDir,
            allowNetwork: false,
            argv: ['sleep', '0.18'],
          }),
          'utf8',
        ).toString('base64')
        const runs = await Promise.all(
          Array.from({ length: 4 }, () =>
            runSpawnedCmd(
              [
                NATIVE_PROXY_BIN,
                '--host',
                '127.0.0.1',
                '--port',
                String(sbxPort),
                '--auth-ts',
                auth['x-dsh-service-ts']!,
                '--auth-sig',
                auth['x-dsh-service-sig']!,
                '--spec-b64',
                specB64,
              ],
              wsDir,
            ),
          ),
        )
        expect(runs.every((r) => r.code === 0)).toBe(true)
        expect(peakActive).toBeLessThanOrEqual(1)
      } finally {
        clearInterval(pollTimer)
      }

      // 2. P1-1b: Disconnecting a queued sandbox client MUST abort the waiter and NEVER spawn a zombie bwrap!
      const zombieMarker = path.join(wsDir, 'zombie_should_not_exist.txt')
      const openRawSbx = (argv: string[]) => {
        const auth = buildServiceAuthHeaders()
        const specB64 = Buffer.from(
          JSON.stringify({
            userId: uid,
            mode: 'workspace-write',
            workspaceRoot: wsDir,
            cwd: wsDir,
            allowNetwork: false,
            argv,
          }),
          'utf8',
        ).toString('base64')
        const sock = net.connect({ host: '127.0.0.1', port: sbxPort }, () => {
          sock.write(
            `GET /internal/sandbox/stream HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${sbxPort}\r\n` +
              `Connection: Upgrade\r\n` +
              `Upgrade: dsh-sandbox\r\n` +
              `X-Dsh-Sandbox-Spec: ${specB64}\r\n` +
              `X-Dsh-Sandbox-Cwd-B64: ${Buffer.from(wsDir, 'utf8').toString('base64')}\r\n` +
              `X-Dsh-Service-Ts: ${auth['x-dsh-service-ts']}\r\n` +
              `X-Dsh-Service-Sig: ${auth['x-dsh-service-sig']}\r\n\r\n`,
          )
        })
        return sock
      }
      const s1 = openRawSbx(['sleep', '0.4'])
      await new Promise((r) => setTimeout(r, 120))
      const s2 = openRawSbx(['sh', '-c', `echo ZOMBIE > "${zombieMarker}"`])
      await new Promise((r) => setTimeout(r, 60))
      s2.destroy()
      await new Promise((r) => setTimeout(r, 650))
      s1.destroy()
      const zombieExists = await fs
        .access(zombieMarker)
        .then(() => true)
        .catch(() => false)
      expect(zombieExists).toBe(false)

      // 3. P1-2: Native C proxy MUST Base64-encode CWD (zero CRLF injection, exact byte-for-byte decode, zero NUL padding!)
      const evilDir = path.join(wsDir, 'dir\r\nX-Injected-Header: PWNED')
      await fs.mkdir(evilDir, { recursive: true })
      const auth = buildServiceAuthHeaders()
      const specB64 = Buffer.from(
        JSON.stringify({ userId: uid, mode: 'read-only', workspaceRoot: wsDir, cwd: wsDir, argv: ['true'] }),
        'utf8',
      ).toString('base64')
      await runSpawnedCmd(
        [
          NATIVE_PROXY_BIN,
          '--host',
          '127.0.0.1',
          '--port',
          String(capturePort),
          '--auth-ts',
          auth['x-dsh-service-ts']!,
          '--auth-sig',
          auth['x-dsh-service-sig']!,
          '--spec-b64',
          specB64,
        ],
        evilDir,
      )
      expect(capturedRawReq).not.toContain('\r\nX-Injected-Header:')
      const b64Match = /X-Dsh-Sandbox-Cwd-B64:\s*([^\r\n]+)/i.exec(capturedRawReq)
      expect(b64Match?.[1]).toBeTruthy()
      const decodedCwd = Buffer.from(b64Match![1]!, 'base64').toString('utf8')
      expect(decodedCwd).toBe(evilDir)

      // 4. P1-R2-2: NUL byte in spec.argv MUST return HTTP 400 immediately and leak ZERO concurrency slots!
      const nulSpecB64 = Buffer.from(
        JSON.stringify({
          userId: uid,
          mode: 'workspace-write',
          workspaceRoot: wsDir,
          cwd: wsDir,
          argv: ['bash', '-c', 'echo hi\u0000bye'],
        }),
        'utf8',
      ).toString('base64')
      const nulAuth = buildServiceAuthHeaders()
      const nulResp = await new Promise<string>((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: sbxPort }, () => {
          s.write(
            `GET /internal/sandbox/stream HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${sbxPort}\r\n` +
              `Connection: Upgrade\r\n` +
              `Upgrade: dsh-sandbox\r\n` +
              `X-Dsh-Sandbox-Spec: ${nulSpecB64}\r\n` +
              `X-Dsh-Service-Ts: ${nulAuth['x-dsh-service-ts']}\r\n` +
              `X-Dsh-Service-Sig: ${nulAuth['x-dsh-service-sig']}\r\n\r\n`,
          )
        })
        let buf = ''
        s.on('data', (d) => (buf += d.toString('utf8')))
        s.on('end', () => resolve(buf))
      })
      expect(nulResp).toMatch(/^HTTP\/1\.1 400 /)
      const sbxHealthAfterNul = (await (await fetch(`http://127.0.0.1:${sbxPort}/health`)).json()) as {
        running: number
        queued: number
      }
      expect(sbxHealthAfterNul.running).toBe(0)
      expect(sbxHealthAfterNul.queued).toBe(0)
    } finally {
      captureServer.close()
      await sbx.close().catch(() => {})
    }
  }, 30_000)

  it(
    'runs complete end-to-end cluster: anti-spoofing, 2-Gateway Redis revocation, real WS /api/remote.mux RBAC, real DSH RPC + 4 Seams + native C proxy -> Redis Sandbox Pool + Control Plane live role/quota & failover',
    async () => {
      process.env.DSH_HOME = tmpRoot
      process.env.DSH_USERS_ROOT = usersRoot
      process.env.DATABASE_URL = TEST_DB_URL

      let sandbox1: Awaited<ReturnType<typeof startSandboxRunnerServer>> | undefined
      let sandbox2: Awaited<ReturnType<typeof startSandboxRunnerServer>> | undefined
      let worker1: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let worker2: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let gateway: Awaited<ReturnType<typeof startGatewayServer>> | undefined
      let gateway2: Awaited<ReturnType<typeof startGatewayServer>> | undefined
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

        // Boot TWO independent Gateways to prove real cross-Gateway Redis Pub/Sub `revoke_token`!
        // Note: all 7 servers share one Node event loop in this test, so raise local overload-shedding
        // thresholds here to avoid host-CPU flakes (overload shedding itself is tested in elastic-dataplane.test.ts).
        gateway = await startGatewayServer({
          nodeId: 'gateway-test-1',
          host: '127.0.0.1',
          port: 3180,
          advertiseUrl: 'http://127.0.0.1:3180',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          controlPlaneUrl: 'http://127.0.0.1:3190',
          overloadElP99Ms: 5_000,
          overloadCpuPct: 101,
        })
        gateway2 = await startGatewayServer({
          nodeId: 'gateway-test-2',
          host: '127.0.0.1',
          port: 3189,
          advertiseUrl: 'http://127.0.0.1:3189',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          controlPlaneUrl: 'http://127.0.0.1:3190',
          overloadElP99Ms: 5_000,
          overloadCpuPct: 101,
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

        // Seed admin, demotable admin2, alice, bob
        const admin = await cp.store.createUser({
          username: 'admin',
          password: 'password123',
          displayName: 'Cluster Admin',
          role: 'admin',
        })
        const admin2 = await cp.store.createUser({
          username: 'admin2',
          password: 'password123',
          displayName: 'Temp Admin',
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
        const admin2Sess = await cp.store.createAuthSession({ userId: admin2.id, ttlSec: 3600 })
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

        // ── 2. TRUE CROSS-2-GATEWAY PASSWORD CHANGE & LOGOUT REVOCATION (Redis Pub/Sub) ─
        // Warm Gateway-2 authCache with aliceSess2 & bobSess BEFORE revoking on Gateway-1!
        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${aliceSess2.token}` } }))
            .status,
        ).toBe(200)
        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${bobSess.token}` } }))
            .status,
        ).toBe(200)

        // Password change on aliceSess1 via Gateway-1 keeps aliceSess1 alive while revoking aliceSess2 on BOTH Gateways!
        const pwRes = await fetch('http://127.0.0.1:3180/api/dsh-server/account/password', {
          method: 'POST',
          headers: {
            cookie: `dsh_session=${aliceSess1.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ currentPassword: 'password123', newPassword: 'newpassword456' }),
        })
        expect(pwRes.status).toBe(200)
        await new Promise((r) => setTimeout(r, 120))

        expect(
          (await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${aliceSess1.token}` } }))
            .status,
        ).toBe(200)
        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${aliceSess2.token}` } }))
            .status,
        ).toBe(401)

        // Logout on bobSess via Gateway-1 MUST evict bobSess on Gateway-2 via Redis Pub/Sub immediately!
        const bobLogoutRes = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/logout', {
          method: 'POST',
          headers: { cookie: `dsh_session=${bobSess.token}` },
        })
        expect(bobLogoutRes.status).toBe(200)
        await new Promise((r) => setTimeout(r, 120))

        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${bobSess.token}` } }))
            .status,
        ).toBe(401)

        // ── 2b. CONTROL PLANE PASSWORD RESET & ROLE DEMOTION LIVE ENFORCEMENT (P1-4) ────
        const bobSessReset = await cp.store.createAuthSession({ userId: bob.id, ttlSec: 3600 })
        // Warm Gateway-2 authCache with bobSessReset
        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${bobSessReset.token}` } }))
            .status,
        ).toBe(200)
        // Admin resets Bob's password via Control Plane -> Gateway-2 MUST reject cached token immediately!
        const cpResetRes = await fetch(`http://127.0.0.1:3190/api/ops/users/${bob.id}`, {
          method: 'PATCH',
          headers: { cookie: `dsh_session=${adminSess.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'admin-reset-password-999' }),
        })
        expect(cpResetRes.status).toBe(200)
        await new Promise((r) => setTimeout(r, 120))
        expect(
          (await fetch('http://127.0.0.1:3189/api/dsh-server/auth/me', { headers: { cookie: `dsh_session=${bobSessReset.token}` } }))
            .status,
        ).toBe(401)

        // P0-4: Control Plane MUST subscribe to `bus.onControl` so a logged-out admin cookie cached
        // in Control Plane `authCache` is IMMEDIATELY rejected on `/api/ops/*`!
        const adminLogoutSess = await cp.store.createAuthSession({ userId: admin.id, ttlSec: 3600 })
        expect(
          (await fetch('http://127.0.0.1:3190/api/ops/users', { headers: { cookie: `dsh_session=${adminLogoutSess.token}` } }))
            .status,
        ).toBe(200)
        expect(
          (
            await fetch('http://127.0.0.1:3180/api/dsh-server/auth/logout', {
              method: 'POST',
              headers: { cookie: `dsh_session=${adminLogoutSess.token}` },
            })
          ).status,
        ).toBe(200)
        await new Promise((r) => setTimeout(r, 120))
        expect(
          (await fetch('http://127.0.0.1:3190/api/ops/users', { headers: { cookie: `dsh_session=${adminLogoutSess.token}` } }))
            .status,
        ).toBe(403)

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

        // ── 4. TRUE E2E WEBSOCKET `/api/remote.mux` + NEGATIVE WS RBAC (P0-2) ───────────
        const { ws: aliceWs1, firstItem: readyFrame } = await openMuxStreamAndAwaitItem(
          `ws://127.0.0.1:3180/api/remote.mux?dsh_session=${encodeURIComponent(aliceSess1.token)}`,
          { streamId: 'ev1', endpoint: '$events', payload: { args: {} } },
        )
        expect(readyFrame.type).toBe('item')
        expect((readyFrame.value as { type?: string }).type).toBe('ready')
        aliceWs1.close()

        // P0-2: Unauthorized WS stream endpoints MUST return FORBIDDEN via `openWireStream` RBAC guard!
        for (const forbiddenStream of ['pluginManager/watch', 'connectorAccounts/watch', 'account/watch']) {
          const { ws: deniedWs, firstItem: deniedFrame } = await openMuxStreamAndAwaitItem(
            `ws://127.0.0.1:3180/api/remote.mux?dsh_session=${encodeURIComponent(aliceSess1.token)}`,
            { streamId: 'deny-1', endpoint: forbiddenStream, payload: { args: {} } },
          )
          expect(deniedFrame.type).toBe('error')
          expect((deniedFrame.error as { code?: string })?.code).toBe('FORBIDDEN')
          deniedWs.close()
        }

        // Confirm UserHost was lazily woken ONLY on Alice's sticky Worker
        const stickyWorker = aliceWorker1 === 'worker-test-1' ? worker1 : worker2
        const aliceHost = stickyWorker.userHostManager.getIfLoaded(alice.id)
        expect(aliceHost).toBeDefined()

        // ── 5. SECURITY: UserHost env stripped of secrets & dangerous plugins disabled ───
        const ctxGet = (aliceHost!.ctx as { get?: (k: unknown) => unknown }).get?.bind(aliceHost!.ctx)
        const hostEnv = ctxGet?.(DSH_LAUNCH_ENVIRONMENT_KEY) as LaunchEnvironmentSnapshot | undefined
        expect(hostEnv).toBeDefined()
        expect(hostEnv?.get('DATABASE_URL')).toBeUndefined()
        expect(hostEnv?.get('REDIS_URL')).toBeUndefined()
        expect(hostEnv?.get('DSH_INTERNAL_SECRET')).toBeUndefined()
        expect(hostEnv?.get('DSH_SERVER_KEY_ENCRYPTION_SECRET')).toBeUndefined()
        expect(hostEnv?.get('HOME')?.value).toContain(alice.id)
        expect(ctxGet?.('terminalController')).toBeUndefined()
        expect(ctxGet?.('deepseekAccount')).toBeUndefined()
        expect(ctxGet?.('connectorAccounts')).toBeUndefined()
        expect(ctxGet?.('configEditor')).toBeUndefined()
        expect(ctxGet?.('settings')).toBeUndefined()
        const alicePresets = (ctxGet?.('permissionPresets') as { names?: string[] } | undefined)?.names ?? []
        expect(alicePresets).toContain('workspace-auto')
        expect(alicePresets).not.toContain('danger-full-access')

        // ── 6. TRUE E2E DSH HTTP RPCs + DEFAULT-DENY RBAC + QUOTA + ROLE DEMOTION ───────
        const aliceCookie = `dsh_session=${aliceSess1.token}`

        // Default-Deny RBAC over REAL HTTP wire RPC: `permissionPresets/set` with `danger-full-access`
        const presetDenied = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'permissionPresets/set', {
          request: { sessionId: 'x', preset: 'danger-full-access' },
        })
        expect(presetDenied.status).toBe(200)
        expect(presetDenied.body.result?.ok).toBe(false)
        expect(presetDenied.body.result?.error?.code).toBe('FORBIDDEN')
        expect(presetDenied.body.result?.error?.message ?? '').toMatch(/danger-full-access|workspace-auto|prohibited/i)

        // Warm admin2 UserHost demoted to `user` via Control Plane MUST IMMEDIATELY lose admin privilege!
        const admin2Cookie = `dsh_session=${admin2Sess.token}`
        const warmAdmin2 = await callDshRpc('http://127.0.0.1:3180', admin2Cookie, 'workspace/initializeDefault', {})
        expect(warmAdmin2.status).toBe(200)
        const demoteRes = await fetch(`http://127.0.0.1:3190/api/ops/users/${admin2.id}`, {
          method: 'PATCH',
          headers: { cookie: `dsh_session=${adminSess.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'user' }),
        })
        expect(demoteRes.status).toBe(200)
        await new Promise((r) => setTimeout(r, 120))
        const demotedAttempt = await callDshRpc('http://127.0.0.1:3180', admin2Cookie, 'permissionPresets/set', {
          request: { sessionId: 'x', preset: 'danger-full-access' },
        })
        expect(demotedAttempt.status).toBe(200)
        expect(demotedAttempt.body.result?.ok).toBe(false)
        expect(demotedAttempt.body.result?.error?.code).toBe('FORBIDDEN')

        // Default-Deny RBAC inside UserHost `typertGateway.dispatchRpc` for unmounted/admin-only namespaces
        const aliceGw = ctxGet?.('typertGateway') as
          | { dispatchRpc?: (ep: string, input: unknown) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }> }
          | undefined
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

        // Real wire `session/create` with default `standard` agent preset (guards against disabled host-only deps like cordisInspect)
        const wireCreate = await callDshRpc('http://127.0.0.1:3180', aliceCookie, 'session/create', {
          request: {
            workspaceId: wsObj!.workspaceId!,
            agentPreset: 'standard',
          },
        })
        expect(wireCreate.status).toBe(200)
        expect(wireCreate.body.result?.ok, JSON.stringify(wireCreate.body)).toBe(true)
        const wireSessId = (wireCreate.body.result?.value as { sessionId?: string; session?: { id?: string } })?.sessionId ??
          (wireCreate.body.result?.value as { session?: { id?: string } })?.session?.id
        expect(wireSessId).toBeTruthy()

        // Regression guard: live events emitted by `dsh-session-store` MUST flow through `session/event`
        // & `session/flush` listeners into PG `session_events` (not just `session/end-seed`) AND be FTS-searchable!
        const sessionsSvc = ctxGet?.('sessions') as
          | {
              get?: (id: string) => { append: (type: string, data: Record<string, unknown>) => unknown } | undefined
              flush?: (session: unknown) => Promise<boolean>
            }
          | undefined
        const liveWireSess = sessionsSvc?.get?.(wireSessId!)
        expect(liveWireSess).toBeDefined()
        liveWireSess!.append('session/title', { title: 'Live PG Event Persistence Verification' })
        await sessionsSvc!.flush!(liveWireSess)
        const persistedWireEvents = await aliceHost!.persistence.logStore.readEvents(wireSessId!, 0)
        expect(persistedWireEvents.some((e) => e.type === 'session/title')).toBe(true)
        const persistedWireSnap = await aliceHost!.persistence.logStore.statSession(wireSessId!, alice.id)
        expect((persistedWireSnap?.eventCount ?? 0)).toBeGreaterThanOrEqual(2)
        const searchHits = await aliceHost!.persistence.logStore.searchSessions({
          userId: alice.id,
          query: 'Live PG Event Persistence Verification',
        })
        expect(searchHits.some((h) => h.sessionId === wireSessId)).toBe(true)

        // Real Seam 1 (`session-persistence-pg`): create a session inside Alice's UserHost -> persisted in PG!
        type CreateSessionHeader = Parameters<TenantPgSessionPersistenceService['create']>[0]
        type AppendEventItem = Parameters<Awaited<ReturnType<TenantPgSessionPersistenceService['create']>>['append']>[0][number]
        type OpenSessionId = Parameters<TenantPgSessionPersistenceService['open']>[0]

        const createdSession = await aliceHost!.persistence.create({
          id: 'sess-e2e-failover-1',
          version: 4,
          cwd: wsObj!.path!,
          createdAt: Date.now(),
        } as unknown as CreateSessionHeader)
        await createdSession.append([
          { seq: 0, type: 'prompt', timestamp: Date.now(), text: 'hello before worker failover' } as unknown as AppendEventItem,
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

        // ── 7. TRUE SEAM 4: UserHost `ctx.sandbox.confine()` + Live allowSandboxNetwork ─
        expect(isNativeSandboxProxyAvailable()).toBe(true)
        const sandboxSvc = ctxGet?.('sandbox') as
          | { confine?: (argv: readonly string[], policy: Record<string, unknown>) => Promise<{ argv: string[] }> }
          | undefined
        expect(sandboxSvc?.confine).toBeTypeOf('function')

        // Verify live `allowSandboxNetwork` toggle reflects immediately on warm UserHost (P1-4c)!
        const aliceWs = path.join(usersRoot, alice.id, 'workspace')
        const aliceWithNet = (await cp.store.updateQuota(alice.id, { allowSandboxNetwork: true }))!
        await stickyWorker.userHostManager.acquire(alice, aliceWithNet)
        const netOnConfined = await sandboxSvc!.confine!(['echo', 'net-on'], {
          mode: 'workspace-write',
          workspaceRoot: aliceWs,
        })
        const netOnSpecIdx = netOnConfined.argv.indexOf('--spec-b64') + 1
        const netOnSpec = JSON.parse(Buffer.from(netOnConfined.argv[netOnSpecIdx]!, 'base64').toString('utf8')) as {
          allowNetwork: boolean
        }
        expect(netOnSpec.allowNetwork).toBe(true)

        const aliceNoNet = (await cp.store.updateQuota(alice.id, { allowSandboxNetwork: false }))!
        await stickyWorker.userHostManager.acquire(alice, aliceNoNet)
        const confined = await sandboxSvc!.confine!(
          ['bash', '-c', 'echo NATIVE_C_E2E_OK && test ! -e /app && test ! -e /etc/shadow && pwd'],
          { mode: 'workspace-write', workspaceRoot: aliceWs, sessionId: 'sess-e2e-failover-1' },
        )
        const netOffSpecIdx = confined.argv.indexOf('--spec-b64') + 1
        const netOffSpec = JSON.parse(Buffer.from(confined.argv[netOffSpecIdx]!, 'base64').toString('utf8')) as {
          allowNetwork: boolean
        }
        expect(netOffSpec.allowNetwork).toBe(false)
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
        expect(clusterData.summary.gateways).toBeGreaterThanOrEqual(2)

        // Admin login returns redirectTo='/ops'; admin GET / redirects to /ops while /?workspace=1 opens workspace
        const adminLoginRes = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'password123' }),
        })
        expect(adminLoginRes.status).toBe(200)
        const adminLoginJson = (await adminLoginRes.json()) as { redirectTo?: string }
        expect(adminLoginJson.redirectTo).toBe('/ops')

        const adminRootRes = await fetch('http://127.0.0.1:3180/', {
          headers: { cookie: `dsh_session=${adminSess.token}`, accept: 'text/html' },
          redirect: 'manual',
        })
        expect(adminRootRes.status).toBe(302)
        expect(adminRootRes.headers.get('location')).toBe('/ops')

        const adminWsRes = await fetch('http://127.0.0.1:3180/?workspace=1', {
          headers: { cookie: `dsh_session=${adminSess.token}`, accept: 'text/html' },
          redirect: 'manual',
        })
        expect(adminWsRes.status).toBe(200)

        const opsHtmlRes = await fetch('http://127.0.0.1:3190/ops', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(opsHtmlRes.status).toBe(200)
        const opsHtml = await opsHtmlRes.text()
        expect(opsHtml).toContain('集群监控大盘')
        expect(opsHtml).toContain('用户 · 密钥 · 审计')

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
        const resumedHandle = await survivorAliceHost!.persistence.open('sess-e2e-failover-1' as OpenSessionId, 'write')
        expect(survivorAliceHost!.persistence.logStore.getHeldFence('sess-e2e-failover-1')).toBeGreaterThanOrEqual(2)
        await resumedHandle.append([
          { seq: 1, type: 'response', timestamp: Date.now(), text: 'continued seamlessly on survivor worker' } as unknown as AppendEventItem,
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
        await gateway2?.close().catch(() => {})
        await sandbox1?.close().catch(() => {})
        await sandbox2?.close().catch(() => {})
        await cp?.close().catch(() => {})
      }
    },
    90_000,
  )
})
