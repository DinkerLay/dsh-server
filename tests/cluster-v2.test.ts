import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createPgPool,
  PgAttachmentRepository,
  PgSessionLogStore,
  PgStorageRepository,
  runMigrations,
} from '@dsh-server/storage-pg'
import { testProviderKeyConnectivity } from '@dsh-server/server-plugin'
import { startSandboxRunnerServer, runSandboxProxy } from '../apps/sandbox-runner/dist/index.js'
import { startWorkerServer } from '../apps/worker/dist/index.js'
import { startGatewayServer } from '../apps/gateway/dist/index.js'
import { startControlPlaneServer } from '../apps/control-plane/dist/index.js'

const PG_ADMIN_URL = 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/postgres'
const TEST_DB = 'dsh_cluster_v2_test'
const TEST_DB_URL = `postgres://dsh:dsh_dev_password@127.0.0.1:5432/${TEST_DB}`
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'sql/migrations')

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

  it('closes BYOK SSRF bypass on private/loopback/metadata baseUrls', async () => {
    const prev = process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    delete process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS
    try {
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
      if (prev !== undefined) process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS = prev
    }
  })

  it('enforces DB-level owner_fence anti-split-brain, PG FTS/CJK search, storage-pg & attachments-pg tenant isolation', async () => {
    const pool = createPgPool({ connectionString: TEST_DB_URL, max: 8 })
    try {
      const { DshServerStore } = await import('@dsh-server/storage-pg')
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

      // 2. Worker-2 takes over session (fence increments to 2)
      const fence2 = await storeW2.acquireFence('sess-fence-1', { forceTakeover: true })
      expect(fence2).toBe(2)

      // 3. Zombie Worker-1 tries to write with stale fence=1 -> MUST BE REJECTED by PostgreSQL!
      await expect(
        storeW1.appendEvents('sess-fence-1', [
          { seq: 1, type: 'response', timestamp: Date.now(), text: 'zombie split-brain write' },
        ]),
      ).rejects.toMatchObject({ code: 'SESSION_FENCE_STALE' })

      // 4. Worker-2 writes cleanly with fence=2
      await storeW2.appendEvents('sess-fence-1', [
        { seq: 1, type: 'response', timestamp: Date.now(), text: 'Worker-2 正常接管写入成功' },
      ])

      // 5. PG CJK full-text search: Alice finds her session, Bob finds zero!
      const aliceHits = await storeW2.searchSessions({ userId: uAlice.id, query: '分布式集群' })
      const bobHits = await storeW2.searchSessions({ userId: uBob.id, query: '分布式集群' })
      expect(aliceHits.length).toBe(1)
      expect(aliceHits[0]!.sessionId).toBe('sess-fence-1')
      expect(bobHits.length).toBe(0)

      // 6. storage-pg (`storage_kv`) strict tenant isolation
      const kv = new PgStorageRepository(pool)
      await kv.putRecord(uAlice.id, 'workspace', 3, 'workspaces', 'ws_a', { path: '/alice/proj' })
      await kv.putRecord(uBob.id, 'workspace', 3, 'workspaces', 'ws_b', { path: '/bob/proj' })
      const aLoaded = await kv.loadUnit(uAlice.id, 'workspace', ['workspaces'])
      const bLoaded = await kv.loadUnit(uBob.id, 'workspace', ['workspaces'])
      expect(Object.keys(aLoaded.tables.workspaces!)).toEqual(['ws_a'])
      expect(Object.keys(bLoaded.tables.workspaces!)).toEqual(['ws_b'])

      // 7. attachments-pg strict tenant isolation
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

  it(
    'runs complete distributed cluster: Gateway + worker-1 + worker-2 + sandbox-1 + independent Control Plane with live failover and sandbox kill',
    async () => {
      process.env.DSH_HOME = tmpRoot
      process.env.DSH_USERS_ROOT = usersRoot

      let sandbox1: Awaited<ReturnType<typeof startSandboxRunnerServer>> | undefined
      let worker1: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let worker2: Awaited<ReturnType<typeof startWorkerServer>> | undefined
      let gateway: Awaited<ReturnType<typeof startGatewayServer>> | undefined
      let cp: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined
      let worker1Closed = false
      let worker2Closed = false

      try {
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

        worker1 = await startWorkerServer({
          nodeId: 'worker-test-1',
          host: '127.0.0.1',
          port: 3181,
          advertiseUrl: 'http://127.0.0.1:3181',
          databaseUrl: TEST_DB_URL,
          redisUrl: REDIS_URL,
          sandboxPoolUrl: 'http://127.0.0.1:4181',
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
          sandboxPoolUrl: 'http://127.0.0.1:4181',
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
        const aliceSess = await cp.store.createAuthSession({ userId: alice.id, ttlSec: 3600 })
        const bobSess = await cp.store.createAuthSession({ userId: bob.id, ttlSec: 3600 })

        // Verify Branch 2: GET / via Gateway returns 200 HTML with __DSH_BOOT__ and ZERO UserHost wakeup!
        const idxRes = await fetch('http://127.0.0.1:3180/', {
          headers: { cookie: `dsh_session=${aliceSess.token}`, accept: 'text/html' },
        })
        const idxHtml = await idxRes.text()
        const aliceWorker1 = idxRes.headers.get('x-dsh-routed-worker')
        expect(idxRes.status).toBe(200)
        expect(idxHtml).toContain('__DSH_BOOT__')
        expect(idxHtml).toContain('/dsh-server/overlay.js')
        expect(aliceWorker1).toMatch(/^worker-test-[12]$/)
        expect(worker1.userHostManager.getStats().activeUsers).toBe(0)
        expect(worker2.userHostManager.getStats().activeUsers).toBe(0)

        // Sticky routing stays pinned on repeat request for Alice
        const meRes = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${aliceSess.token}` },
        })
        expect(meRes.status).toBe(200)
        expect(meRes.headers.get('x-dsh-routed-worker')).toBe(aliceWorker1)

        // Per-User Cordis isolation inside the SAME Worker (alice + bob concurrently)
        const [hostA, hostB] = await Promise.all([
          worker1.userHostManager.acquire(alice, alice.quota),
          worker1.userHostManager.acquire(bob, bob.quota),
        ])
        expect(hostA.ctx).not.toBe(hostB.ctx)
        expect(hostA.webServer).not.toBe(hostB.webServer)
        expect(hostA.webServer.hasUpgrade('/api/remote.mux')).toBe(true)
        expect(hostB.webServer.hasUpgrade('/api/remote.mux')).toBe(true)
        expect(hostA.getUserPeer()).not.toBeNull()
        expect(hostB.getUserPeer()).not.toBeNull()

        // Verify Control Plane RBAC: ordinary user gets 403, admin gets full cluster view
        const userOpsRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: `dsh_session=${aliceSess.token}` },
        })
        expect(userOpsRes.status).toBe(403)

        const clusterRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(clusterRes.status).toBe(200)
        const clusterData = (await clusterRes.json()) as {
          summary: { sharedWorkers: number; sandboxNodes: number; gateways: number }
          nodes: Array<{ nodeId: string; nodeRole: string }>
        }
        expect(clusterData.summary.sharedWorkers).toBeGreaterThanOrEqual(2)
        expect(clusterData.summary.sandboxNodes).toBeGreaterThanOrEqual(1)
        expect(clusterData.summary.gateways).toBeGreaterThanOrEqual(1)

        // Verify Daily Inventory & Connectivity Probes
        const invRes = await fetch('http://127.0.0.1:3190/api/ops/inventory?days=7', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(invRes.status).toBe(200)
        const invData = (await invRes.json()) as { today: { totalUsers: number; pgDbSizeMb: number } }
        expect(invData.today.totalUsers).toBe(5)
        expect(invData.today.pgDbSizeMb).toBeGreaterThan(0)

        const connRes = await fetch('http://127.0.0.1:3190/api/ops/connectivity', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(connRes.status).toBe(200)
        const connData = (await connRes.json()) as {
          infrastructure: Array<{ ok: boolean }>
          stickyRoutes: Array<{ userId: string; nodeId: string }>
        }
        expect(connData.infrastructure.every((i) => i.ok)).toBe(true)
        expect(connData.stickyRoutes.some((r) => r.userId === alice.id)).toBe(true)

        // Verify Remote Sandbox Execution + Live Control Plane Kill (SIGKILL)
        const aliceWs = path.join(usersRoot, alice.id, 'workspace')
        await fs.mkdir(aliceWs, { recursive: true })
        const proxyScript = path.resolve(process.cwd(), 'apps/sandbox-runner/dist/proxy-client.js')
        const longChild = spawn(
          process.execPath,
          [
            proxyScript,
            '--sandbox-url',
            'http://127.0.0.1:4181',
            '--user',
            alice.id,
            '--username',
            alice.username,
            '--mode',
            'workspace-write',
            '--workspace',
            aliceWs,
            '--',
            'bash',
            '-c',
            'sleep 30',
          ],
          { cwd: aliceWs, env: { ...process.env, DSH_HOME: tmpRoot, DSH_USERS_ROOT: usersRoot } },
        )

        // Wait until Control Plane sees the running sandbox execution
        let runningExecId = ''
        for (let i = 0; i < 20; i++) {
          const sbxRes = await fetch('http://127.0.0.1:3190/api/ops/sandboxes', {
            headers: { cookie: `dsh_session=${adminSess.token}` },
          })
          const sbxJson = (await sbxRes.json()) as {
            executions: Array<{ execId: string; status: string; sandboxNodeId: string }>
          }
          const found = sbxJson.executions.find((e) => e.status === 'running' && e.sandboxNodeId === 'sandbox-test-1')
          if (found) {
            runningExecId = found.execId
            break
          }
          await new Promise((r) => setTimeout(r, 200))
        }
        expect(runningExecId).toMatch(/^sbx_/)

        // Admin Force-Kills the sandbox via Control Plane API!
        const killExitPromise = new Promise<number | null>((resolve) => {
          longChild.once('close', (code) => resolve(code))
        })
        const killRes = await fetch(`http://127.0.0.1:3190/api/ops/sandboxes/${runningExecId}/kill`, {
          method: 'POST',
          headers: { cookie: `dsh_session=${adminSess.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sandboxNodeId: 'sandbox-test-1' }),
        })
        expect(killRes.status).toBe(200)
        const killedCode = await killExitPromise
        expect(killedCode).toBe(137)

        // Verify Automatic Live Failover: stop Alice's sticky Worker -> Gateway transparently fails over to sibling Worker!
        const victim = aliceWorker1 === 'worker-test-1' ? worker1 : worker2
        const survivorId = aliceWorker1 === 'worker-test-1' ? 'worker-test-2' : 'worker-test-1'
        await victim.close()
        if (aliceWorker1 === 'worker-test-1') worker1Closed = true
        else worker2Closed = true

        const afterFailover = await fetch('http://127.0.0.1:3180/api/dsh-server/auth/me', {
          headers: { cookie: `dsh_session=${aliceSess.token}` },
        })
        expect(afterFailover.status).toBe(200)
        expect(afterFailover.headers.get('x-dsh-routed-worker')).toBe(survivorId)

        // Verify DSH-independent Control Plane stays 100% online & raises NO_ONLINE_WORKERS alert when ALL Workers stop!
        const survivor = survivorId === 'worker-test-1' ? worker1 : worker2
        await survivor.close()
        if (survivorId === 'worker-test-1') worker1Closed = true
        else worker2Closed = true

        const outageRes = await fetch('http://127.0.0.1:3190/api/ops/cluster', {
          headers: { cookie: `dsh_session=${adminSess.token}` },
        })
        expect(outageRes.status).toBe(200)
        const outageData = (await outageRes.json()) as { alerts: Array<{ code: string }> }
        expect(outageData.alerts.some((a) => a.code === 'NO_ONLINE_WORKERS')).toBe(true)

        // Verify Bob's route sanity (unused var check)
        expect(bobSess.token.length).toBeGreaterThan(10)
        // Quick direct allowlist proxy sanity check
        const okCode = await runSandboxProxy([
          '--sandbox-url',
          'http://127.0.0.1:4181',
          '--user',
          alice.id,
          '--mode',
          'read-only',
          '--workspace',
          aliceWs,
          '--',
          'bash',
          '-c',
          'test ! -e /app && test ! -e /etc/shadow',
        ])
        expect(okCode).toBe(0)
      } finally {
        if (!worker1Closed) await worker1?.close().catch(() => {})
        if (!worker2Closed) await worker2?.close().catch(() => {})
        await gateway?.close().catch(() => {})
        await sandbox1?.close().catch(() => {})
        await cp?.close().catch(() => {})
      }
    },
    90_000,
  )
})
