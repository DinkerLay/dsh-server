import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RedisClusterBus, type LiveNodeHeartbeat } from '@dsh-server/cluster-core'
import { createPgPool, DshServerStore, runMigrations, type UserRecord } from '@dsh-server/storage-pg'
import { startControlPlaneServer } from '../apps/control-plane/src/server.js'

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
    cpuPct: 25,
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

describe('Block 2 Control-Plane Bidirectional Resource Coordinator, Docker Scaler & Prometheus /metrics', () => {
  let tmpDir: string
  let pool: ReturnType<typeof createPgPool>
  let store: DshServerStore
  let adminUser: UserRecord
  let adminToken: string
  const prevSecret = process.env.DSH_INTERNAL_SECRET
  const prevEncSecret = process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET

  beforeAll(async () => {
    process.env.DSH_INTERNAL_SECRET = 'block2-test-internal-secret-32chars!'
    process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = 'block2-test-encrypt-secret-32chars!'

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-block2-test-'))
    pool = createPgPool({ connectionString: DATABASE_URL, max: 8 })
    await runMigrations(pool, MIGRATIONS_DIR)
    store = new DshServerStore(pool, path.join(tmpDir, 'users'))

    adminUser = await store.createUser({
      username: `b2_admin_${crypto.randomBytes(4).toString('hex')}`,
      password: 'Password123!',
      displayName: 'Block2 Admin',
      role: 'admin',
    })
    adminToken = (await store.createAuthSession({ userId: adminUser.id, ttlSec: 3600 })).token
  })

  afterAll(async () => {
    if (adminUser) await store.deleteUser(adminUser.id).catch(() => {})
    await pool?.end()
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    if (prevSecret === undefined) delete process.env.DSH_INTERNAL_SECRET
    else process.env.DSH_INTERNAL_SECRET = prevSecret
    if (prevEncSecret === undefined) delete process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET
    else process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = prevEncSecret
  })

  it('1. evaluateResourcePolicy enforces INV-3 (no false Worker scale on Sandbox CPU) and all 4 bidirectional regimes (INV-4)', async () => {
    const mod = (await import('../apps/control-plane/src/resource-coordinator.js')) as {
      DEFAULT_AUTOSCALE_CONFIG: Record<string, unknown>
      createInitialPolicyState: () => Record<string, unknown>
      evaluateResourcePolicy: (input: Record<string, unknown>) => {
        regime: string
        scaleWorker: 'up' | 'down' | 'none'
        sandboxTargetGlobal: number | null
        sandboxTargetPerUser: number | null
        workerBootLimit: number | null
        rebalanceSourceNodeId?: string
        drainTargetNodeId?: string
        nextState: Record<string, unknown>
        reason: string
      }
    }

    const cfg = {
      ...mod.DEFAULT_AUTOSCALE_CONFIG,
      minWorkers: 2,
      maxWorkers: 5,
      sandboxMinSlots: 3,
      sandboxBaseSlots: 6,
      sandboxMaxSlots: 12,
      workerScaleUpConsecutiveTicks: 2,
      workerScaleDownConsecutiveTicks: 2,
      workerScaleUpCooldownMs: 1_000,
      workerScaleDownCooldownMs: 1_000,
    }

    // Regime A: Worker idle + Sandbox queued -> yield slots UP to Sandbox, NEVER scale Worker (INV-3 / INV-4)
    let state = mod.createInitialPolicyState()
    const dSandbox = mod.evaluateResourcePolicy({
      now: 100_000,
      config: cfg,
      state,
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', cpuPct: 45, memPct: 35, eventLoopP99Ms: 12, activeUsers: 2, activeAgents: 2 }),
        makeHb({ nodeId: 'worker-2', cpuPct: 45, memPct: 35, eventLoopP99Ms: 15, activeUsers: 2, activeAgents: 2 }),
        makeHb({
          nodeId: 'sandbox-1',
          nodeRole: 'sandbox',
          cpuPct: 60,
          memPct: 35,
          activeSandboxes: 6,
          sandboxQueued: 4,
          metadata: { limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 3 }, queueWaitP95Ms: 850 },
        }),
        makeHb({
          nodeId: 'sandbox-2',
          nodeRole: 'sandbox',
          cpuPct: 58,
          memPct: 35,
          activeSandboxes: 6,
          sandboxQueued: 2,
          metadata: { limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 3 }, queueWaitP95Ms: 600 },
        }),
      ],
    })
    expect(dSandbox.regime).toBe('sandbox_pressure')
    expect(dSandbox.scaleWorker).toBe('none')
    expect(dSandbox.sandboxTargetGlobal).toBeGreaterThan(6)

    // Regime B (INV-3): Host CPU=92% caused by heavy Sandbox, while Worker EL p99 = 18ms (calm!) ->
    // MUST enter contention, clamp Sandbox down toward min (3) & bootLimit=1, and NEVER scale up Worker!
    let sInv3 = mod.createInitialPolicyState()
    for (let tick = 0; tick < 5; tick++) {
      const d = mod.evaluateResourcePolicy({
        now: 200_000 + tick * 5_000,
        config: cfg,
        state: sInv3,
        autoscaledWorkerIds: [],
        nodes: [
          makeHb({ nodeId: 'worker-1', cpuPct: 92, memPct: 50, eventLoopP99Ms: 18, activeUsers: 2, activeAgents: 2 }),
          makeHb({ nodeId: 'worker-2', cpuPct: 92, memPct: 50, eventLoopP99Ms: 16, activeUsers: 2, activeAgents: 2 }),
          makeHb({
            nodeId: 'sandbox-1',
            nodeRole: 'sandbox',
            cpuPct: 92,
            memPct: 50,
            activeSandboxes: 10,
            sandboxQueued: 5,
            metadata: { limits: { maxConcurrentGlobal: 10, maxConcurrentPerUser: 4 } },
          }),
        ],
      })
      expect(d.regime).toBe('contention')
      expect(d.scaleWorker).toBe('none')
      expect(d.sandboxTargetGlobal).toBeLessThanOrEqual(6)
      expect(d.workerBootLimit).toBe(1)
      sInv3 = d.nextState
    }

    // Regime C: Worker sustained high EL p99 (130ms) + Sandbox idle -> reclaim Sandbox slots to base & scale Worker UP + trigger soft rebalance!
    let sWorkerUp = mod.createInitialPolicyState()
    const wNodes = [
      makeHb({ nodeId: 'worker-1', cpuPct: 68, memPct: 45, eventLoopP99Ms: 135, activeUsers: 12, activeAgents: 14 }),
      makeHb({ nodeId: 'worker-2', cpuPct: 65, memPct: 45, eventLoopP99Ms: 110, activeUsers: 8, activeAgents: 10 }),
      makeHb({
        nodeId: 'sandbox-1',
        nodeRole: 'sandbox',
        cpuPct: 65,
        memPct: 45,
        activeSandboxes: 1,
        sandboxQueued: 0,
        metadata: { limits: { maxConcurrentGlobal: 10, maxConcurrentPerUser: 4 } },
      }),
    ]
    const tick1 = mod.evaluateResourcePolicy({
      now: 300_000,
      config: cfg,
      state: sWorkerUp,
      autoscaledWorkerIds: [],
      nodes: wNodes,
    })
    expect(tick1.regime).toBe('worker_pressure')
    expect(tick1.scaleWorker).toBe('none') // needs 2 consecutive ticks
    expect(tick1.sandboxTargetGlobal).toBe(6) // reclaims Sandbox slots back to base!
    sWorkerUp = tick1.nextState

    const tick2 = mod.evaluateResourcePolicy({
      now: 305_000,
      config: cfg,
      state: sWorkerUp,
      autoscaledWorkerIds: [],
      nodes: wNodes,
    })
    expect(tick2.regime).toBe('worker_pressure')
    expect(tick2.scaleWorker).toBe('up')
    expect(tick2.rebalanceSourceNodeId).toBe('worker-1')

    // Regime D: Calm cluster with autoscaled worker-3 -> sustained calm triggers scale-down of ONLY worker-3 (NEVER worker-1/2!)
    let sDown = mod.createInitialPolicyState()
    const calmNodes = [
      makeHb({ nodeId: 'worker-1', cpuPct: 12, memPct: 25, eventLoopP99Ms: 4, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-2', cpuPct: 12, memPct: 25, eventLoopP99Ms: 5, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-3', cpuPct: 10, memPct: 25, eventLoopP99Ms: 3, activeUsers: 0, activeAgents: 0 }),
    ]
    sDown = mod.evaluateResourcePolicy({
      now: 400_000,
      config: cfg,
      state: sDown,
      autoscaledWorkerIds: ['worker-3'],
      nodes: calmNodes,
    }).nextState
    const downTick2 = mod.evaluateResourcePolicy({
      now: 405_000,
      config: cfg,
      state: sDown,
      autoscaledWorkerIds: ['worker-3'],
      nodes: calmNodes,
    })
    expect(downTick2.scaleWorker).toBe('down')
    expect(downTick2.drainTargetNodeId).toBe('worker-3')
  })

  it('2. DockerSocketNodeScaler enforces INV-2 (refuses deleting base worker-1/worker-2 or unlabeled containers) and degrades gracefully when socket is missing (INV-8)', async () => {
    const mod = (await import('../apps/control-plane/src/docker-scaler.js')) as {
      DockerSocketNodeScaler: new (opts?: { socketPath?: string }) => {
        isAvailable: () => Promise<{ available: boolean; reason?: string }>
        scaleDownWorker: (nodeId: string) => Promise<{ ok: boolean; nodeId: string; error?: string }>
      }
    }

    // Missing socket -> explicit non-crashing degraded status (INV-8)
    const missingScaler = new mod.DockerSocketNodeScaler({ socketPath: '/tmp/nonexistent-dsh-docker.sock' })
    const avail = await missingScaler.isAvailable()
    expect(avail.available).toBe(false)
    expect(typeof avail.reason).toBe('string')
    expect((avail.reason ?? '').length).toBeGreaterThan(0)

    // INV-2: Attempting to scale down protected base HA nodes MUST be unconditionally refused!
    for (const protectedId of ['worker-1', 'worker-2', 'sandbox-1', 'sandbox-2']) {
      const res = await missingScaler.scaleDownWorker(protectedId)
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/REFUSED_PROTECTED_BASE_NODE/i)
    }

    // Mock Unix-domain Docker Engine socket returning an UNLABELED container `worker-3` (must refuse INV-2)
    // AND an autoscaled container `worker-4` (with dsh.autoscaled=true -> must succeed!)
    const fakeSock = path.join(tmpDir, 'fake-docker.sock')
    const dockerCalls: string[] = []
    const fakeDocker = http.createServer((req, res) => {
      dockerCalls.push(`${req.method} ${req.url}`)
      if (req.url === '/_ping') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('OK')
        return
      }
      if (req.url?.includes('/containers/json')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              Id: 'deadbeef1234',
              Names: ['/deploy-worker-3-1'],
              Labels: { 'com.docker.compose.service': 'worker-3' }, // intentionally missing dsh.autoscaled=true!
              State: 'running',
            },
            {
              Id: 'cafe567890ab',
              Names: ['/deploy-worker-4-elastic'],
              Labels: { 'dsh.autoscaled': 'true', 'dsh.node_id': 'worker-4', 'dsh.node_role': 'worker' },
              State: 'running',
            },
          ]),
        )
        return
      }
      if (req.method === 'POST' && req.url?.includes('/containers/cafe567890ab/stop')) {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'DELETE' && req.url?.includes('/containers/cafe567890ab')) {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => fakeDocker.listen(fakeSock, () => resolve()))
    try {
      const fakeScaler = new mod.DockerSocketNodeScaler({ socketPath: fakeSock })
      const refuseUnlabeled = await fakeScaler.scaleDownWorker('worker-3')
      expect(refuseUnlabeled.ok).toBe(false)
      expect(refuseUnlabeled.error).toMatch(/dsh\.autoscaled=true|not an autoscaled/i)

      const allowAutoscaled = await fakeScaler.scaleDownWorker('worker-4')
      expect(allowAutoscaled.ok).toBe(true)
      expect(dockerCalls.some((c) => c.includes('/containers/cafe567890ab/stop'))).toBe(true)
      expect(dockerCalls.some((c) => c.startsWith('DELETE /containers/cafe567890ab'))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => fakeDocker.close(() => resolve()))
    }
  })

  it('3. Control Plane exposes Prometheus GET /metrics and Admin /api/ops/autoscale* CRUD & manual controls', async () => {
    const port = await freePort()
    const nodeId = `cp-b2-${crypto.randomBytes(3).toString('hex')}`
    const cp = await startControlPlaneServer({
      nodeId,
      host: '127.0.0.1',
      port,
      advertiseUrl: `http://127.0.0.1:${port}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      dshHome: path.join(tmpDir, 'dsh-home'),
      usersRoot: path.join(tmpDir, 'users'),
    })

    const bus = new RedisClusterBus(REDIS_URL)
    const testSbxId = `sbx-b2-metrics-${crypto.randomBytes(3).toString('hex')}`
    try {
      await bus.publishHeartbeat(
        makeHb({
          nodeId: testSbxId,
          nodeRole: 'sandbox',
          activeSandboxes: 3,
          sandboxQueued: 1,
          metadata: { limits: { maxConcurrentGlobal: 8, maxConcurrentPerUser: 3 }, queueWaitP95Ms: 42 },
        }),
        20,
      )

      // 1. Standard Prometheus `/metrics` endpoint
      const mRes = await fetch(`http://127.0.0.1:${port}/metrics`)
      expect(mRes.status).toBe(200)
      const mText = await mRes.text()
      expect(mText).toContain('dsh_sandbox_running')
      expect(mText).toContain('dsh_sandbox_limit_global')
      expect(mText).toContain('dsh_autoscaler_regime_info')
      expect(mText).toContain(testSbxId)

      // 2. Unauthenticated `/api/ops/autoscale` rejected with 403
      const unauth = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`)
      expect(unauth.status).toBe(403)

      // 3. Admin `GET /api/ops/autoscale` returns coordinator state & config
      const getRes = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(getRes.status).toBe(200)
      const getJson = (await getRes.json()) as {
        config: { minWorkers: number; maxWorkers: number; sandboxMaxSlots: number }
        regime: string
        dockerScaler: { available: boolean }
      }
      expect(getJson.config.minWorkers).toBe(2)
      expect(getJson.config.maxWorkers).toBe(5)
      expect(typeof getJson.regime).toBe('string')
      expect(typeof getJson.dockerScaler.available).toBe('boolean')

      // 4. Admin `PATCH /api/ops/autoscale` updates maxWorkers / sandboxMaxSlots
      const patchRes = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`, {
        method: 'PATCH',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxWorkers: 4, sandboxMaxSlots: 10 }),
      })
      expect(patchRes.status).toBe(200)
      const patchJson = (await patchRes.json()) as { config: { maxWorkers: number; sandboxMaxSlots: number } }
      expect(patchJson.config.maxWorkers).toBe(4)
      expect(patchJson.config.sandboxMaxSlots).toBe(10)

      // 5. Admin `POST /api/ops/autoscale/tick` runs one policy evaluation and returns decision
      const tickRes = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale/tick`, {
        method: 'POST',
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(tickRes.status).toBe(200)
      const tickJson = (await tickRes.json()) as { ok: boolean; decision: { regime: string } }
      expect(tickJson.ok).toBe(true)
      expect(typeof tickJson.decision.regime).toBe('string')
    } finally {
      await bus.removeNode(testSbxId)
      await bus.close()
      await cp.close()
    }
  })
})
