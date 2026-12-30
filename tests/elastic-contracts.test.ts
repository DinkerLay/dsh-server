import { describe, expect, it } from 'vitest'
import {
  RedisClusterBus,
  type ClusterControlEvent,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import { SandboxExecutionQueue } from '@dsh-server/quota'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'

function makeNode(overrides: Partial<LiveNodeHeartbeat>): LiveNodeHeartbeat {
  const now = new Date().toISOString()
  return {
    nodeId: 'node-1',
    nodeRole: 'worker',
    tenancyMode: 'multi',
    tier: 'shared',
    endpointUrl: 'http://127.0.0.1:3101',
    hostname: 'test-host',
    status: 'online',
    cpuCores: 8,
    cpuPct: 20,
    load1m: 0.5,
    memTotalMb: 16384,
    memUsedMb: 2048,
    memPct: 12.5,
    nodeRssMb: 180,
    eventLoopP99Ms: 5,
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

describe('Block 0 Contract-Change: SandboxExecutionQueue.updateLimits & ClusterControlEvent / pickLeastLoadedNode', () => {
  it('immediately drains queued global and per-user waiters when SandboxExecutionQueue.updateLimits raises limits, clamps upper ceilings, and safely throttles new admits when lowered', async () => {
    const queue = new SandboxExecutionQueue({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 10,
      queueTimeoutMs: 5_000,
    })

    expect(typeof queue.updateLimits).toBe('function')

    const rel1 = await queue.acquire('user-a')
    expect(queue.getSnapshot().running).toBe(1)

    let u2Granted = false
    const u2Promise = queue.acquire('user-b').then((rel) => {
      u2Granted = true
      return rel
    })

    let u1SecondGranted = false
    const u1SecondPromise = queue.acquire('user-a').then((rel) => {
      u1SecondGranted = true
      return rel
    })

    await new Promise((r) => setTimeout(r, 25))
    expect(u2Granted).toBe(false)
    expect(u1SecondGranted).toBe(false)
    expect(queue.getSnapshot().queued).toBe(2)

    // Raise global limit from 1 -> 2: user-b must immediately wake up, while user-a's 2nd slot stays queued (perUser=1)
    const afterGlobalRaise = queue.updateLimits({ maxConcurrentGlobal: 2 })
    expect(afterGlobalRaise.maxConcurrentGlobal).toBe(2)
    expect(afterGlobalRaise.maxConcurrentPerUser).toBe(1)

    const rel2 = await Promise.race([
      u2Promise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('user-b did not wake immediately')), 200)),
    ])
    expect(u2Granted).toBe(true)
    expect(u1SecondGranted).toBe(false)
    expect(queue.getSnapshot().running).toBe(2)
    expect(queue.getSnapshot().queued).toBe(1)

    // Raise both global -> 3 and perUser -> 2: user-a's 2nd slot must immediately wake up
    const afterPerUserRaise = queue.updateLimits({ maxConcurrentGlobal: 3, maxConcurrentPerUser: 2 })
    expect(afterPerUserRaise.maxConcurrentGlobal).toBe(3)
    expect(afterPerUserRaise.maxConcurrentPerUser).toBe(2)

    const rel3 = await Promise.race([
      u1SecondPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('user-a 2nd slot did not wake immediately')), 200)),
    ])
    expect(u1SecondGranted).toBe(true)
    expect(queue.getSnapshot().running).toBe(3)
    expect(queue.getSnapshot().queued).toBe(0)

    // Invalid inputs (0, negative, NaN) must be safely ignored without corrupting limits
    const afterInvalid = queue.updateLimits({
      maxConcurrentGlobal: 0,
      maxConcurrentPerUser: -5,
      maxQueuedGlobal: Number.NaN,
      queueTimeoutMs: 50,
    })
    expect(afterInvalid.maxConcurrentGlobal).toBe(3)
    expect(afterInvalid.maxConcurrentPerUser).toBe(2)
    expect(afterInvalid.maxQueuedGlobal).toBe(10)

    // Upper-bound ceilings prevent runaway configuration (P2-1)
    const afterHuge = queue.updateLimits({
      maxConcurrentGlobal: 999999,
      maxConcurrentPerUser: 999999,
      maxQueuedGlobal: 999999,
    })
    expect(afterHuge.maxConcurrentGlobal).toBeLessThanOrEqual(64)
    expect(afterHuge.maxConcurrentPerUser).toBeLessThanOrEqual(32)
    expect(afterHuge.maxQueuedGlobal).toBeLessThanOrEqual(1024)

    // Lowering limit below active running (3 -> 1) must not crash running slots, but block new admissions until drained
    queue.updateLimits({ maxConcurrentGlobal: 1 })
    let u3Granted = false
    const u3Promise = queue.acquire('user-c').then((rel) => {
      u3Granted = true
      return rel
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(u3Granted).toBe(false)

    // Release 2 of 3 -> still running=1 (== limit 1), u3 still waits
    rel1()
    rel2()
    await new Promise((r) => setTimeout(r, 25))
    expect(u3Granted).toBe(false)

    // Release last slot -> running drops to 0 -> u3 immediately granted
    rel3()
    const rel4 = await Promise.race([
      u3Promise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('user-c did not wake after drain')), 200)),
    ])
    expect(u3Granted).toBe(true)
    rel4()
    expect(queue.getSnapshot().running).toBe(0)
  })

  it('pickLeastLoadedNode avoids high eventLoopP99Ms Workers and avoids queued/high-utilization Sandboxes (including flat metadata fallback)', async () => {
    const bus = new RedisClusterBus(REDIS_URL)
    try {
      // 1. Workers with identical user/agent/cpu counts, but worker-1 has eventLoopP99Ms=180ms vs worker-2=8ms
      const workers: LiveNodeHeartbeat[] = [
        makeNode({
          nodeId: 'worker-1',
          nodeRole: 'worker',
          activeUsers: 4,
          activeAgents: 2,
          cpuPct: 25,
          eventLoopP99Ms: 180,
        }),
        makeNode({
          nodeId: 'worker-2',
          nodeRole: 'worker',
          activeUsers: 4,
          activeAgents: 2,
          cpuPct: 25,
          eventLoopP99Ms: 8,
        }),
      ]
      for (let i = 0; i < 20; i++) {
        const picked = bus.pickLeastLoadedNode(workers, undefined, `user-${i}`)
        expect(picked?.nodeId).toBe('worker-2')
      }

      // 2. Sandboxes: sandbox-1 has active=3/3 (100% utilized) + sandboxQueued=2; sandbox-2 has active=3/12 (25% utilized) + queued=0
      const sandboxes: LiveNodeHeartbeat[] = [
        makeNode({
          nodeId: 'sandbox-1',
          nodeRole: 'sandbox',
          activeSandboxes: 3,
          sandboxQueued: 2,
          cpuPct: 30,
          metadata: { limits: { maxConcurrentGlobal: 3, maxConcurrentPerUser: 2 } },
        }),
        makeNode({
          nodeId: 'sandbox-2',
          nodeRole: 'sandbox',
          activeSandboxes: 3,
          sandboxQueued: 0,
          cpuPct: 30,
          metadata: { limits: { maxConcurrentGlobal: 12, maxConcurrentPerUser: 4 } },
        }),
      ]
      for (let i = 0; i < 20; i++) {
        const picked = bus.pickLeastLoadedNode(sandboxes, undefined, `sbx-${i}`)
        expect(picked?.nodeId).toBe('sandbox-2')
      }

      // 3. Even with flat metadata.maxConcurrentGlobal (P2-3) and sandboxQueued=0, 100%-utilized loses to 25%-utilized
      const sandboxesFlatMeta: LiveNodeHeartbeat[] = [
        makeNode({
          nodeId: 'sandbox-1',
          nodeRole: 'sandbox',
          activeSandboxes: 3,
          sandboxQueued: 0,
          cpuPct: 25,
          metadata: { maxConcurrentGlobal: 3 },
        }),
        makeNode({
          nodeId: 'sandbox-2',
          nodeRole: 'sandbox',
          activeSandboxes: 3,
          sandboxQueued: 0,
          cpuPct: 25,
          metadata: { maxConcurrentGlobal: 12 },
        }),
      ]
      for (let i = 0; i < 20; i++) {
        const picked = bus.pickLeastLoadedNode(sandboxesFlatMeta, undefined, `sbx-nq-${i}`)
        expect(picked?.nodeId).toBe('sandbox-2')
      }
    } finally {
      await bus.close()
    }
  })

  it('publishes and delivers the 3 new ClusterControlEvent variants over real Redis Pub/Sub', async () => {
    const bus = new RedisClusterBus(REDIS_URL)
    const received: ClusterControlEvent[] = []
    try {
      const unsub = bus.onControl((ev) => {
        received.push(ev)
      })
      // Allow subscription handshake to complete
      await new Promise((r) => setTimeout(r, 150))

      await bus.publishControl({
        type: 'set_sandbox_limits',
        sandboxNodeId: 'sandbox-1',
        maxConcurrentGlobal: 10,
        maxConcurrentPerUser: 4,
        reason: 'worker_idle_yield_to_sandbox',
      })
      await bus.publishControl({
        type: 'set_worker_boot_limit',
        nodeId: 'worker-1',
        maxConcurrentBoots: 1,
        reason: 'host_contention_throttle',
      })
      await bus.publishControl({
        type: 'soft_rebalance_idle',
        sourceNodeId: 'worker-1',
        maxUsers: 3,
        reason: 'worker_scaled_out',
      })

      const deadline = Date.now() + 2_000
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      unsub()

      const sbxEv = received.find((e) => e.type === 'set_sandbox_limits')
      const bootEv = received.find((e) => e.type === 'set_worker_boot_limit')
      const rebalEv = received.find((e) => e.type === 'soft_rebalance_idle')

      expect(sbxEv).toMatchObject({
        type: 'set_sandbox_limits',
        sandboxNodeId: 'sandbox-1',
        maxConcurrentGlobal: 10,
        maxConcurrentPerUser: 4,
        reason: 'worker_idle_yield_to_sandbox',
      })
      expect(typeof sbxEv?.ts).toBe('number')

      expect(bootEv).toMatchObject({
        type: 'set_worker_boot_limit',
        nodeId: 'worker-1',
        maxConcurrentBoots: 1,
        reason: 'host_contention_throttle',
      })
      expect(rebalEv).toMatchObject({
        type: 'soft_rebalance_idle',
        sourceNodeId: 'worker-1',
        maxUsers: 3,
        reason: 'worker_scaled_out',
      })
    } finally {
      await bus.close()
    }
  })
})
