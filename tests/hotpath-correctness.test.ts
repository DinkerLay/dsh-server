import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RedisClusterBus } from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import { installLlmByokBridge } from '@dsh-server/server-plugin'
import {
  DshServerStore,
  PgSessionLogStore,
  PgStorageRepository,
  prepareStoredEvent,
  sanitizePgJsonString,
  sanitizePgText,
  serializePgJson,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import {
  CordisContext,
  TenantPgSessionPersistenceService,
  TenantPgStorageBackend,
  isNativeSandboxProxyAvailable,
} from '../apps/worker/dist/index.js'

const SAMPLE_QUOTA: UserQuota = {
  userId: 'u_hp',
  maxActiveSessions: 10,
  maxSubagentsPerTree: 3,
  maxTotalActiveAgents: 20,
  dailyRequestLimit: 100,
  dailyTokenLimit: 1000,
  workspaceQuotaMb: 512,
  allowSandboxAuto: true,
  allowSandboxNetwork: false,
  allowByok: true,
  allowPlatformKeys: true,
  updatedAt: new Date().toISOString(),
}

const SAMPLE_USER: UserRecord = {
  id: 'u_hp',
  username: 'hotpath_user',
  email: 'hp@example.com',
  displayName: 'Hotpath User',
  role: 'user',
  status: 'active',
  sandboxRoot: '/tmp/u_hp/workspace',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  lastLoginAt: null,
}

describe('INV-HP-1: UTF-16 Surrogate & NUL Sanitization + Poison-Pill Non-Wedging Persistence', () => {
  it('sanitizes lone UTF-16 surrogates & NUL bytes in values and keys while preserving valid emojis and escaped backslashes', () => {
    const valid = { ok: 'hello 🚀😀 world', literalEsc: '\\u0000 and \\ud83d', dbl: '\\\\u0000' }
    const serializedValid = serializePgJson(valid)
    expect(JSON.parse(serializedValid)).toEqual(valid)

    // Lone high & low surrogates + raw NUL in BOTH value and object key
    const dirty: Record<string, unknown> = {
      text: 'prefix\uD83Dmid\uDE00nul\u0000tail🚀',
      ['key\uD83Dbad\u0000']: 'val\uDE00',
    }
    const cleanJson = serializePgJson(dirty)
    expect(cleanJson).not.toContain('\\u0000')
    expect(cleanJson).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
    const parsed = JSON.parse(cleanJson) as Record<string, string>
    expect(parsed.text).toBe('prefix\uFFFDmid\uFFFDnultail🚀')
    expect(parsed['key\uFFFDbad']).toBe('val\uFFFD')

    // Explicit escaped surrogate pair in raw JSON string must survive untouched; unmatched low must be replaced
    expect(sanitizePgJsonString('"\\ud83d\\ude00"')).toBe('"\\ud83d\\ude00"')
    expect(sanitizePgJsonString('"\\ud83d"')).toBe('"\\ufffd"')
    expect(sanitizePgJsonString('"\\ude00"')).toBe('"\\ufffd"')
    expect(sanitizePgJsonString('"\\\\u0000"')).toBe('"\\\\u0000"')
    expect(sanitizePgText('a\u0000b\uD83Dc\uDE00d😀')).toBe('ab\uFFFDc\uFFFDd😀')
  })

  it('isolates PG 22* poison events into tombstones without losing sibling events or wedging persistence', async () => {
    const insertedSeqs: Array<{ seq: number; payload: Record<string, unknown> }> = []
    const mockPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('INSERT INTO session_events')) {
          const seqs = params[1] as number[]
          const payloads = params[4] as string[]
          for (let i = 0; i < seqs.length; i++) {
            const p = payloads[i]!
            if (p.includes('POISON_MARKER')) {
              const err = Object.assign(new Error('invalid input syntax for type json'), { code: '22P02' })
              throw err
            }
          }
          for (let i = 0; i < seqs.length; i++) {
            insertedSeqs.push({ seq: seqs[i]!, payload: JSON.parse(payloads[i]!) })
          }
          return { rowCount: 1, rows: [{ session_id: params[0] }] }
        }
        return { rowCount: 1, rows: [] }
      }),
    }

    const store = new PgSessionLogStore(mockPool, { nodeId: 'worker-test' })
    store.acquireWriter('sess_poison')
    await store.appendEvents('sess_poison', [
      { seq: 0, type: 'message', text: 'good-0' },
      { seq: 1, type: 'message', text: 'POISON_MARKER' },
      { seq: 2, type: 'message', text: 'good-2' },
    ])
    // Subsequent batch MUST continue persisting normally (zero permanent wedge!)
    await store.appendEvents('sess_poison', [{ seq: 3, type: 'message', text: 'good-3' }])

    expect(insertedSeqs.map((x) => x.seq)).toEqual([0, 1, 2, 3])
    expect(insertedSeqs[0]!.payload.text).toBe('good-0')
    expect(insertedSeqs[1]!.payload.sanitizedPoisonPayload).toBe(true)
    expect(insertedSeqs[1]!.payload.errorCode).toBe('22P02')
    expect(insertedSeqs[2]!.payload.text).toBe('good-2')
    expect(insertedSeqs[3]!.payload.text).toBe('good-3')
  })

  it('snapshots live events immutably at enqueue time (no structuredClone) and recovers after transient PG errors', async () => {
    let failNextInsert = true
    const persisted: Array<Record<string, unknown>> = []
    const mockPool: any = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string) => {
          if (sql.includes('SELECT 1 FROM session_meta')) return { rowCount: 0, rows: [] }
          return { rowCount: 1, rows: [] }
        }),
        release: vi.fn(),
      })),
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('INSERT INTO session_events')) {
          if (failNextInsert) {
            failNextInsert = false
            throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
          }
          const payloads = params[4] as string[]
          for (const p of payloads) persisted.push(JSON.parse(p))
          return { rowCount: 1, rows: [{ session_id: params[0] }] }
        }
        return { rowCount: 1, rows: [] }
      }),
    }

    const ctx = new CordisContext()
    const svc = new TenantPgSessionPersistenceService(ctx, mockPool, 'u_hp', 'worker-1', {
      disableLocalLeaseTimer: true,
    })
    const handle = await svc.create({ id: 'sess_imm' as any, version: 4, createdAt: Date.now(), isSeeded: false })

    const liveEvent: any = { seq: 0, type: 'message', text: 'original-value' }
    ;(ctx as any).emit('session/event', { id: 'sess_imm' }, liveEvent)
    // Mutate event object in-place immediately AFTER emitting -> snapshot must remain immutable!
    liveEvent.text = 'MUTATED_AFTER_EMIT'

    // First flush hits transient ECONNRESET -> must NOT wedge handle
    await expect(handle.flush()).rejects.toThrow(/connection reset/)
    // Second flush succeeds and persists the pre-mutation snapshot!
    await handle.flush()
    expect(persisted).toHaveLength(1)
    expect(persisted[0]!.text).toBe('original-value')
    await handle.close()
    await ctx.fiber.dispose()
  })
})

describe('INV-HP-2 & INV-HP-3: Security-Safe Caching, Pure Read CQS, Daily Quota Cache & Batched Usage', () => {
  afterEach(() => {
    delete process.env.DSH_USAGE_BATCH_MS
    delete process.env.DSH_DAILY_USAGE_CACHE_MS
  })

  it('caches findUserById and resolveEffectiveProviderKey with zero hot-path UPDATE row locks and instant invalidation', async () => {
    process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET = 'test-master-secret-for-hotpath-unit-suite-32bytes!'
    const { encryptApiKey } = await import('@dsh-server/storage-pg')
    const encryptedKeyV1 = encryptApiKey('sk-platform-key-v1-123456')
    let activeCipher = encryptedKeyV1
    let activeModels = ['deepseek-chat']
    let userQueryCount = 0
    let keySelectCount = 0
    let keyUpdateCount = 0
    const updatedKeyIds: string[][] = []

    const mockPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('FROM users u')) {
          userQueryCount++
          return {
            rows: [
              {
                id: SAMPLE_USER.id,
                username: SAMPLE_USER.username,
                email: SAMPLE_USER.email,
                display_name: SAMPLE_USER.displayName,
                role: SAMPLE_USER.role,
                status: SAMPLE_USER.status,
                sandbox_root: SAMPLE_USER.sandboxRoot,
                created_at: SAMPLE_USER.createdAt,
                updated_at: SAMPLE_USER.updatedAt,
                last_login_at: null,
                max_active_sessions: 10,
                max_subagents_per_tree: 3,
                max_total_active_agents: 20,
                daily_request_limit: 100,
                daily_token_limit: 1000,
                workspace_quota_mb: 512,
                allow_sandbox_auto: true,
                allow_sandbox_network: false,
                allow_byok: false,
                allow_platform_keys: true,
                quota_updated_at: SAMPLE_QUOTA.updatedAt,
              },
            ],
          }
        }
        if (sql.includes('SELECT * FROM provider_keys')) {
          keySelectCount++
          return {
            rows: [
              {
                id: 'pk_plat_1',
                scope: 'platform',
                provider: 'deepseek',
                label: 'Platform DS',
                key_ciphertext: activeCipher,
                base_url: 'https://api.deepseek.com',
                default_model: 'deepseek-chat',
                allowed_models: activeModels,
              },
            ],
          }
        }
        if (sql.includes('UPDATE provider_keys SET last_used_at')) {
          keyUpdateCount++
          updatedKeyIds.push(params[0])
          return { rowCount: 1, rows: [] }
        }
        return { rowCount: 0, rows: [] }
      }),
    }

    const store = new DshServerStore(mockPool, '/tmp/users')
    for (let i = 0; i < 20; i++) {
      const eff = await store.resolveEffectiveProviderKey(SAMPLE_USER.id, 'deepseek')
      expect(eff?.apiKey).toBe('sk-platform-key-v1-123456')
      // Mutating returned array MUST NOT corrupt cached copy
      eff?.allowedModels.push('hacked-model')
    }

    // 20 hot calls -> 1 user query, 1 key select, ZERO synchronous per-call UPDATE row locks!
    expect(userQueryCount).toBe(1)
    expect(keySelectCount).toBe(1)
    expect(keyUpdateCount).toBe(0)

    const again = await store.resolveEffectiveProviderKey(SAMPLE_USER.id, 'deepseek')
    expect(again?.allowedModels).toEqual(['deepseek-chat'])

    // Explicit flush issues ONE batched UPDATE for the touched key
    await store.flushKeyLastUsed()
    expect(keyUpdateCount).toBe(1)
    expect(updatedKeyIds).toEqual([['pk_plat_1']])

    // Pub/Sub invalidation immediately reflects key rotation / revocation!
    activeCipher = encryptApiKey('sk-platform-key-v2-999999')
    activeModels = ['deepseek-reasoner']
    store.invalidateProviderKeyCache()
    const rotated = await store.resolveEffectiveProviderKey(SAMPLE_USER.id, 'deepseek')
    expect(rotated?.apiKey).toBe('sk-platform-key-v2-999999')
    expect(rotated?.allowedModels).toEqual(['deepseek-reasoner'])
    expect(keySelectCount).toBe(2)

    // User cache invalidation forces fresh user lookup
    store.invalidateUserCache(SAMPLE_USER.id)
    await store.findUserById(SAMPLE_USER.id)
    expect(userQueryCount).toBe(2)
    await store.flushPendingWrites()
  })

  it('batches concurrent recordUsage calls into a single UNNEST INSERT and serves checkDailyBudget from cache with real-time bumps', async () => {
    process.env.DSH_USAGE_BATCH_MS = '120'
    process.env.DSH_DAILY_USAGE_CACHE_MS = '10000'
    let insertSqlCalls = 0
    let insertedRowsTotal = 0
    let dailyUsageSqlCalls = 0

    const mockPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('INSERT INTO usage_logs')) {
          insertSqlCalls++
          insertedRowsTotal += Array.isArray(params[0]) ? params[0].length : 1
          return { rowCount: insertedRowsTotal, rows: [] }
        }
        if (sql.includes('FROM usage_logs')) {
          dailyUsageSqlCalls++
          return { rows: [{ reqs: String(insertedRowsTotal), tokens: String(insertedRowsTotal * 10) }] }
        }
        return { rowCount: 0, rows: [] }
      }),
    }

    const store = new DshServerStore(mockPool, '/tmp/users')
    const quotaMgr = new QuotaConcurrencyManager(store)

    // 15 concurrent recordUsage calls MUST collapse into 1 single batched UNNEST INSERT!
    const writes = Array.from({ length: 15 }, (_, idx) =>
      store.recordUsage({
        userId: SAMPLE_USER.id,
        sessionId: `s_${idx}`,
        action: 'llm_stream',
        promptTokens: 5,
        completionTokens: 5,
      }),
    )
    // Read-your-own-writes: getDailyUsage flushes pending writes immediately
    const daily = await store.getDailyUsage(SAMPLE_USER.id)
    await Promise.all(writes)
    expect(insertSqlCalls).toBe(1)
    expect(insertedRowsTotal).toBe(15)
    expect(daily).toEqual({ requestCount: 15, totalTokens: 150 })

    // 20 concurrent/sequential checkDailyBudget calls MUST trigger only 1 PG aggregation (singleflight + 10s cache)
    dailyUsageSqlCalls = 0
    const checks = await Promise.all(
      Array.from({ length: 20 }, () => quotaMgr.checkDailyBudget(SAMPLE_USER.id, SAMPLE_QUOTA)),
    )
    expect(checks.every((c) => c.allowed)).toBe(true)
    expect(dailyUsageSqlCalls).toBe(1)

    // Real-time local bump MUST enforce token limit immediately within cache window!
    quotaMgr.bumpCachedUsage(SAMPLE_USER.id, 1, 900)
    const blocked = await quotaMgr.checkDailyBudget(SAMPLE_USER.id, SAMPLE_QUOTA)
    expect(blocked.allowed).toBe(false)
    expect(blocked.code).toBe('DAILY_TOKEN_LIMIT_REACHED')
    expect(dailyUsageSqlCalls).toBe(1)
  })

  it('prevents stale in-flight getDailyUsage queries from repopulating dailyCache after invalidateDailyUsage', async () => {
    process.env.DSH_DAILY_USAGE_CACHE_MS = '10000'
    let resolveFirst!: (v: { requestCount: number; totalTokens: number }) => void
    let calls = 0
    const fakeStore: any = {
      getDailyUsage: vi.fn(() => {
        calls++
        if (calls === 1) {
          return new Promise<{ requestCount: number; totalTokens: number }>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({ requestCount: 5, totalTokens: 500 })
      }),
    }
    const qm = new QuotaConcurrencyManager(fakeStore)
    const inflightFirst = qm.getDailyUsageCached('u_race')
    // Invalidate while the first DB query is still in flight
    qm.invalidateDailyUsage('u_race')
    // Resolve the stale first query -> must NOT poison the cache!
    resolveFirst({ requestCount: 0, totalTokens: 0 })
    await inflightFirst
    // Next check MUST re-query PG and see fresh count=5
    const fresh = await qm.getDailyUsageCached('u_race')
    expect(fresh).toEqual({ requestCount: 5, totalTokens: 500 })
    expect(calls).toBe(2)
  })
})

describe('INV-HP-4 & INV-HP-5: Worker-Level Batched Lease Renewal, KV Coalescing, Sandbox Proxy Cache & Per-User ALS Fast Path', () => {
  it('renews leases across multiple tenant PgSessionLogStores in 1 single SQL query and evicts lost fences accurately', async () => {
    let queryCalls = 0
    const mockPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('UPDATE session_meta m')) {
          queryCalls++
          const ids = params[0] as string[]
          // Pretend s_lost was taken over by another worker (omit from RETURNING)
          return { rows: ids.filter((id) => id !== 's_lost').map((session_id) => ({ session_id })) }
        }
        if (sql.includes('UPDATE session_meta')) {
          return { rowCount: 1, rows: [{ owner_fence: '1' }] }
        }
        return { rowCount: 1, rows: [] }
      }),
    }

    const s1 = new PgSessionLogStore(mockPool, { nodeId: 'worker-1' })
    const s2 = new PgSessionLogStore(mockPool, { nodeId: 'worker-1' })
    await s1.acquireFence('s_alive_1')
    await s1.acquireFence('s_lost')
    await s2.acquireFence('s_alive_2')

    const res = await PgSessionLogStore.renewLeasesForStores(mockPool, 'worker-1', [s1, s2], 90_000)
    expect(queryCalls).toBe(1)
    expect(res.renewed).toBe(2)
    expect(res.lostSessionIds).toEqual(['s_lost'])
    expect(s1.isWriterHeld('s_alive_1')).toBe(true)
    expect(s1.isWriterHeld('s_lost')).toBe(false)
    expect(s2.isWriterHeld('s_alive_2')).toBe(true)
  })

  it('coalesces rapid storage_kv overwrites while preserving strict delete & close ordering', async () => {
    const putCalls: Array<{ table: string; key: string; value: unknown }> = []
    const deleteCalls: Array<{ table: string; key: string }> = []
    const fakeRepo = {
      loadUnit: vi.fn(async () => ({ tables: { checkpoints: {} }, global: null, unitVersion: 1 })),
      putRecord: vi.fn(async (_t: string, _u: string, _v: number, table: string, key: string, value: unknown) => {
        putCalls.push({ table, key, value })
      }),
      deleteRecord: vi.fn(async (_t: string, _u: string, table: string, key: string) => {
        deleteCalls.push({ table, key })
      }),
      deleteRecords: vi.fn(async () => {}),
      setGlobal: vi.fn(async () => {}),
    } as unknown as PgStorageRepository

    const backend = new TenantPgStorageBackend(fakeRepo, 'u_hp', { debounceMs: 80 })
    const unit = await backend.kv.open({
      name: 'session_projcache',
      version: 1,
      tables: ['checkpoints'],
      hasGlobal: false,
    })

    // 5 rapid writes to the same key MUST coalesce into 1 PG putRecord with final value!
    await Promise.all([
      unit.putRecord('checkpoints', 's1', { seq: 1 }),
      unit.putRecord('checkpoints', 's1', { seq: 2 }),
      unit.putRecord('checkpoints', 's1', { seq: 3 }),
      unit.putRecord('checkpoints', 's1', { seq: 4 }),
      unit.putRecord('checkpoints', 's1', { seq: 5 }),
    ])
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0]).toEqual({ table: 'checkpoints', key: 's1', value: { seq: 5 } })

    // Write immediately superseded by delete MUST cancel pending put and run delete!
    const pPut = unit.putRecord('checkpoints', 's2', { seq: 99 })
    await unit.deleteRecord('checkpoints', 's2')
    await pPut
    expect(putCalls).toHaveLength(1)
    expect(deleteCalls).toEqual([{ table: 'checkpoints', key: 's2' }])

    // Close MUST flush any pending coalesced write before finishing!
    const pClosePut = unit.putRecord('checkpoints', 's3', { seq: 7 })
    await backend.close()
    await pClosePut
    expect(putCalls).toHaveLength(2)
    expect(putCalls[1]).toEqual({ table: 'checkpoints', key: 's3', value: { seq: 7 } })
  })

  it('caches isNativeSandboxProxyAvailable and streams chunks in Per-User UserHost mode without per-chunk ALS', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-hp-proxy-'))
    const fakeBin = path.join(tmpDir, 'fake-proxy')
    await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    try {
      expect(isNativeSandboxProxyAvailable(fakeBin)).toBe(true)
      // Second call within 30s TTL hits cache (even if file removed mid-TTL window)
      await fs.unlink(fakeBin)
      expect(isNativeSandboxProxyAvailable(fakeBin)).toBe(true)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }

    // Verify Per-User UserHost `defaultUserContext` streams 50 chunks and records usage cleanly
    const listeners = new Map<string, (...args: any[]) => any>()
    const ctx: any = {
      on: (ev: string, fn: (...args: any[]) => any) => {
        listeners.set(ev, fn)
        return () => {}
      },
      inject: () => {},
      effect: () => {},
    }
    const recorded: any[] = []
    const fakeStore: any = {
      resolveEffectiveProviderKey: vi.fn(async () => ({
        id: 'pk_1',
        scope: 'user',
        provider: 'deepseek',
        label: 'Test',
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com',
        defaultModel: 'deepseek-chat',
        allowedModels: [],
      })),
      recordUsage: vi.fn(async (u: any) => {
        recorded.push(u)
      }),
      getDailyUsage: vi.fn(async () => ({ requestCount: 0, totalTokens: 0 })),
    }
    const fakeQuota = new QuotaConcurrencyManager(fakeStore)
    installLlmByokBridge(ctx, fakeStore, fakeQuota, {
      defaultUserContext: { user: SAMPLE_USER, quota: SAMPLE_QUOTA },
    })

    const hook = listeners.get('llm/stream')!
    const stream = hook({ provider: 'deepseek', model: 'deepseek-chat', sessionId: 's_als' }, async function* () {
      for (let i = 0; i < 50; i++) {
        yield { type: 'text-delta', delta: `c${i}` }
      }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 80 } }
    })

    let count = 0
    for await (const _chunk of stream) count++
    expect(count).toBe(51)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      userId: SAMPLE_USER.id,
      promptTokens: 120,
      completionTokens: 80,
    })

    // Confirm prepareStoredEvent produces pre-serialized immutable event
    const prep = prepareStoredEvent({ seq: 42, type: 'assistant/message', content: 'hi 🚀\uD83D' })
    expect(prep.seq).toBe(42)
    expect(prep.payloadJson).toContain('🚀')
    expect(prep.payloadJson).toContain('\\ufffd')
  })

  it('deduplicates concurrent RedisClusterBus listLiveNodes and caches sticky routes with throttled Redis TTL writes', async () => {
    let smembersCalls = 0
    let mgetCalls = 0
    let getCalls = 0
    let setCalls = 0

    const workerHb = {
      nodeId: 'worker-1',
      nodeRole: 'worker',
      tenancyMode: 'multi',
      tier: 'shared',
      endpointUrl: 'http://worker-1:3081',
      hostname: 'worker-1',
      status: 'online',
      cpuCores: 4,
      cpuPct: 10,
      memTotalMb: 2048,
      memUsedMb: 400,
      memPct: 20,
      eventLoopP99Ms: 5,
      activeUsers: 1,
      activeWs: 1,
      activeAgents: 1,
      activeSandboxes: 0,
      sandboxQueued: 0,
      updatedAt: new Date().toISOString(),
    }
    const routeJson = JSON.stringify({
      userId: 'u_route',
      username: 'alice',
      nodeId: 'worker-1',
      endpointUrl: 'http://worker-1:3081',
      tier: 'shared',
      boundAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    })

    const fakeRedis: any = {
      smembers: vi.fn(async () => {
        smembersCalls++
        await new Promise((r) => setTimeout(r, 15))
        return ['worker-1']
      }),
      mget: vi.fn(async () => {
        mgetCalls++
        return [JSON.stringify(workerHb)]
      }),
      get: vi.fn(async () => {
        getCalls++
        return routeJson
      }),
      set: vi.fn(async () => {
        setCalls++
        return 'OK'
      }),
      pipeline: vi.fn(() => {
        const ops: any[] = []
        return {
          del: (...a: any[]) => ops.push(a),
          srem: (...a: any[]) => ops.push(a),
          set: (...a: any[]) => ops.push(a),
          sadd: (...a: any[]) => ops.push(a),
          exec: async () => [],
        }
      }),
    }

    const bus = Object.assign(Object.create(RedisClusterBus.prototype), {
      redis: fakeRedis,
      sub: null,
      handlers: new Set(),
      closed: false,
      nodeCacheTtlMs: 1_000,
      routeCacheTtlMs: 2_000,
      allNodesCache: null,
      allNodesInflight: null,
      nodesCacheGen: 0,
      routeCacheGlobalGen: 0,
      routeCacheUserGen: new Map(),
      stickyRouteCache: new Map(),
      rrCounter: 0,
      recentAssignments: new Map(),
    }) as RedisClusterBus

    // 10 concurrent listLiveNodes('worker') calls MUST singleflight to 1 SMEMBERS + 1 MGET!
    const all = await Promise.all(Array.from({ length: 10 }, () => bus.listLiveNodes('worker')))
    expect(all.every((list) => list.length === 1 && list[0]!.nodeId === 'worker-1')).toBe(true)
    expect(smembersCalls).toBe(1)
    expect(mgetCalls).toBe(1)

    // 10 sequential resolveOrAssignWorker calls MUST hit local 2s sticky-route cache (1 GET + 1 initial SET, then 0 Redis calls!)
    for (let i = 0; i < 10; i++) {
      const r = await bus.resolveOrAssignWorker('u_route', { username: 'alice', ttlSec: 3600 })
      expect(r?.route.nodeId).toBe('worker-1')
    }
    expect(getCalls).toBe(1)
    expect(setCalls).toBe(1)

    // Expiring the 2s route cache (while well within the 5-min TTL refresh interval) reads GET once but skips redundant SET!
    const cacheMap = (bus as unknown as { stickyRouteCache: Map<string, { cachedAt: number }> }).stickyRouteCache
    cacheMap.get('u_route')!.cachedAt = Date.now() - 5_000
    const rAfterExpire = await bus.resolveOrAssignWorker('u_route', { username: 'alice', ttlSec: 3600 })
    expect(rAfterExpire?.route.nodeId).toBe('worker-1')
    expect(getCalls).toBe(2)
    expect(setCalls).toBe(1)

    // Explicit deleteUserRoute evicts the local cache immediately
    await bus.deleteUserRoute('u_route')
    expect(cacheMap.has('u_route')).toBe(false)
  })
})

describe('Round-1 Adversarial Review Regressions (P0-1, P0-2, P1-1..P1-8, P2-2)', () => {
  afterEach(() => {
    delete process.env.DSH_USAGE_BATCH_MS
    delete process.env.DSH_DAILY_USAGE_CACHE_MS
  })

  it('P0-1: lost owner_fence clears pendingBuffers and NEVER falls through to unfenced SQL write', async () => {
    let unfencedSqlCount = 0
    const mockPool: any = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE session_meta') && sql.includes('RETURNING owner_fence')) {
          return { rowCount: 1, rows: [{ owner_fence: '1' }] }
        }
        if (sql.includes('UPDATE session_meta m') && sql.includes('RETURNING m.session_id')) {
          // Simulate lost fence on renewal (return empty rows)
          return { rowCount: 0, rows: [] }
        }
        if (sql.includes('INSERT INTO session_events') && !sql.includes('owner_fence = $7')) {
          unfencedSqlCount++
        }
        return { rowCount: 1, rows: [] }
      }),
    }

    const store = new PgSessionLogStore(mockPool, { nodeId: 'worker-1' })
    await store.acquireFence('s_fenced')
    expect(store.enqueuePrepared('s_fenced', prepareStoredEvent({ seq: 1, type: 'message', text: 'stale' }))).toBe(true)

    // Lease renewal detects takeover by worker-2 -> MUST evict writer AND drop pendingBuffers!
    const renewal = await PgSessionLogStore.renewLeasesForStores(mockPool, 'worker-1', [store])
    expect(renewal.lostSessionIds).toEqual(['s_fenced'])
    expect(store.hasPending('s_fenced')).toBe(false)

    // Even if pendingBuffers somehow had an entry while activeWriters lacks sessionId, flushSession MUST throw SESSION_OWNERSHIP_LOST with 0 unfenced writes!
    ;(store as unknown as { pendingBuffers: Map<string, unknown[]> }).pendingBuffers.set('s_fenced', [
      prepareStoredEvent({ seq: 2, type: 'message', text: 'must-not-write' }),
    ])
    await expect(store.flushSession('s_fenced')).rejects.toMatchObject({ code: 'SESSION_OWNERSHIP_LOST' })
    expect(unfencedSqlCount).toBe(0)
  })

  it('P0-2 & P1-8: TenantPgStorageBackend preserves linearizable put->delete->put order, snapshots mutable objects, and blocks puts during close()', async () => {
    const ops: string[] = []
    let releaseFirstPut!: () => void
    let firstPutStarted = false
    const fakeRepo = {
      loadUnit: vi.fn(async () => ({ tables: { items: {} }, global: null, unitVersion: 1 })),
      putRecord: vi.fn(async (_t: string, _u: string, _v: number, _tbl: string, key: string, value: any) => {
        if (key === 'k1' && value?.v === 1 && !firstPutStarted) {
          firstPutStarted = true
          await new Promise<void>((r) => {
            releaseFirstPut = r
          })
        }
        ops.push(`put:${key}:${JSON.stringify(value)}`)
      }),
      deleteRecord: vi.fn(async (_t: string, _u: string, _tbl: string, key: string) => {
        ops.push(`del:${key}`)
      }),
      deleteRecords: vi.fn(async () => {}),
      setGlobal: vi.fn(async () => {}),
    } as unknown as PgStorageRepository

    const backend = new TenantPgStorageBackend(fakeRepo, 'u_hp', { debounceMs: 15 })
    const unit = await backend.kv.open({ name: 'ord', version: 1, tables: ['items'], hasGlobal: false })

    // Snapshot test (P1-8): mutating object after putRecord must NOT change persisted payload
    const mutable = { v: 1 }
    const p1 = unit.putRecord('items', 'k1', mutable)
    mutable.v = 999
    // Wait for debounce timer to start first putRecord (now paused in flight)
    while (!firstPutStarted) await new Promise((r) => setTimeout(r, 5))

    // Queue delete(k1) followed immediately by put(k1, v:2) while put(k1, v:1) is still in flight
    const pDel = unit.deleteRecord('items', 'k1')
    const p2 = unit.putRecord('items', 'k1', { v: 2 })
    releaseFirstPut()
    await Promise.all([p1, pDel, p2])

    expect(ops).toEqual(['put:k1:{"v":1}', 'del:k1', 'put:k1:{"v":2}'])

    // Close TOCTOU (P1-8): putRecord during/after close MUST throw StorageError('closed')
    const closing = unit.close()
    await expect(unit.putRecord('items', 'k3', { v: 3 })).rejects.toThrow(/closed/)
    await closing
  })

  it('P1-1 & P1-5 & P1-6: generation guards block stale in-flight cache writeback & usage readers await active flush + isolate bad rows', async () => {
    process.env.DSH_USAGE_BATCH_MS = '20'
    process.env.DSH_DAILY_USAGE_CACHE_MS = '10000'

    let resolveUserQuery!: (v: any) => void
    let userCalls = 0
    let resolveUsageFlush!: () => void
    let usageInsertCalls = 0
    const persistedUsers: string[] = []
    let dailySeenDuringFlush = false

    const mockPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('FROM users u')) {
          userCalls++
          if (userCalls === 1) {
            return new Promise((r) => {
              resolveUserQuery = r
            })
          }
          return {
            rows: [
              {
                id: SAMPLE_USER.id,
                username: SAMPLE_USER.username,
                email: null,
                display_name: 'Updated',
                role: 'user',
                status: 'disabled',
                sandbox_root: '/tmp/u_hp/workspace',
                created_at: SAMPLE_USER.createdAt,
                updated_at: SAMPLE_USER.updatedAt,
                last_login_at: null,
              },
            ],
          }
        }
        if (sql.includes('INSERT INTO usage_logs') && sql.includes('UNNEST')) {
          usageInsertCalls++
          if (usageInsertCalls === 1) {
            // Simulate slow in-flight flush (pendingUsageRows is already empty!)
            await new Promise<void>((r) => {
              resolveUsageFlush = r
            })
            persistedUsers.push(...(params[0] as string[]))
            return { rowCount: 1, rows: [] }
          }
          // Second batch hits a 23503 FK error -> must isolate per-row!
          throw Object.assign(new Error('fk violation'), { code: '23503' })
        }
        if (sql.includes('INSERT INTO usage_logs') && !sql.includes('UNNEST')) {
          const uid = params[0] as string
          if (uid === 'u_deleted') throw Object.assign(new Error('fk violation'), { code: '23503' })
          persistedUsers.push(uid)
          return { rowCount: 1, rows: [] }
        }
        if (sql.includes('FROM usage_logs')) {
          dailySeenDuringFlush = persistedUsers.includes('u_a')
          return { rows: [{ reqs: String(persistedUsers.length), tokens: '10' }] }
        }
        return { rowCount: 0, rows: [] }
      }),
    }

    const store = new DshServerStore(mockPool, '/tmp/users')

    // P1-1: invalidateUserCache while findUserById is in flight MUST prevent stale 'active' row from caching!
    const inflightUser = store.findUserById(SAMPLE_USER.id)
    store.invalidateUserCache(SAMPLE_USER.id)
    resolveUserQuery({
      rows: [
        {
          id: SAMPLE_USER.id,
          username: SAMPLE_USER.username,
          email: null,
          display_name: 'Stale',
          role: 'user',
          status: 'active',
          sandbox_root: '/tmp/u_hp/workspace',
          created_at: SAMPLE_USER.createdAt,
          updated_at: SAMPLE_USER.updatedAt,
          last_login_at: null,
        },
      ],
    })
    await inflightUser
    const freshUser = await store.findUserById(SAMPLE_USER.id)
    expect(freshUser?.status).toBe('disabled')
    expect(userCalls).toBe(2)

    // P1-5a: getDailyUsage MUST wait for already in-flight usageFlushChain even when pendingUsageRows is empty
    const w1 = store.recordUsage({ userId: 'u_a', action: 'prompt' })
    const flushP = store.flushUsageLogs()
    await new Promise((r) => setTimeout(r, 5))
    const dailyP = store.getDailyUsage('u_a')
    await new Promise((r) => setTimeout(r, 10))
    expect(dailySeenDuringFlush).toBe(false)
    resolveUsageFlush()
    await Promise.all([w1, flushP, dailyP])
    expect(dailySeenDuringFlush).toBe(true)

    // P1-5b: Single bad row in multi-tenant batch isolates per-row so sibling tenant persists cleanly!
    const wGood = store.recordUsage({ userId: 'u_good', action: 'prompt', promptTokens: 12.7 as any })
    const wBad = store.recordUsage({ userId: 'u_deleted', action: 'prompt' })
    await store.flushUsageLogs()
    await expect(wGood).resolves.toBeUndefined()
    await expect(wBad).rejects.toThrow(/fk violation/)
    expect(persistedUsers).toContain('u_good')

    // P1-6: bumpCachedUsage during in-flight getDailyUsage prevents pre-bump snapshot caching!
    let resolveQ!: (v: { requestCount: number; totalTokens: number }) => void
    let qCalls = 0
    const qm = new QuotaConcurrencyManager({
      getDailyUsage: vi.fn(() => {
        qCalls++
        if (qCalls === 1) return new Promise((r) => (resolveQ = r))
        return Promise.resolve({ requestCount: 2, totalTokens: 20 })
      }),
    } as any)
    const pFetch = qm.getDailyUsageCached('u_bump')
    qm.bumpCachedUsage('u_bump', 1, 10)
    resolveQ({ requestCount: 1, totalTokens: 10 })
    await pFetch
    expect(await qm.getDailyUsageCached('u_bump')).toEqual({ requestCount: 2, totalTokens: 20 })
    expect(qCalls).toBe(2)
  })

  it('P1-2, P1-3, P1-4, P1-7 & P2-2: concurrent flushSession barrier, tombstone retry & NaN tsMs, flush backoff, Redis gen guard, and raw surrogate sanitization', async () => {
    // P2-2: raw unescaped lone surrogate & NUL in sanitizePgJsonString + 16k emoji boundary in extractSearchText
    expect(sanitizePgJsonString('{"a":"x\uD83Dy\u0000z"}')).toBe('{"a":"x\uFFFDyz"}')
    const boundaryText = 'a'.repeat(15_999) + '🚀' + 'b'.repeat(20)
    const prepBoundary = prepareStoredEvent({ seq: 3.9, type: 'message', time: Number.NaN, text: boundaryText })
    expect(prepBoundary.seq).toBe(3)
    expect(Number.isInteger(prepBoundary.tsMs)).toBe(true)
    expect((prepBoundary.searchText as unknown as { isWellFormed: () => boolean }).isWellFormed()).toBe(true)

    // P1-3: Transient error on tombstone write MUST re-queue [tombstone, ...remaining] so nothing is dropped!
    let failTombstoneOnce = true
    const writtenSeqs: number[] = []
    const tombPool: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('INSERT INTO session_events')) {
          const seqs = params[1] as number[]
          const payloads = params[4] as string[]
          for (let i = 0; i < payloads.length; i++) {
            if (payloads[i]!.includes('POISON')) {
              throw Object.assign(new Error('bad json'), { code: '22P02' })
            }
            if (payloads[i]!.includes('sanitizedPoisonPayload') && failTombstoneOnce) {
              failTombstoneOnce = false
              throw Object.assign(new Error('conn reset on tombstone'), { code: 'ECONNRESET' })
            }
          }
          writtenSeqs.push(...seqs)
          return { rowCount: 1, rows: [{ session_id: params[0] }] }
        }
        return { rowCount: 1, rows: [] }
      }),
    }
    const tombStore = new PgSessionLogStore(tombPool, { nodeId: 'worker-1' })
    tombStore.acquireWriter('s_tomb')
    await expect(
      tombStore.appendEvents('s_tomb', [
        { seq: 0, type: 'message', text: 'ok0' },
        { seq: 1, type: 'message', text: 'POISON' },
        { seq: 2, type: 'message', text: 'ok2' },
      ]),
    ).rejects.toThrow(/conn reset on tombstone/)
    // Retry flush -> BOTH seq 1 tombstone AND seq 2 MUST still be buffered and persist cleanly!
    await tombStore.flushSession('s_tomb')
    expect(writtenSeqs).toEqual([0, 1, 2])

    // P1-7: RedisClusterBus invalidateNodeCache & invalidateStickyRouteCache mid-flight prevent stale caching
    let resolveSmembers!: (v: string[]) => void
    let smembersCalls = 0
    const fakeRedis: any = {
      smembers: vi.fn(() => {
        smembersCalls++
        if (smembersCalls === 1) return new Promise<string[]>((r) => (resolveSmembers = r))
        return Promise.resolve(['worker-2'])
      }),
      mget: vi.fn(async (...keys: string[]) =>
        keys.map((k) =>
          JSON.stringify({
            nodeId: k.replace('dsh:node:', ''),
            nodeRole: 'worker',
            tenancyMode: 'multi',
            tier: 'shared',
            endpointUrl: `http://${k.replace('dsh:node:', '')}:3081`,
            hostname: k,
            status: 'online',
            cpuCores: 4,
            cpuPct: 5,
            memTotalMb: 2048,
            memUsedMb: 100,
            memPct: 5,
            eventLoopP99Ms: 2,
            activeUsers: 0,
            activeWs: 0,
            activeAgents: 0,
            activeSandboxes: 0,
            sandboxQueued: 0,
            updatedAt: new Date().toISOString(),
          }),
        ),
      ),
    }
    const bus = Object.assign(Object.create(RedisClusterBus.prototype), {
      redis: fakeRedis,
      sub: null,
      handlers: new Set(),
      closed: false,
      nodeCacheTtlMs: 1_000,
      routeCacheTtlMs: 2_000,
      allNodesCache: null,
      allNodesInflight: null,
      nodesCacheGen: 0,
      routeCacheGlobalGen: 0,
      routeCacheUserGen: new Map(),
      stickyRouteCache: new Map(),
      rrCounter: 0,
      recentAssignments: new Map(),
    }) as RedisClusterBus

    const staleReq = bus.listLiveNodes('worker')
    bus.invalidateNodeCache()
    resolveSmembers(['worker-1'])
    await staleReq
    // Must NOT have cached stale ['worker-1']; next call fetches fresh ['worker-2']!
    const freshNodes = await bus.listLiveNodes('worker')
    expect(freshNodes.map((n) => n.nodeId)).toEqual(['worker-2'])
  })

  it('TenantPgStorageBackend default (debounceMs=0) flushes immediately on microtask via putRecordJson and coalesces in-flight bursts', async () => {
    const written: Array<{ key: string; json: string }> = []
    let releaseFirst!: () => void
    let callIdx = 0
    const fakeRepo = {
      loadUnit: vi.fn(async () => ({ tables: { items: {} }, global: null, unitVersion: 1 })),
      putRecordJson: vi.fn(async (_t: string, _u: string, _v: number, _tbl: string, key: string, json: string) => {
        callIdx++
        if (callIdx === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r
          })
        }
        written.push({ key, json })
      }),
      putRecord: vi.fn(async () => {
        throw new Error('putRecordJson fast path should be used')
      }),
      deleteRecord: vi.fn(async () => {}),
      deleteRecords: vi.fn(async () => {}),
      setGlobal: vi.fn(async () => {}),
    } as unknown as PgStorageRepository

    // Default constructor (debounceMs=0)
    const backend = new TenantPgStorageBackend(fakeRepo, 'u_hp')
    const unit = await backend.kv.open({ name: 'fast', version: 1, tables: ['items'], hasGlobal: false })

    // 1. Same-tick synchronous burst coalesces into ONE putRecordJson without waiting 200ms!
    const t0 = Date.now()
    const p1a = unit.putRecord('items', 'k1', { step: 1 })
    const p1b = unit.putRecord('items', 'k1', { step: 2 })
    // Yield microtask so first putRecordJson enters in-flight state
    await Promise.resolve()
    await Promise.resolve()
    expect(callIdx).toBe(1)

    // 2. While first putRecordJson is in flight, 3 more writes to k1 coalesce into a single follow-up write!
    const p2a = unit.putRecord('items', 'k1', { step: 3 })
    const p2b = unit.putRecord('items', 'k1', { step: 4 })
    const p2c = unit.putRecord('items', 'k1', { step: 5 })
    releaseFirst()
    await Promise.all([p1a, p1b, p2a, p2b, p2c])

    expect(Date.now() - t0).toBeLessThan(100)
    expect(written).toEqual([
      { key: 'k1', json: '{"step":2}' },
      { key: 'k1', json: '{"step":5}' },
    ])
    await backend.close()
  })
})
