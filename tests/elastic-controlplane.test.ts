import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ClusterNodeReporter,
  countCpusetSpec,
  parseCgroupV2CpuStatUsageUsec,
  parseCgroupV2EffectiveCpus,
  parseProcSelfCgroupV2Path,
  RedisClusterBus,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { createPgPool, DshServerStore, runMigrations, type UserRecord } from '@dsh-server/storage-pg'
import {
  DockerSocketNodeScaler,
  type AutoscaledContainerInfo,
  type ElasticNodeScaler,
} from '../apps/control-plane/src/docker-scaler.js'
import {
  ClusterResourceCoordinator,
  createInitialPolicyState,
  evaluateResourcePolicy,
  readDefaultAutoscaleConfig,
  renderPrometheusMetrics,
} from '../apps/control-plane/src/resource-coordinator.js'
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

/**
 * Strict Prometheus Exposition Format 0.0.4 family-grouping & value validator (Probe 5 C5 Regression).
 * Verifies every metric family appears at most once as a single contiguous `# HELP` + `# TYPE` + samples block
 * and contains zero `NaN` / `Infinity` sample values.
 */
function assertValidPrometheus004(text: string): void {
  const seenFamilies = new Set<string>()
  let activeFamily: string | null = null
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('# HELP ')) {
      const family = line.split(/\s+/)[2] ?? ''
      expect(family.length).toBeGreaterThan(0)
      expect(seenFamilies.has(family)).toBe(false)
      seenFamilies.add(family)
      activeFamily = family
    } else if (line.startsWith('# TYPE ')) {
      const family = line.split(/\s+/)[2] ?? ''
      expect(family).toBe(activeFamily)
    } else if (line.startsWith('#')) {
      continue
    } else {
      const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)$/.exec(line)
      expect(m, `Malformed Prometheus sample line: ${line}`).not.toBeNull()
      const sampleFamily = m![1]!
      const sampleVal = Number(m![3]!)
      expect(sampleFamily, `Interleaved sample ${sampleFamily} inside family ${activeFamily}`).toBe(activeFamily)
      expect(Number.isFinite(sampleVal), `Non-finite metric value in line: ${line}`).toBe(true)
    }
  }
}

describe('Block 2 Control-Plane Bidirectional Resource Coordinator, Docker Scaler, Prometheus & Round-1 C5 Regressions', () => {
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

  it('1. evaluateResourcePolicy enforces INV-1/INV-3/INV-4 and all Probe 4A-4D regressions', () => {
    const cfg = {
      ...readDefaultAutoscaleConfig(),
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
    const dSandbox = evaluateResourcePolicy({
      now: 100_000,
      config: cfg,
      state: createInitialPolicyState(),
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
    // MUST enter contention, clamp Sandbox down toward min (3) & bootLimit=1, NEVER scale Worker!
    let sInv3 = createInitialPolicyState()
    const dContention1 = evaluateResourcePolicy({
      now: 200_000,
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
    expect(dContention1.regime).toBe('contention')
    expect(dContention1.scaleWorker).toBe('none')
    expect(dContention1.sandboxTargetGlobal).toBeLessThanOrEqual(6)
    expect(dContention1.workerBootLimit).toBe(1)

    // Probe 4D (P1-2 C5 Regression): Once contention nodes are already clamped (sandbox=3, bootLimit=1),
    // policy MUST emit null for both knobs to avoid 5s audit storms!
    const dContentionSettled = evaluateResourcePolicy({
      now: 205_000,
      config: cfg,
      state: dContention1.nextState,
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({
          nodeId: 'worker-1',
          cpuPct: 92,
          memPct: 50,
          eventLoopP99Ms: 18,
          metadata: { maxConcurrentBoots: 1 },
        }),
        makeHb({
          nodeId: 'worker-2',
          cpuPct: 92,
          memPct: 50,
          eventLoopP99Ms: 16,
          metadata: { maxConcurrentBoots: 1 },
        }),
        makeHb({
          nodeId: 'sandbox-1',
          nodeRole: 'sandbox',
          cpuPct: 92,
          memPct: 50,
          activeSandboxes: 3,
          metadata: { limits: { maxConcurrentGlobal: 3, maxConcurrentPerUser: 2 } },
        }),
      ],
    })
    expect(dContentionSettled.regime).toBe('contention')
    expect(dContentionSettled.sandboxTargetGlobal).toBeNull()
    expect(dContentionSettled.workerBootLimit).toBeNull()

    // Regime C: Worker sustained high EL p99 -> reclaim Sandbox slots to base & scale Worker UP + trigger soft rebalance
    let sWorkerUp = createInitialPolicyState()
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
    const tick1 = evaluateResourcePolicy({
      now: 300_000,
      config: cfg,
      state: sWorkerUp,
      autoscaledWorkerIds: [],
      nodes: wNodes,
    })
    expect(tick1.regime).toBe('worker_pressure')
    expect(tick1.scaleWorker).toBe('none')
    expect(tick1.sandboxTargetGlobal).toBe(6)
    sWorkerUp = tick1.nextState

    const tick2 = evaluateResourcePolicy({
      now: 305_000,
      config: cfg,
      state: sWorkerUp,
      autoscaledWorkerIds: [],
      nodes: wNodes,
    })
    expect(tick2.regime).toBe('worker_pressure')
    expect(tick2.scaleWorker).toBe('up')
    expect(tick2.rebalanceSourceNodeId).toBe('worker-1')

    // Probe 4A (P0-3 / INV-1 C5 Regression): Autoscaled worker-3 with activeAgents=2 MUST NEVER be selected for scale-down!
    let sActiveVictim = createInitialPolicyState()
    const activeWorker3Nodes = [
      makeHb({ nodeId: 'worker-1', cpuPct: 12, memPct: 25, eventLoopP99Ms: 4, activeUsers: 0, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-2', cpuPct: 12, memPct: 25, eventLoopP99Ms: 5, activeUsers: 0, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-3', cpuPct: 15, memPct: 25, eventLoopP99Ms: 6, activeUsers: 2, activeAgents: 2 }),
    ]
    for (let i = 0; i < 4; i++) {
      const d = evaluateResourcePolicy({
        now: 350_000 + i * 5_000,
        config: cfg,
        state: sActiveVictim,
        autoscaledWorkerIds: ['worker-3'],
        nodes: activeWorker3Nodes,
      })
      expect(d.scaleWorker).toBe('none')
      expect(d.drainTargetNodeId).toBeUndefined()
      sActiveVictim = d.nextState
    }

    // Probe 4B (P1-1 C5 Regression): Idle cluster (running=0, queued=0) carrying stale queueWaitP95Ms=600
    // MUST stay in balanced (NOT deadlocked in sandbox_pressure) and allow worker scale-down!
    let sStaleWait = createInitialPolicyState()
    const idleStaleNodes = [
      makeHb({ nodeId: 'worker-1', cpuPct: 12, memPct: 25, eventLoopP99Ms: 4, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-2', cpuPct: 12, memPct: 25, eventLoopP99Ms: 5, activeUsers: 1, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-3', cpuPct: 10, memPct: 25, eventLoopP99Ms: 3, activeUsers: 0, activeAgents: 0 }),
      makeHb({
        nodeId: 'sandbox-1',
        nodeRole: 'sandbox',
        cpuPct: 10,
        memPct: 25,
        activeSandboxes: 0,
        sandboxQueued: 0,
        metadata: { limits: { maxConcurrentGlobal: 6, maxConcurrentPerUser: 3 }, queueWaitP95Ms: 600 },
      }),
    ]
    const staleTick1 = evaluateResourcePolicy({
      now: 400_000,
      config: cfg,
      state: sStaleWait,
      autoscaledWorkerIds: ['worker-3'],
      nodes: idleStaleNodes,
    })
    expect(staleTick1.regime).toBe('balanced')
    expect(staleTick1.nextState.lowWorkerTicks).toBe(1)
    const staleTick2 = evaluateResourcePolicy({
      now: 405_000,
      config: cfg,
      state: staleTick1.nextState,
      autoscaledWorkerIds: ['worker-3'],
      nodes: idleStaleNodes,
    })
    expect(staleTick2.regime).toBe('balanced')
    expect(staleTick2.scaleWorker).toBe('down')
    expect(staleTick2.drainTargetNodeId).toBe('worker-3')

    // Probe 4C (P1-2 C5 Regression): Asymmetric idle sandboxes (6 vs 3) MUST converge back to base (6)
    const asymDecision = evaluateResourcePolicy({
      now: 450_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', cpuPct: 12, memPct: 25, eventLoopP99Ms: 4, activeUsers: 0, activeAgents: 0 }),
        makeHb({
          nodeId: 'sandbox-1',
          nodeRole: 'sandbox',
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { limits: { maxConcurrentGlobal: 6 } },
        }),
        makeHb({
          nodeId: 'sandbox-2',
          nodeRole: 'sandbox',
          activeSandboxes: 0,
          sandboxQueued: 0,
          metadata: { limits: { maxConcurrentGlobal: 3 } },
        }),
      ],
    })
    expect(asymDecision.regime).toBe('balanced')
    expect(asymDecision.sandboxTargetGlobal).toBe(5)
  })

  it('2. DockerSocketNodeScaler enforces INV-2, validates index (Probe 4F), clones Binds+Mounts+Healthcheck (Probe 7), and matches labeled containers first', async () => {
    const missingScaler = new DockerSocketNodeScaler({ socketPath: '/tmp/nonexistent-dsh-docker.sock' })
    const avail = await missingScaler.isAvailable()
    expect(avail.available).toBe(false)
    expect((avail.reason ?? '').length).toBeGreaterThan(0)

    // Probe 4F (P1-5): NaN / non-integer / out-of-range worker indices rejected immediately
    for (const badIdx of [Number.NaN, 2, 0, -1, 3.5, 51]) {
      const r = await missingScaler.scaleUpWorker(badIdx)
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/INVALID_WORKER_INDEX/)
    }

    // INV-2: Protected base nodes unconditionally refused
    for (const protectedId of ['worker-1', 'worker-2', 'sandbox-1', 'sandbox-2']) {
      const res = await missingScaler.scaleDownWorker(protectedId)
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/REFUSED_PROTECTED_BASE_NODE/i)
    }

    // Probe 7: Mock Unix-domain Docker Engine socket testing BOTH scaleUpWorker (Binds + Mounts + Healthcheck)
    // AND scaleDownWorker (labeled container prioritized over unlabeled collision; unlabeled alone refused)
    const fakeSock = path.join(tmpDir, 'fake-docker.sock')
    const dockerCalls: string[] = []
    const capturedCreateBodies: Array<{
      Healthcheck?: { Test?: string[] }
      Labels?: Record<string, string>
      HostConfig?: {
        Binds?: string[]
        Mounts?: Array<{ Source?: string; Target?: string }>
        CgroupParent?: string
        CpusetCpus?: string
        Memory?: number
        MemoryReservation?: number
        OomScoreAdj?: number
        PidsLimit?: number
        CpuShares?: number
        NanoCpus?: number
        Ulimits?: Array<{ Name: string; Soft: number; Hard: number }>
      }
    }> = []

    const fakeDocker = http.createServer((req, res) => {
      dockerCalls.push(`${req.method} ${req.url}`)
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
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
                Id: 'tpl_worker1',
                Names: ['/deploy-worker-1-1'],
                Labels: { 'com.docker.compose.service': 'worker-1', 'com.docker.compose.project': 'deploy' },
                State: 'running',
              },
              {
                Id: 'deadbeef1234',
                Names: ['/deploy-worker-3-1'],
                Labels: { 'com.docker.compose.service': 'worker-3' }, // intentionally missing dsh.autoscaled=true!
                State: 'running',
              },
              {
                Id: 'unlabeled_w4',
                Names: ['/deploy-worker-4-manual'],
                Labels: { 'dsh.node_id': 'worker-4' }, // unlabeled collision listed FIRST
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
        if (req.method === 'GET' && req.url === '/containers/tpl_worker1/json') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              Id: 'tpl_worker1',
              Config: {
                Image: 'dsh-server:v2',
                Cmd: ['node', 'apps/worker/dist/server.js'],
                WorkingDir: '/app',
                Env: ['DATABASE_URL=postgres://pg/dsh', 'DSH_NODE_ID=worker-1'],
                Labels: { 'com.docker.compose.project': 'deploy' },
              },
              HostConfig: {
                NetworkMode: 'deploy_default',
                Binds: ['/host/extra:/extra:ro'],
                Mounts: [{ Type: 'volume', Source: 'deploy_dsh_data', Target: '/var/lib/dsh-server', ReadOnly: false }],
                CgroupParent: 'dsh-elastic.slice',
                CpusetCpus: '1-3,5-7',
                Memory: 1932735283,
                MemoryReservation: 536870912,
                OomScoreAdj: 0,
                PidsLimit: 512,
                CpuShares: 1024,
                Ulimits: [{ Name: 'nofile', Soft: 65535, Hard: 65535 }],
              },
              NetworkSettings: { Networks: { deploy_default: { NetworkID: 'net1' } } },
            }),
          )
          return
        }
        if (req.method === 'POST' && req.url?.startsWith('/containers/create')) {
          capturedCreateBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ Id: 'new_elastic_w5' }))
          return
        }
        if (req.method === 'POST' && req.url === '/containers/new_elastic_w5/start') {
          res.writeHead(204)
          res.end()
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
    })
    await new Promise<void>((resolve) => fakeDocker.listen(fakeSock, () => resolve()))
    try {
      const fakeScaler = new DockerSocketNodeScaler({ socketPath: fakeSock })

      // Probe 7 & ISO-3: scaleUpWorker(5) preserves BOTH Binds AND Mounts, Healthcheck,
      // AND hard resource isolation (CgroupParent, CpusetCpus, Memory, MemoryReservation, OomScoreAdj, PidsLimit, Ulimits)!
      const upRes = await fakeScaler.scaleUpWorker(5)
      expect(upRes.ok).toBe(true)
      expect(upRes.nodeId).toBe('worker-5')
      expect(upRes.port).toBe(3085)
      const capturedCreateBody = capturedCreateBodies[0]
      expect(capturedCreateBody?.HostConfig?.Binds).toEqual(['/host/extra:/extra:ro'])
      expect(capturedCreateBody?.HostConfig?.Mounts?.[0]?.Target).toBe('/var/lib/dsh-server')
      expect(capturedCreateBody?.HostConfig?.CgroupParent).toBe('dsh-elastic.slice')
      expect(capturedCreateBody?.HostConfig?.CpusetCpus).toBe('1-3,5-7')
      expect(capturedCreateBody?.HostConfig?.Memory).toBe(1932735283)
      expect(capturedCreateBody?.HostConfig?.MemoryReservation).toBe(536870912)
      expect(capturedCreateBody?.HostConfig?.OomScoreAdj).toBe(0)
      expect(capturedCreateBody?.HostConfig?.PidsLimit).toBe(512)
      expect(capturedCreateBody?.HostConfig?.Ulimits).toEqual([{ Name: 'nofile', Soft: 65535, Hard: 65535 }])
      expect(capturedCreateBody?.Healthcheck?.Test?.join(' ')).toContain('3085/health')
      expect(capturedCreateBody?.Labels?.['dsh.autoscaled']).toBe('true')

      // Unlabeled worker-3 refused
      const refuseUnlabeled = await fakeScaler.scaleDownWorker('worker-3')
      expect(refuseUnlabeled.ok).toBe(false)
      expect(refuseUnlabeled.error).toMatch(/dsh\.autoscaled=true|not an autoscaled/i)

      // Labeled worker-4 matched FIRST despite unlabeled collision listed before it
      const allowAutoscaled = await fakeScaler.scaleDownWorker('worker-4')
      expect(allowAutoscaled.ok).toBe(true)
      expect(dockerCalls.some((c) => c.includes('/containers/cafe567890ab/stop'))).toBe(true)
      expect(dockerCalls.some((c) => c.startsWith('DELETE /containers/cafe567890ab'))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => fakeDocker.close(() => resolve()))
    }
  })

  it('3. ClusterResourceCoordinator prevents concurrent scaleUp/tickOnce races (Probe 6A/6B), aborts scaleDown on active drain timeout (P0-3), clamps config (Probe 4E), and formats Prometheus 0.0.4 (Probe 5)', async () => {
    const bus = new RedisClusterBus(REDIS_URL)
    let listLiveCalls = 0
    const origListLive = bus.listLiveNodes.bind(bus)
    bus.listLiveNodes = async (role) => {
      listLiveCalls++
      await new Promise((r) => setTimeout(r, 40))
      return origListLive(role)
    }

    // Stub Worker `/internal/status`, `/internal/drain`, `/internal/resume` for P0-3 drain-timeout abort test
    const busyWorkerPort = await freePort()
    let drainCalls = 0
    let resumeCalls = 0
    const busyWorkerSrv = http.createServer((req, res) => {
      if (req.url === '/internal/drain') {
        drainCalls++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === '/internal/resume') {
        resumeCalls++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === '/internal/status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        // Keep reporting activeAgents=1 past drain timeout -> INV-1 MUST abort scaleDownWorker!
        res.end(JSON.stringify({ nodeId: 'worker-3', status: 'draining', activeAgents: 1, activeUsers: 1 }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => busyWorkerSrv.listen(busyWorkerPort, '127.0.0.1', () => resolve()))

    const scaleUpCalls: number[] = []
    const scaleDownCalls: string[] = []
    const fakeScaler: ElasticNodeScaler = {
      isAvailable: async () => ({ available: true, socketPath: '/fake.sock' }),
      listAutoscaledWorkers: async (): Promise<AutoscaledContainerInfo[]> => [
        { containerId: 'cid-w3', name: 'deploy-worker-3-elastic', nodeId: 'worker-3', role: 'worker', state: 'running' },
      ],
      scaleUpWorker: async (idx) => {
        scaleUpCalls.push(idx)
        await new Promise((r) => setTimeout(r, 60))
        return { ok: true, nodeId: `worker-${idx}`, containerId: `cid-w${idx}`, port: 3080 + idx }
      },
      scaleDownWorker: async (id) => {
        scaleDownCalls.push(id)
        return { ok: true, nodeId: id, containerId: 'cid-w3' }
      },
    }

    const coord = new ClusterResourceCoordinator({
      bus,
      store,
      scaler: fakeScaler,
      controlPlaneNodeId: 'cp-unit-test',
      initialConfig: { enabled: false, minWorkers: 2, maxWorkers: 5 },
      scaleDownDrainTimeoutMs: 180,
      drainPollIntervalMs: 40,
    })

    try {
      // Probe 4E: updateConfig cross-field clamping
      const clamped = coord.updateConfig({
        minWorkers: 5,
        maxWorkers: 3,
        sandboxMinSlots: 10,
        sandboxBaseSlots: 6,
        sandboxMaxSlots: 8,
        sandboxPerUserMin: 5,
        sandboxPerUserMax: 2,
      })
      expect(clamped.maxWorkers).toBeGreaterThanOrEqual(clamped.minWorkers)
      expect(clamped.sandboxBaseSlots).toBeGreaterThanOrEqual(clamped.sandboxMinSlots)
      expect(clamped.sandboxMaxSlots).toBeGreaterThanOrEqual(clamped.sandboxBaseSlots)
      expect(clamped.sandboxPerUserMax).toBeGreaterThanOrEqual(clamped.sandboxPerUserMin)

      coord.updateConfig({ minWorkers: 2, maxWorkers: 5, sandboxMinSlots: 3, sandboxBaseSlots: 6, sandboxMaxSlots: 12 })

      // Probe 6B (P1-2): Cold-start concurrent tickOnce() deduplicates to 1 listLiveNodes() call
      listLiveCalls = 0
      await Promise.all([coord.tickOnce(), coord.tickOnce()])
      expect(listLiveCalls).toBe(1)

      // Probe 6A (P1-2): Concurrent manualScaleWorker('up') invokes scaler.scaleUpWorker ONLY ONCE
      const [r1, r2] = await Promise.all([
        coord.manualScaleWorker('up', undefined, 'race_1'),
        coord.manualScaleWorker('up', undefined, 'race_2'),
      ])
      expect(scaleUpCalls.length).toBe(1)
      expect([r1.ok, r2.ok].sort()).toEqual([false, true])

      // P0-3 (INV-1): manualScaleWorker('down', 'worker-3') while worker-3 still has activeAgents=1 after drain timeout
      // MUST abort container deletion, call /internal/resume, and return ok=false!
      await bus.publishHeartbeat(
        makeHb({
          nodeId: 'worker-3',
          endpointUrl: `http://127.0.0.1:${busyWorkerPort}`,
          activeAgents: 1,
          activeUsers: 1,
        }),
        20,
      )
      const downRes = await coord.manualScaleWorker('down', 'worker-3', 'test_active_abort')
      expect(downRes.ok).toBe(false)
      expect(downRes.error).toMatch(/DRAIN_TIMEOUT_ACTIVE_TURNS/)
      expect(drainCalls).toBe(1)
      expect(resumeCalls).toBeGreaterThanOrEqual(1)
      expect(scaleDownCalls).toEqual([])

      // Probe 5 (P1-3): Strict Prometheus 0.0.4 contiguous metric family validation across multi-node cluster
      const status = await coord.getStatus(false)
      const promText = renderPrometheusMetrics(
        [
          makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 22, eventLoopP99Ms: 9 }),
          makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: Number.POSITIVE_INFINITY, eventLoopP99Ms: 14 }),
          makeHb({
            nodeId: 'sandbox-1',
            nodeRole: 'sandbox',
            activeSandboxes: 2,
            sandboxQueued: 1,
            metadata: { limits: { maxConcurrentGlobal: 8 }, queueWaitP95Ms: 55 },
          }),
          makeHb({
            nodeId: 'sandbox-2',
            nodeRole: 'sandbox',
            activeSandboxes: 1,
            sandboxQueued: 0,
            metadata: { limits: { maxConcurrentGlobal: 6 }, queueWaitP95Ms: 10 },
          }),
          makeHb({
            nodeId: 'gateway-1',
            nodeRole: 'gateway',
            metadata: { totalLoadShed: 3, totalLoginRateLimited: 7 },
          }),
        ],
        status,
      )
      assertValidPrometheus004(promText)
    } finally {
      coord.stop()
      await bus.removeNode('worker-3')
      await bus.close()
      await new Promise<void>((resolve) => busyWorkerSrv.close(() => resolve()))
    }
  })

  it('4. Control Plane HTTP exposes valid Prometheus /metrics, Admin /api/ops/autoscale* CRUD, CSRF Origin guard (P1-5), and ops login rate limit (P2-4)', async () => {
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
      autoscaleConfig: { enabled: false },
    })

    const bus = new RedisClusterBus(REDIS_URL)
    const testSbxId = `sbx-b2-metrics-${crypto.randomBytes(3).toString('hex')}`
    const testWorkerId = `worker-b2-metrics-${crypto.randomBytes(3).toString('hex')}`
    try {
      await bus.publishHeartbeat(
        makeHb({
          nodeId: testWorkerId,
          nodeRole: 'worker',
          activeUsers: 2,
          activeAgents: 1,
        }),
        20,
      )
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

      // 1. Standard Prometheus `/metrics` endpoint passes strict 0.0.4 contiguous grouping check
      const mRes = await fetch(`http://127.0.0.1:${port}/metrics`)
      expect(mRes.status).toBe(200)
      const mText = await mRes.text()
      assertValidPrometheus004(mText)
      expect(mText).toContain(testSbxId)

      // 2. Unauthenticated `/api/ops/autoscale` rejected with 403
      const unauth = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`)
      expect(unauth.status).toBe(403)

      // 3. P1-5 CSRF check: Cross-origin mutating `/api/ops/autoscale` rejected with 403 even with valid admin cookie
      const crossOriginPatch = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`, {
        method: 'PATCH',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
          origin: 'https://evil-attacker.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxWorkers: 1 }),
      })
      expect(crossOriginPatch.status).toBe(403)

      // 4. Same-origin Admin `PATCH /api/ops/autoscale` succeeds
      const patchRes = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale`, {
        method: 'PATCH',
        headers: {
          cookie: `dsh_session=${encodeURIComponent(adminToken)}`,
          origin: `http://127.0.0.1:${port}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxWorkers: 4, sandboxMaxSlots: 10 }),
      })
      expect(patchRes.status).toBe(200)
      const patchJson = (await patchRes.json()) as { config: { maxWorkers: number; sandboxMaxSlots: number } }
      expect(patchJson.config.maxWorkers).toBe(4)
      expect(patchJson.config.sandboxMaxSlots).toBe(10)

      // 5. Admin `POST /api/ops/autoscale/tick` runs policy evaluation
      const tickRes = await fetch(`http://127.0.0.1:${port}/api/ops/autoscale/tick`, {
        method: 'POST',
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(tickRes.status).toBe(200)
      expect(((await tickRes.json()) as { ok: boolean }).ok).toBe(true)

      // 6. P2-4: `/api/ops/auth/login` enforces per-IP 429 burst protection
      let saw429 = false
      for (let i = 0; i < 12; i++) {
        const lr = await fetch(`http://127.0.0.1:${port}/api/ops/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.77' },
          body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
        })
        if (lr.status === 429) {
          expect(lr.headers.get('retry-after')).toBe('2')
          saw429 = true
          break
        }
      }
      expect(saw429).toBe(true)

      // 7. Enriched Active Users API, bucketed metrics API, and Light 6-chart Control Plane UI
      const connRes = await fetch(`http://127.0.0.1:${port}/api/ops/connectivity`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(connRes.status).toBe(200)
      const connJson = (await connRes.json()) as {
        activeUsersSummary: { totalRegistered: number; boundUsers: number; onlineWsUsers: number; runningTurnUsers: number }
        activeUsers: unknown[]
      }
      expect(connJson.activeUsersSummary.totalRegistered).toBeGreaterThanOrEqual(1)
      expect(Array.isArray(connJson.activeUsers)).toBe(true)

      const metricsRes = await fetch(`http://127.0.0.1:${port}/api/ops/metrics?range=1h`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(metricsRes.status).toBe(200)
      const metricsJson = (await metricsRes.json()) as { aggregated: boolean; bucketSec: number; llmThroughput: unknown[] }
      expect(metricsJson.aggregated).toBe(true)
      expect(metricsJson.bucketSec).toBe(30)
      expect(Array.isArray(metricsJson.llmThroughput)).toBe(true)

      const opsHtml = await (
        await fetch(`http://127.0.0.1:${port}/ops`, {
          headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
        })
      ).text()
      expect(opsHtml).toContain('data-theme="light"')
      expect(opsHtml).toContain('svgBiz')
      expect(opsHtml).toContain('svgLlm')
      expect(opsHtml).toContain('activeUserKpis')
      expect(opsHtml).toContain('::-webkit-scrollbar')
    } finally {
      await bus.removeNode(testSbxId)
      await bus.removeNode(testWorkerId)
      await bus.close()
      await cp.close()
    }
  })

  it('5. Live LA 8C16G C5 Regressions: idle LRU UserHosts do not trigger Worker scale-up or block scale-down, and findTemplateWorker ignores ad-hoc docker run containers', async () => {
    const cfg = {
      ...readDefaultAutoscaleConfig(),
      minWorkers: 2,
      maxWorkers: 5,
      workerScaleUpUsersPerWorker: 8,
      workerScaleUpConsecutiveTicks: 1,
      workerScaleDownConsecutiveTicks: 2,
      workerScaleUpCooldownMs: 1_000,
      workerScaleDownCooldownMs: 1_000,
    }

    // Idle LRU-cached UserHosts (activeUsers=12, activeWs=0, activeAgents=0, elP99=12ms) MUST stay balanced & NEVER scale up!
    const idleCacheNodes = [
      makeHb({ nodeId: 'worker-1', cpuPct: 8, memPct: 20, eventLoopP99Ms: 12, activeUsers: 12, activeWs: 0, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-2', cpuPct: 8, memPct: 20, eventLoopP99Ms: 12, activeUsers: 12, activeWs: 0, activeAgents: 0 }),
      makeHb({ nodeId: 'worker-3', cpuPct: 6, memPct: 20, eventLoopP99Ms: 10, activeUsers: 0, activeWs: 0, activeAgents: 0 }),
    ]
    const t1 = evaluateResourcePolicy({
      now: 500_000,
      config: cfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: ['worker-3'],
      nodes: idleCacheNodes,
    })
    expect(t1.regime).toBe('balanced')
    expect(t1.scaleWorker).toBe('none')
    expect(t1.nextState.lowWorkerTicks).toBe(1)

    // And calm window MUST scale down idle worker-3 despite 24 warm cached UserHosts (totalWs=0, totalAgents=0)!
    const t2 = evaluateResourcePolicy({
      now: 505_000,
      config: cfg,
      state: t1.nextState,
      autoscaledWorkerIds: ['worker-3'],
      nodes: idleCacheNodes,
    })
    expect(t2.regime).toBe('balanced')
    expect(t2.scaleWorker).toBe('down')
    expect(t2.drainTargetNodeId).toBe('worker-3')

    // findTemplateWorker MUST ignore newest-first ad-hoc `docker run` and autoscaled containers that inherit image compose labels
    const fakeSock = path.join(tmpDir, 'fake-docker-template.sock')
    let createdCmd: string[] | undefined
    let createdServiceLabel: string | undefined
    const fakeDocker = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/_ping') {
          res.writeHead(200)
          res.end('OK')
          return
        }
        if (req.url?.includes('/containers/json')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify([
              // Listed FIRST (newest): ad-hoc docker run benchmark container inheriting image label!
              {
                Id: 'adhoc_bench_runner',
                Names: ['/flamboyant_bench_123'],
                Labels: { 'com.docker.compose.service': 'worker-1', 'com.docker.compose.project': 'deploy' },
                State: 'running',
              },
              // Listed SECOND: autoscaled worker-3
              {
                Id: 'elastic_w3',
                Names: ['/deploy-worker-3-elastic'],
                Labels: { 'dsh.autoscaled': 'true', 'dsh.node_id': 'worker-3', 'com.docker.compose.service': 'worker-1' },
                State: 'running',
              },
              // Listed LAST: genuine compose worker-1 template
              {
                Id: 'real_worker_1',
                Names: ['/deploy-worker-1-1'],
                Labels: {
                  'com.docker.compose.service': 'worker-1',
                  'com.docker.compose.oneoff': 'False',
                  'com.docker.compose.project': 'deploy',
                },
                State: 'running',
              },
            ]),
          )
          return
        }
        if (req.method === 'GET' && req.url === '/containers/real_worker_1/json') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              Id: 'real_worker_1',
              Config: {
                Image: 'dsh-server:v2',
                Cmd: ['node', 'apps/worker/dist/server.js'],
                WorkingDir: '/app',
                Env: ['DSH_NODE_ID=worker-1'],
                Labels: { 'com.docker.compose.project': 'deploy' },
              },
              HostConfig: { NetworkMode: 'deploy_default' },
              NetworkSettings: { Networks: { deploy_default: { NetworkID: 'n1' } } },
            }),
          )
          return
        }
        if (req.method === 'POST' && req.url?.startsWith('/containers/create')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            Cmd?: string[]
            Labels?: Record<string, string>
          }
          createdCmd = body.Cmd
          createdServiceLabel = body.Labels?.['com.docker.compose.service']
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ Id: 'spawned_w4' }))
          return
        }
        if (req.method === 'POST' && req.url === '/containers/spawned_w4/start') {
          res.writeHead(204)
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => fakeDocker.listen(fakeSock, () => resolve()))
    try {
      const scaler = new DockerSocketNodeScaler({ socketPath: fakeSock })
      const up = await scaler.scaleUpWorker(4)
      expect(up.ok).toBe(true)
      expect(createdCmd).toEqual(['node', 'apps/worker/dist/server.js'])
      expect(createdServiceLabel).toBe('worker-4')
    } finally {
      await new Promise<void>((resolve) => fakeDocker.close(() => resolve()))
    }
  })

  it('6. ISO-5 cgroup v2 container CPU parsers and /api/ops/cluster alert separation prevent false Gateway HIGH_CPU alerts', async () => {
    // Pure cgroup v2 & /proc/self/cgroup parsers (ISO-5 + P1-5)
    expect(parseCgroupV2CpuStatUsageUsec('usage_usec 12345678\nuser_usec 9000000\nsystem_usec 3345678\n')).toBe(12345678)
    expect(parseCgroupV2CpuStatUsageUsec('user_usec 100\n')).toBeNull()
    expect(parseProcSelfCgroupV2Path('0::/dsh-protected.slice/docker-abc.scope\n')).toBe('/dsh-protected.slice/docker-abc.scope')
    expect(parseProcSelfCgroupV2Path('0::/\n')).toBe('/')
    expect(parseProcSelfCgroupV2Path('0::/../etc\n')).toBeNull()

    expect(countCpusetSpec('0,4')).toBe(2)
    expect(countCpusetSpec('1-3,5-7')).toBe(6)
    expect(countCpusetSpec('0-7')).toBe(8)
    expect(countCpusetSpec('')).toBeNull()
    expect(countCpusetSpec('bad')).toBeNull()

    expect(parseCgroupV2EffectiveCpus('max 100000\n', '0,4\n', 8)).toBe(2)
    expect(parseCgroupV2EffectiveCpus('120000 100000\n', '0,4\n', 8)).toBe(1.2)
    expect(parseCgroupV2EffectiveCpus('max 100000\n', '1-3,5-7\n', 8)).toBe(6)
    expect(parseCgroupV2EffectiveCpus(null, null, 8)).toBe(8)

    // P1-5 C5 Regression: idle ClusterNodeReporter on non-container Linux host MUST use process.cpuUsage() fallback
    // (NOT host root /sys/fs/cgroup/cpu.stat), staying low (<30%) when idle!
    const idleReporter = new ClusterNodeReporter({
      nodeId: `idle-rep-${crypto.randomBytes(3).toString('hex')}`,
      nodeRole: 'gateway',
      endpointUrl: 'http://127.0.0.1:3080',
      getLiveCounts: () => ({}),
    })
    await idleReporter.pushHeartbeat()
    await new Promise((r) => setTimeout(r, 550))
    const hb2 = await idleReporter.pushHeartbeat()
    await idleReporter.stop()
    expect(hb2.containerCpuPct).toBeDefined()
    expect(hb2.containerCpuPct!).toBeLessThan(40)

    // P2-3 C5 Regression: MemoryReservation omitted when workerMemoryLimitBytes <= template reservation,
    // Init propagated, and CgroupParent/CpusetCpus drift detected by listEnvDriftedWorkers()
    const p23Sock = path.join(tmpDir, 'fake-docker-p23.sock')
    let p23CreatedHostConfig: { Memory?: number; MemoryReservation?: number; Init?: boolean } | undefined
    const p23Docker = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/_ping') {
          res.writeHead(200)
          res.end('OK')
          return
        }
        if (req.url?.includes('/containers/json')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify([
              {
                Id: 'tpl_w1',
                Names: ['/deploy-worker-1-1'],
                Labels: { 'com.docker.compose.service': 'worker-1', 'com.docker.compose.oneoff': 'False' },
                State: 'running',
              },
              {
                Id: 'drifted_w3',
                Names: ['/deploy-worker-3-elastic'],
                Labels: { 'dsh.autoscaled': 'true', 'dsh.node_id': 'worker-3', 'dsh.node_role': 'worker' },
                State: 'running',
              },
            ]),
          )
          return
        }
        if (req.url === '/containers/tpl_w1/json') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              Id: 'tpl_w1',
              Config: { Image: 'dsh-server:v2', Cmd: ['node', 'apps/worker/dist/server.js'], Env: ['DSH_NODE_ID=worker-1'] },
              HostConfig: {
                NetworkMode: 'deploy_default',
                Memory: 1932735283,
                MemoryReservation: 536870912,
                CgroupParent: 'dsh-elastic.slice',
                CpusetCpus: '1-3,5-7',
                Init: true,
              },
              NetworkSettings: { Networks: { deploy_default: { NetworkID: 'n1' } } },
            }),
          )
          return
        }
        if (req.url === '/containers/drifted_w3/json') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              Id: 'drifted_w3',
              Config: { Env: ['DSH_NODE_ID=worker-3'] },
              HostConfig: { CgroupParent: '', CpusetCpus: '' }, // escaped slice!
            }),
          )
          return
        }
        if (req.method === 'POST' && req.url?.startsWith('/containers/create')) {
          p23CreatedHostConfig = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { HostConfig?: typeof p23CreatedHostConfig }).HostConfig
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ Id: 'new_w4' }))
          return
        }
        if (req.method === 'POST' && req.url === '/containers/new_w4/start') {
          res.writeHead(204)
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => p23Docker.listen(p23Sock, () => resolve()))
    try {
      const smallMemScaler = new DockerSocketNodeScaler({
        socketPath: p23Sock,
        workerMemoryLimitBytes: 256 * 1024 * 1024, // smaller than template's 512M reservation!
      })
      const up = await smallMemScaler.scaleUpWorker(4)
      expect(up.ok).toBe(true)
      expect(p23CreatedHostConfig?.Memory).toBe(256 * 1024 * 1024)
      expect(p23CreatedHostConfig?.MemoryReservation).toBeUndefined()
      expect(p23CreatedHostConfig?.Init).toBe(true)

      const drifted = await smallMemScaler.listEnvDriftedWorkers()
      expect(drifted).toContain('worker-3')
    } finally {
      await new Promise<void>((resolve) => p23Docker.close(() => resolve()))
    }

    // End-to-end /api/ops/cluster check: hostCpu=96% from busy elastic sandbox, while gateway-1 containerCpuPct=14% ->
    // MUST emit deduplicated HOST_HIGH_CPU + sandbox HIGH_CPU, and MUST NOT fire false HIGH_CPU on gateway-1!
    const cpPort = await freePort()
    const bus = new RedisClusterBus(REDIS_URL)
    const gwId = `gw-iso5-${crypto.randomBytes(3).toString('hex')}`
    const sbxId = `sbx-iso5-${crypto.randomBytes(3).toString('hex')}`
    const wId = `worker-iso5-${crypto.randomBytes(3).toString('hex')}`
    const legacyId = `worker-legacy-${crypto.randomBytes(3).toString('hex')}`
    const cpNodeId = `cp-iso5-${crypto.randomBytes(3).toString('hex')}`

    const stubScaler: ElasticNodeScaler = {
      isAvailable: async () => ({ available: false, socketPath: '/none', reason: 'unit-test' }),
      listAutoscaledWorkers: async () => [],
      scaleUpWorker: async (i) => ({ ok: false, nodeId: `worker-${i}`, error: 'disabled' }),
      scaleDownWorker: async (id) => ({ ok: false, nodeId: id, error: 'disabled' }),
    }

    const cp = await startControlPlaneServer({
      nodeId: cpNodeId,
      host: '127.0.0.1',
      port: cpPort,
      advertiseUrl: `http://127.0.0.1:${cpPort}`,
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
      dshHome: path.join(tmpDir, 'dsh-home'),
      usersRoot: path.join(tmpDir, 'users'),
      scaler: stubScaler,
      autoscaleConfig: { enabled: false },
    })

    try {
      await bus.publishHeartbeat(
        makeHb({
          nodeId: gwId,
          nodeRole: 'gateway',
          cpuPct: 96.4,
          containerCpuPct: 14.2,
          containerCpuCores: 0.28,
          memPct: 38,
        }),
        20,
      )
      await bus.publishHeartbeat(
        makeHb({
          nodeId: wId,
          nodeRole: 'worker',
          cpuPct: 96.4,
          containerCpuPct: 24.5,
          containerCpuCores: 1.47,
          memPct: 38,
        }),
        20,
      )
      await bus.publishHeartbeat(
        makeHb({
          nodeId: legacyId,
          nodeRole: 'worker',
          cpuPct: 96.4,
          memPct: 38,
        }),
        20,
      )
      await bus.publishHeartbeat(
        makeHb({
          nodeId: sbxId,
          nodeRole: 'sandbox',
          cpuPct: 96.4,
          containerCpuPct: 93.8,
          containerCpuCores: 5.63,
          memPct: 38,
        }),
        20,
      )

      const res = await fetch(`http://127.0.0.1:${cpPort}/api/ops/cluster`, {
        headers: { cookie: `dsh_session=${encodeURIComponent(adminToken)}` },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        alerts: Array<{ code: string; message: string }>
        nodes: Array<{ nodeId: string; cpuPct: number; containerCpuPct?: number; containerCpuCores?: number }>
      }
      const gwNode = body.nodes.find((n) => n.nodeId === gwId)
      expect(gwNode?.cpuPct).toBe(96.4)
      expect(gwNode?.containerCpuPct).toBe(14.2)
      expect(gwNode?.containerCpuCores).toBe(0.28)

      // Deduplicated HOST_HIGH_CPU appears ONCE, sandbox fires HIGH_CPU, gateway does NOT!
      expect(body.alerts.filter((a) => a.code === 'HOST_HIGH_CPU').length).toBe(1)
      expect(body.alerts.some((a) => a.code === 'HIGH_CPU' && a.message.includes(sbxId))).toBe(true)
      expect(body.alerts.some((a) => a.code === 'HIGH_CPU' && a.message.includes(gwId))).toBe(false)

      // Verify Prometheus /metrics includes valid container CPU families AND omits legacy nodes without containerCpuPct (P2-4)
      const metricsRes = await fetch(`http://127.0.0.1:${cpPort}/metrics`)
      expect(metricsRes.status).toBe(200)
      const promText = await metricsRes.text()
      assertValidPrometheus004(promText)
      expect(promText).toContain(`dsh_node_container_cpu_percent{node="${gwId}",role="gateway"} 14.2`)
      expect(promText).toContain(`dsh_node_container_cpu_cores{node="${gwId}",role="gateway"} 0.28`)
      expect(promText).not.toContain(`dsh_node_container_cpu_percent{node="${legacyId}"`)
    } finally {
      await cp.close()
      await bus.removeNode(gwId)
      await bus.removeNode(wId)
      await bus.removeNode(legacyId)
      await bus.removeNode(sbxId)
      await bus.removeNode(cpNodeId)
      await bus.close()
    }
  })

  it('7. Split-VM separateSandboxHost isolates VM-2 Sandbox CPU/RAM from VM-1 Worker scaling gates and preserves remote per-user budgets (P1-4)', () => {
    const splitCfg = readDefaultAutoscaleConfig({
      DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST: 'true',
      DSH_AUTOSCALE_SBX_MIN_SLOTS: '8',
      DSH_AUTOSCALE_SBX_BASE_SLOTS: '12',
      DSH_AUTOSCALE_SBX_MAX_SLOTS: '16',
      DSH_AUTOSCALE_SBX_PER_USER_MIN: '4',
      DSH_AUTOSCALE_SBX_PER_USER_MAX: '6',
      DSH_AUTOSCALE_UP_TICKS: '1',
      DSH_AUTOSCALE_SBX_CONTENTION_TICKS: '1',
    })
    expect(splitCfg.separateSandboxHost).toBe(true)
    expect(splitCfg.sandboxPerUserMin).toBe(4)
    expect(splitCfg.sandboxPerUserMax).toBe(6)

    // Case A: VM-2 Sandboxes saturated (95% CPU / 88% RAM) while VM-1 App host has headroom (42% CPU / 48% RAM)
    // and Workers need scale-up -> VM-1 MUST still scale Worker UP & NOT clamp VM-1 bootLimit, while independently clamping VM-2 Sandboxes!
    const decA = evaluateResourcePolicy({
      now: 100_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'gateway-1', nodeRole: 'gateway', cpuPct: 42, memPct: 48 }),
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 42, memPct: 48, eventLoopP99Ms: 115, activeAgents: 14, activeUsers: 12 }),
        makeHb({ nodeId: 'worker-2', nodeRole: 'worker', cpuPct: 42, memPct: 48, eventLoopP99Ms: 105, activeAgents: 12, activeUsers: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          cpuPct: 95,
          memPct: 88,
          activeSandboxes: 12,
          metadata: { limits: { maxConcurrentGlobal: 12 } },
        }),
      ],
    })
    expect(decA.regime).toBe('worker_pressure')
    expect(decA.scaleWorker).toBe('up')
    expect(decA.workerBootLimit).toBeNull()
    expect(decA.sandboxTargetGlobal).toBe(10)
    expect(decA.sandboxTargetPerUser).toBe(4)
    expect(decA.metrics.hostCpuPct).toBe(42)
    expect(decA.metrics.sandboxHostCpuPct).toBe(95)

    // Case B: VM-1 App host in contention (91% CPU / 65% RAM, Workers calm) while VM-2 Sandboxes are calm (25% CPU)
    // -> VM-1 clamps workerBootLimit=1 WITHOUT throttling VM-2's dedicated Sandboxes!
    const decB = evaluateResourcePolicy({
      now: 100_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 91, memPct: 65, eventLoopP99Ms: 18, activeAgents: 2, activeUsers: 2 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          cpuPct: 25,
          memPct: 30,
          activeSandboxes: 6,
          metadata: { limits: { maxConcurrentGlobal: 12 } },
        }),
      ],
    })
    expect(decB.regime).toBe('contention')
    expect(decB.scaleWorker).toBe('none')
    expect(decB.workerBootLimit).toBe(1)
    expect(decB.sandboxTargetGlobal).toBeNull()

    // Case C: VM-1 Workers busy AND VM-2 Sandboxes queued with plenty of VM-2 headroom (38% CPU / 40% RAM)
    // -> VM-2 expands Sandbox slots (12 -> 14, perUser=6) simultaneously without waiting on VM-1!
    const decC = evaluateResourcePolicy({
      now: 100_000,
      config: splitCfg,
      state: createInitialPolicyState(),
      autoscaledWorkerIds: [],
      nodes: [
        makeHb({ nodeId: 'worker-1', nodeRole: 'worker', cpuPct: 50, memPct: 50, eventLoopP99Ms: 95, activeAgents: 12, activeUsers: 10 }),
        makeHb({
          nodeId: 'sandbox-heavy-1',
          nodeRole: 'sandbox',
          cpuPct: 38,
          memPct: 40,
          activeSandboxes: 10,
          sandboxQueued: 4,
          metadata: { limits: { maxConcurrentGlobal: 12 } },
        }),
      ],
    })
    expect(decC.sandboxTargetGlobal).toBe(14)
    expect(decC.sandboxTargetPerUser).toBe(6)
  })
})
