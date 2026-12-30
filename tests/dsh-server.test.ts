import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildOpenUiSystemPrompt,
  OPENUI_COMPONENT_NAMES,
  sanitizeOpenUiUrl,
  validateOpenUiProgram,
} from '@dsh-server/feature-openui'
import {
  compileClientPluginSource,
  PluginCompileError,
  USER_PLUGIN_TEMPLATES,
} from '@dsh-server/plugin-compiler'
import { QuotaConcurrencyManager, SandboxExecutionQueue } from '@dsh-server/quota'
import {
  assertPathInsideRoot,
  isBwrapAvailable,
  runInUserSandbox,
  SandboxContainmentError,
} from '@dsh-server/sandbox'
import {
  applyUiRoleGate,
  assertPublicFetchUrl,
  buildUserClientPluginBootId,
  calculateDirectorySizeBytes,
  composeUserBootInjections,
  evaluateMethodPolicy,
  filterStreamFrameForUser,
  installLlmByokBridge,
  runWithUserContext,
  ServerMetricsCollector,
  SIDEBAR_BROWSER_CLIENT_PLUGIN_ID,
  SsrfBlockedError,
  StrictUserSandboxedFileSystem,
} from '@dsh-server/server-plugin'
import {
  createPgPool,
  DEFAULT_USER_FRONTEND_PROFILE,
  DshServerStore,
  PgSessionLogStore,
  runMigrations,
} from '@dsh-server/storage-pg'
import type pg from 'pg'

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'

let pool: pg.Pool
let tmpRoot: string
let dshHome: string
let usersRoot: string
let store: DshServerStore

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-server-test-'))
  dshHome = path.join(tmpRoot, 'dsh-home')
  usersRoot = path.join(dshHome, 'users')
  await fs.mkdir(usersRoot, { recursive: true })
  await fs.writeFile(path.join(dshHome, 'server-secret.json'), JSON.stringify({ apiKey: 'sk-super-secret-host-key' }))

  pool = createPgPool({ connectionString: DATABASE_URL, max: 16 })
  await runMigrations(pool, path.resolve('sql/migrations'))
  // Clean tables for deterministic test run
  await pool.query(
    'TRUNCATE audit_logs, usage_logs, session_events, session_meta, resource_ownership, auth_sessions, invite_codes, user_quotas, users, server_settings RESTART IDENTITY CASCADE',
  )
  store = new DshServerStore(pool, usersRoot)
})

afterAll(async () => {
  await pool?.end()
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
})

describe('PostgreSQL 16 Multi-User Auth, Invite Race Safety & Ownership', () => {
  it('creates admin and user, enforces scrypt auth and instant revocation on disable', async () => {
    const admin = await store.createUser({
      username: 'admin1',
      password: 'strong-password-1',
      role: 'admin',
    })
    expect(admin.role).toBe('admin')
    expect(admin.sandboxRoot).toContain(usersRoot)

    const authed = await store.authenticate('admin1', 'strong-password-1')
    expect(authed?.id).toBe(admin.id)
    expect(await store.authenticate('admin1', 'wrong-pass')).toBeUndefined()

    const user = await store.createUser({
      username: 'alice',
      password: 'alice-password-1',
      role: 'user',
    })
    const sess = await store.createAuthSession({ userId: user.id, ttlSec: 3600 })
    expect((await store.verifyAuthToken(sess.token))?.user.username).toBe('alice')

    // Disabling user MUST immediately invalidate active sessions
    await store.updateUser(user.id, { status: 'disabled' })
    expect(await store.verifyAuthToken(sess.token)).toBeUndefined()
    expect(await store.authenticate('alice', 'alice-password-1')).toBeUndefined()
  })

  it('prevents double-redemption of single-use invite code under 10x concurrency', async () => {
    const admin = (await store.findUserByUsername('admin1'))!
    const invite = await store.createInvite({
      role: 'user',
      maxUses: 1,
      note: 'race-test',
      createdBy: admin.id,
    })

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        store.redeemInviteAndCreateUser({
          code: invite.code,
          username: `racer${i}`,
          password: 'password-1234',
        }),
      ),
    )
    const successes = results.filter((r) => r.status === 'fulfilled')
    const failures = results.filter((r) => r.status === 'rejected')
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(9)
  })

  it('enforces immutable per-user resource ownership for sessions and attachments', async () => {
    const bob = await store.createUser({ username: 'bob', password: 'bob-password-1' })
    const carol = await store.createUser({ username: 'carol', password: 'carol-password-1' })

    await store.claimResource('session', 'sess_bob_1', bob.id)
    // Carol tries to claim Bob's session -> must NOT overwrite
    await store.claimResource('session', 'sess_bob_1', carol.id)

    expect(await store.isResourceOwner('session', 'sess_bob_1', bob.id)).toBe(true)
    expect(await store.isResourceOwner('session', 'sess_bob_1', carol.id)).toBe(false)

    await store.claimResource('attachment', 'att_bob_img1', bob.id)
    expect(await store.getResourceOwner('attachment', 'att_bob_img1')).toBe(bob.id)
  })

  it('persists, forks, and enforces single-writer leases in PostgreSQL PgSessionLogStore', async () => {
    const pgLog = new PgSessionLogStore(pool)
    await pgLog.createSession({ id: 'pg_parent_1', version: 4, createdAt: Date.now() })

    // Duplicate writer must be rejected
    expect(() => pgLog.acquireWriter('pg_parent_1')).toThrow(/already owned/)

    const events = Array.from({ length: 30 }, (_, seq) => ({
      seq,
      type: seq % 2 === 0 ? 'user/message' : 'assistant/message',
      timestamp: Date.now() + seq,
      text: `msg-${seq}`,
    }))
    await pgLog.appendEvents('pg_parent_1', events)
    await pgLog.flushSession('pg_parent_1')

    const readBack = await pgLog.readEvents('pg_parent_1', 0, 100)
    expect(readBack).toHaveLength(30)
    expect(readBack[29]?.seq).toBe(29)

    // Fork at seq 15 with 2 continuation events
    await pgLog.createSession(
      { id: 'pg_child_1', version: 4, isSeeded: true, createdAt: Date.now() },
      {
        inheritedEventCount: 15,
        parentSource: {
          sessionId: 'pg_parent_1',
          endSeq: 15,
          continuation: [
            { seq: 15, type: 'session/end-seed', timestamp: Date.now() },
            { seq: 16, type: 'user/message', timestamp: Date.now(), text: 'forked!' },
          ],
        },
      },
    )
    const childEvents = await pgLog.readEvents('pg_child_1', 0, 100)
    expect(childEvents).toHaveLength(17)
    expect(childEvents[16]?.text).toBe('forked!')

    await pgLog.releaseWriter('pg_parent_1')
    await pgLog.releaseWriter('pg_child_1')
  })
})

describe('Cordis RBAC Lockdown & Sandboxed Full Access Ceiling', () => {
  it('blocks all Cordis/plugin/credentials/host mutations for ordinary users while allowing admins', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const admin = (await store.findUserByUsername('admin1'))!

    const blockedForUsers = [
      'pluginManager.installBundle',
      'pluginManager.setPluginEnabled',
      'pluginMarket.search',
      'pluginInventory.list',
      'dynamicCordisRunner.runHostHalf',
      'credentials.set',
      'credentials.describe',
      'settings.mutate',
      'settings.replace',
      'models.initializeDefaultModel',
      'directoryPicker.pick',
      'desktopFiles.open',
      'cuaAccess.requestPermission',
      'remoteConnection.create',
      'connectors.saveServer',
    ]

    for (const ep of blockedForUsers) {
      expect(evaluateMethodPolicy(bob, bob.quota, ep).allowed, `expected ${ep} denied for user`).toBe(false)
      expect(evaluateMethodPolicy(admin, admin.quota, ep).allowed, `expected ${ep} allowed for admin`).toBe(true)
    }

    // Sandbox-jailed directoryPicker browse & folder creation are allowed for ordinary users
    expect(evaluateMethodPolicy(bob, bob.quota, 'directoryPicker.list').allowed).toBe(true)
    expect(evaluateMethodPolicy(bob, bob.quota, 'directoryPicker.createDirectory').allowed).toBe(true)
  })

  it('hard-blocks danger-full-access and auto, while gating workspace-auto by per-user quota', async () => {
    const bob = (await store.findUserByUsername('bob'))!

    // Host danger-full-access & auto MUST always be blocked
    expect(
      evaluateMethodPolicy(bob, bob.quota, 'permissionPresets.set', { args: [{ preset: 'danger-full-access' }] })
        .allowed,
    ).toBe(false)
    expect(
      evaluateMethodPolicy(bob, bob.quota, 'permissionPresets.set', { args: [{ preset: 'auto' }] }).allowed,
    ).toBe(false)
    expect(
      evaluateMethodPolicy(bob, bob.quota, 'commands.execute', { args: [{ command: '/permission danger-full-access' }] })
        .allowed,
    ).toBe(false)

    // Sandboxed Full Access (workspace-auto) respects allowSandboxAuto flag
    expect(
      evaluateMethodPolicy(bob, { ...bob.quota, allowSandboxAuto: true }, 'permissionPresets.set', {
        args: [{ preset: 'workspace-auto' }],
      }).allowed,
    ).toBe(true)

    expect(
      evaluateMethodPolicy(bob, { ...bob.quota, allowSandboxAuto: false }, 'permissionPresets.set', {
        args: [{ preset: 'workspace-auto' }],
      }).allowed,
    ).toBe(false)
  })
})

describe('Per-User Linux bwrap Sandbox & Strict-Read Containment', () => {
  it('blocks path traversal and symlink escapes in Strict-Read containment', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    await store.ensureUserSandboxDir(bob.sandboxRoot)
    await store.ensureUserSandboxDir(carol.sandboxRoot)

    const carolSecret = path.join(carol.sandboxRoot, 'secret.txt')
    await fs.writeFile(carolSecret, 'CAROL_TOP_SECRET')

    // Direct traversal blocked
    expect(() => assertPathInsideRoot(carolSecret, bob.sandboxRoot)).toThrow(SandboxContainmentError)
    expect(() => assertPathInsideRoot('/etc/passwd', bob.sandboxRoot)).toThrow(SandboxContainmentError)

    // Symlink escape inside Bob's workspace pointing to Carol's secret blocked!
    const evilLink = path.join(bob.sandboxRoot, 'escape-link')
    await fs.symlink(carolSecret, evilLink)
    expect(() => assertPathInsideRoot(evilLink, bob.sandboxRoot)).toThrow(SandboxContainmentError)
    await fs.unlink(evilLink)

    // Valid file inside Bob's workspace allowed
    const validFile = path.join(bob.sandboxRoot, 'hello.ts')
    expect(assertPathInsideRoot(validFile, bob.sandboxRoot)).toBe(validFile)
  })

  it('isolates User A from User B, DSH_HOME, and host env secrets inside real Linux bwrap', async () => {
    expect(isBwrapAvailable()).toBe(true)

    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    await fs.writeFile(path.join(carol.sandboxRoot, 'carol-secret.txt'), 'CAROL_PRIVATE_DATA')

    // Inject fake host secret into process.env to verify --clearenv strips it
    process.env.DEEPSEEK_API_KEY = 'sk-host-secret-must-not-leak'

    // 1. Bob CAN write and execute code inside his own sandboxed workspace
    const writeRun = await runInUserSandbox({
      userWorkspace: bob.sandboxRoot,
      usersRoot,
      dshHome,
      mode: 'workspace-write',
      command: ['/bin/sh', '-c', 'echo "hello-from-bob" > demo.txt && cat demo.txt'],
    })
    expect(writeRun.exitCode).toBe(0)
    expect(writeRun.stdout.trim()).toBe('hello-from-bob')

    // 2. Bob CANNOT read Carol's workspace (masked by --tmpfs)
    const crossRead = await runInUserSandbox({
      userWorkspace: bob.sandboxRoot,
      usersRoot,
      dshHome,
      mode: 'workspace-write',
      command: ['/bin/sh', '-c', `cat "${path.join(carol.sandboxRoot, 'carol-secret.txt')}"`],
    })
    expect(crossRead.exitCode).not.toBe(0)
    expect(crossRead.stdout).not.toContain('CAROL_PRIVATE_DATA')

    // 3. Bob CANNOT read DSH_HOME server secrets
    const homeRead = await runInUserSandbox({
      userWorkspace: bob.sandboxRoot,
      usersRoot,
      dshHome,
      mode: 'workspace-write',
      command: ['/bin/sh', '-c', `cat "${path.join(dshHome, 'server-secret.json')}"`],
    })
    expect(homeRead.exitCode).not.toBe(0)
    expect(homeRead.stdout).not.toContain('sk-super-secret-host-key')

    // 4. Host env secrets MUST NOT leak into Bob's sandbox
    const envCheck = await runInUserSandbox({
      userWorkspace: bob.sandboxRoot,
      usersRoot,
      dshHome,
      mode: 'workspace-write',
      command: ['/bin/sh', '-c', 'env'],
    })
    expect(envCheck.exitCode).toBe(0)
    expect(envCheck.stdout).not.toContain('sk-host-secret-must-not-leak')
    expect(envCheck.stdout).not.toContain('dsh_dev_password')

    // 5. Read-only mode prevents writes even inside Bob's own workspace
    const roWrite = await runInUserSandbox({
      userWorkspace: bob.sandboxRoot,
      usersRoot,
      dshHome,
      mode: 'read-only',
      command: ['/bin/sh', '-c', 'echo nope > blocked.txt'],
    })
    expect(roWrite.exitCode).not.toBe(0)
  })
})

describe('Global & Per-User Concurrency Quotas (Sessions + In-Process Subagents)', () => {
  it('enforces per-user session cap, per-tree subagent cap, and global ceiling', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    const qm = new QuotaConcurrencyManager(store, {
      maxActiveAgents: 5,
      maxWsConnections: 4,
      maxWsPerUser: 2,
    })

    // Bob's quota defaults: 2 active sessions, 3 subagents/tree, 4 total agents
    expect((await qm.admitRootSession(bob, bob.quota, 's1')).allowed).toBe(true)
    expect((await qm.admitRootSession(bob, bob.quota, 's2')).allowed).toBe(true)
    // 3rd root session denied by per-user session cap
    const r3 = await qm.admitRootSession(bob, bob.quota, 's3')
    expect(r3.allowed).toBe(false)
    expect(r3.code).toBe('USER_SESSION_LIMIT_REACHED')

    // Subagents under s1: 2 allowed (brings Bob to 4/4 total agents), 3rd hits user total cap
    expect(qm.admitSubagent(bob, bob.quota, 's1', 'sub1').allowed).toBe(true)
    expect(qm.admitSubagent(bob, bob.quota, 's1', 'sub2').allowed).toBe(true)
    const sub3 = qm.admitSubagent(bob, bob.quota, 's1', 'sub3')
    expect(sub3.allowed).toBe(false)
    expect(sub3.code).toBe('USER_AGENT_LIMIT_REACHED')

    // Carol takes 5th global slot -> succeeds; Carol's 2nd slot hits GLOBAL ceiling (5/5)
    expect((await qm.admitRootSession(carol, carol.quota, 'cs1')).allowed).toBe(true)
    const globalHit = await qm.admitRootSession(carol, carol.quota, 'cs2')
    expect(globalHit.allowed).toBe(false)
    expect(globalHit.code).toBe('GLOBAL_AGENT_LIMIT_REACHED')

    // Release Bob's s1 (also releases sub1 & sub2) -> Carol can now proceed
    qm.releaseRootSession(bob.id, 's1')
    expect((await qm.admitRootSession(carol, carol.quota, 'cs2')).allowed).toBe(true)
  })
})

describe('Encrypted Per-User BYOK & Platform LLM API Key Management (DeepSeek / Claude / Gemini)', () => {
  it('stores keys AES-256-GCM encrypted, enforces user isolation, and resolves BYOK -> Platform fallback', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!

    // Admin adds a Platform shared DeepSeek key
    const platKey = await store.createProviderKey({
      scope: 'platform',
      provider: 'deepseek',
      label: 'Team DeepSeek',
      apiKey: 'sk-platform-deepseek-1234567890',
      defaultModel: 'deepseek-chat',
      isDefault: true,
    })
    expect(platKey.keyHint).toBe('sk-p****7890')

    // Bob adds his own DeepSeek key AND Claude key
    const bobDs = await store.createProviderKey({
      scope: 'user',
      userId: bob.id,
      provider: 'deepseek',
      label: 'Bob Personal DeepSeek',
      apiKey: 'sk-bob-deepseek-abcdef9999',
      defaultModel: 'deepseek-reasoner',
      isDefault: true,
    })
    const bobClaude = await store.createProviderKey({
      scope: 'user',
      userId: bob.id,
      provider: 'anthropic',
      label: 'Bob Claude Sonnet',
      apiKey: 'sk-ant-bob-claude-secret1234',
      defaultModel: 'claude-sonnet-4-20250514',
      isDefault: true,
    })

    // Carol adds her own Gemini key
    await store.createProviderKey({
      scope: 'user',
      userId: carol.id,
      provider: 'gemini',
      label: 'Carol Gemini Pro',
      apiKey: 'AIzaSyCarolGeminiKey998877',
      defaultModel: 'gemini-2.5-pro',
      isDefault: true,
    })

    // Verify raw DB ciphertext is NOT plaintext
    const { rows } = await pool.query<{ key_ciphertext: string }>(
      'SELECT key_ciphertext FROM provider_keys WHERE id = $1',
      [bobClaude.id],
    )
    expect(rows[0]!.key_ciphertext.startsWith('v1:')).toBe(true)
    expect(rows[0]!.key_ciphertext).not.toContain('sk-ant-bob-claude')

    // Verify cross-user isolation: Carol CANNOT delete or update Bob's key or Platform key
    await expect(store.deleteProviderKey(bobDs.id, carol.id, false)).rejects.toThrow(/Access denied/)
    await expect(store.deleteProviderKey(platKey.id, carol.id, false)).rejects.toThrow(/Only administrators/)

    // Verify runtime resolution priority:
    // Bob resolving deepseek -> gets HIS OWN BYOK key (NOT platform)
    const bobEffDs = await store.resolveEffectiveProviderKey(bob.id, 'deepseek')
    expect(bobEffDs?.scope).toBe('user')
    expect(bobEffDs?.apiKey).toBe('sk-bob-deepseek-abcdef9999')

    // Bob resolving anthropic -> gets HIS OWN Claude key
    const bobEffClaude = await store.resolveEffectiveProviderKey(bob.id, 'anthropic')
    expect(bobEffClaude?.scope).toBe('user')
    expect(bobEffClaude?.apiKey).toBe('sk-ant-bob-claude-secret1234')

    // Carol resolving deepseek (she has no personal DeepSeek key) -> falls back to Platform key!
    const carolEffDs = await store.resolveEffectiveProviderKey(carol.id, 'deepseek')
    expect(carolEffDs?.scope).toBe('platform')
    expect(carolEffDs?.apiKey).toBe('sk-platform-deepseek-1234567890')

    // Carol resolving gemini -> gets HER OWN Gemini key!
    const carolEffGem = await store.resolveEffectiveProviderKey(carol.id, 'gemini')
    expect(carolEffGem?.scope).toBe('user')
    expect(carolEffGem?.apiKey).toBe('AIzaSyCarolGeminiKey998877')

    // Carol resolving anthropic -> undefined (Bob's Claude key MUST NEVER leak to Carol!)
    expect(await store.resolveEffectiveProviderKey(carol.id, 'anthropic')).toBeUndefined()
  })
})

describe('P0-1: Runtime BYOK LLM Injection, Real Token Accounting & Daily Token Budget Gate', () => {
  it('injects per-user BYOK keys concurrently across users, logs real tokens to PG, and blocks when dailyTokenLimit exceeded', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    await store.claimResource('session', 'sess_bob_llm', bob.id)
    await store.claimResource('session', 'sess_carol_llm', carol.id)

    const qm = new QuotaConcurrencyManager(store)

    // Minimal mock Cordis context exposing `credentials` + `llm/stream` waterfall
    const listeners = new Map<string, Array<(...args: any[]) => any>>()
    const mockCreds = {
      async resolve(ref: string) {
        return { value: `HOST_FALLBACK_${ref}`, source: 'env' }
      },
      async describe() {
        return { configured: false, writable: false }
      },
      async readRecord() {
        return undefined
      },
      async describeRecord() {
        return { configured: false, writable: false }
      },
    }
    const mockCtx: any = {
      get: (k: string) => (k === 'credentials' ? mockCreds : undefined),
      inject: (_deps: string[], cb: (c: any) => void) => cb(mockCtx),
      effect: () => () => {},
      on: (event: string, fn: (...args: any[]) => any) => {
        const arr = listeners.get(event) ?? []
        arr.push(fn)
        listeners.set(event, arr)
        return () => {}
      },
    }

    installLlmByokBridge(mockCtx, store, qm)
    const llmHook = listeners.get('llm/stream')?.[0]
    expect(llmHook).toBeDefined()

    let upstreamCalls = 0
    const runMockLlmCall = async (sessionId: string, provider: string, model: string) => {
      const seenKeys: Record<string, unknown> = {}
      const chunks: any[] = []
      const stream = llmHook!(
        { sessionId, provider, model },
        () =>
          (async function* () {
            upstreamCalls += 1
            // Simulate async yields inside adapter while resolving per-user credentials
            await new Promise((r) => setTimeout(r, 10))
            seenKeys.deepseek = (await mockCreds.resolve('DEEPSEEK_API_KEY'))?.value
            await new Promise((r) => setTimeout(r, 10))
            seenKeys.anthropic = (await mockCreds.readRecord('llm-pi-ai/anthropic'))?.key
            seenKeys.gemini = (await mockCreds.readRecord('llm-pi-ai/gemini'))?.key
            yield { type: 'text-delta', text: `hello-${sessionId}` }
            yield {
              type: 'usage',
              usage: { inputTokens: 1200, cacheReadTokens: 300, outputTokens: 500 },
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })(),
      )
      for await (const ch of stream) chunks.push(ch)
      return { seenKeys, chunks }
    }

    // Fire Bob and Carol concurrently -> zero cross-user key bleed!
    const [bobRes, carolRes] = await Promise.all([
      runMockLlmCall('sess_bob_llm', 'deepseek', 'deepseek-reasoner'),
      runMockLlmCall('sess_carol_llm', 'gemini', 'gemini-2.5-pro'),
    ])

    expect(bobRes.seenKeys.deepseek).toBe('sk-bob-deepseek-abcdef9999')
    expect(bobRes.seenKeys.anthropic).toBe('sk-ant-bob-claude-secret1234')
    expect(carolRes.seenKeys.deepseek).toBe('sk-platform-deepseek-1234567890')
    expect(carolRes.seenKeys.gemini).toBe('AIzaSyCarolGeminiKey998877')
    expect(carolRes.seenKeys.anthropic).toBeUndefined()

    // Wait briefly for fire-and-forget usage persistence
    await new Promise((r) => setTimeout(r, 80))
    const bobUsage = await store.getUserUsageSummary(bob.id, 7)
    expect(bobUsage.today.promptTokens).toBe(1500)
    expect(bobUsage.today.completionTokens).toBe(500)
    expect(bobUsage.today.totalTokens).toBe(2000)

    // Lower Carol's dailyTokenLimit below her already-consumed 2000 tokens -> next LLM call MUST be gated!
    await store.updateQuota(carol.id, { dailyTokenLimit: 1000 })
    const callsBefore = upstreamCalls
    const gated = await runMockLlmCall('sess_carol_llm', 'gemini', 'gemini-2.5-pro')
    expect(upstreamCalls).toBe(callsBefore)
    expect(gated.chunks[0]?.type).toBe('finish')
    expect(gated.chunks[0]?.reason?.failure?.code).toBe('RATE_LIMIT')
  })
})

describe('P0-2, P0-3, P0-4: Stream Frame Isolation, Frontend UI Role Gate & SSRF Protection', () => {
  it('filters multi-tenant WebSocket stream frames & $events waterfall prompts strictly to owning user', async () => {
    const lookup = {
      ownsSession: async (sid: string) => sid.startsWith('bob_'),
      ownsWorkspace: async (wid: string) => wid.startsWith('ws_bob_'),
    }

    // workspace.follow: strips Carol's workspace and Carol's nested session
    const wsRes = await filterStreamFrameForUser(
      'workspace.follow',
      {
        workspaces: [
          { id: 'ws_bob_1', sessions: ['bob_s1', 'carol_s1'] },
          { id: 'ws_carol_1', sessions: ['carol_s2'] },
        ],
      },
      lookup,
    )
    expect(wsRes.keep).toBe(true)
    expect((wsRes.value as any).workspaces).toEqual([{ id: 'ws_bob_1', sessions: ['bob_s1'] }])

    // sessionStatus.follow: strips Carol's statuses from map
    const stRes = await filterStreamFrameForUser(
      'sessionStatus.follow',
      { statuses: { bob_s1: 'running', carol_s1: 'running' } },
      lookup,
    )
    expect(stRes.keep).toBe(true)
    expect((stRes.value as any).statuses).toEqual({ bob_s1: 'running' })

    // $events.stream: ready frame kept; Bob's waterfall kept; Carol's waterfall dropped!
    expect((await filterStreamFrameForUser('$events.stream', { type: 'ready' }, lookup)).keep).toBe(true)
    expect(
      (await filterStreamFrameForUser('$events.stream', { type: 'waterfall', agentId: 'bob_s1' }, lookup)).keep,
    ).toBe(true)
    expect(
      (await filterStreamFrameForUser('$events.stream', { type: 'waterfall', agentId: 'carol_s1' }, lookup)).keep,
    ).toBe(false)
  })

  it('strips admin-only client plugins from __DSH_BOOT__ for non-admins without mutating shared graph', () => {
    const sharedGraph = {
      entries: [
        { id: '@deepseek-ai/dsh-client-ui-conversation' },
        { id: '@deepseek-ai/dsh-cordis-client-runner' },
        { id: '@deepseek-ai/dsh-client-ui-plugin-manager' },
        { id: '@deepseek-ai/dsh-client-ui-settings-models' },
      ],
    }
    const userTable: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: sharedGraph }]
    const res = applyUiRoleGate(userTable, 'user')
    expect(res.removed).toHaveLength(3)
    expect(userTable[0].value.entries.map((e: any) => e.id)).toEqual(['@deepseek-ai/dsh-client-ui-conversation'])
    // Shared graph MUST remain untouched for admins!
    expect(sharedGraph.entries).toHaveLength(4)

    const adminTable: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: sharedGraph }]
    expect(applyUiRoleGate(adminTable, 'admin').removed).toHaveLength(0)
    expect(adminTable[0].value.entries).toHaveLength(4)
  })

  it('blocks loopback, RFC1918, cloud metadata, IPv6-mapped loopback, non-HTTP schemes, and DNS rebinding in web_fetch', async () => {
    const blockedUrls = [
      'http://127.0.0.1:3080/api/dsh-server/health',
      'http://localhost:5432/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.1/internal',
      'http://172.16.5.4/secret',
      'http://192.168.1.1/admin',
      'http://[::1]:3080/',
      'http://[::ffff:127.0.0.1]/',
      'file:///etc/passwd',
    ]
    for (const u of blockedUrls) {
      await expect(assertPublicFetchUrl(u), `expected SSRF block for ${u}`).rejects.toThrow(SsrfBlockedError)
    }

    // DNS rebinding simulation: public-looking domain resolving to 192.168.1.50
    await expect(
      assertPublicFetchUrl('https://evil-rebind.example.com/data', {
        lookupAll: async () => [{ address: '192.168.1.50' }],
      }),
    ).rejects.toThrow(SsrfBlockedError)

    // Public IP & public DNS answer allowed
    const okIp = await assertPublicFetchUrl('https://8.8.8.8/dns-query')
    expect(okIp.hostname).toBe('8.8.8.8')
    const okDomain = await assertPublicFetchUrl('https://example.com/docs', {
      lookupAll: async () => [{ address: '93.184.216.34' }],
    })
    expect(okDomain.hostname).toBe('example.com')
  })
})

describe('P1-5, P1-6, P1-7: Strict FS Disk Quota & ALS Binding, Sandbox Queue & Account/Workspace Ops', () => {
  it('enforces ALS user containment and workspaceQuotaMb disk quota in StrictUserSandboxedFileSystem', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    await store.ensureUserSandboxDir(bob.sandboxRoot)
    await store.ensureUserSandboxDir(carol.sandboxRoot)
    await fs.writeFile(path.join(carol.sandboxRoot, 'private.txt'), 'CAROL_ONLY')

    // Lightweight mock Context sufficient for Cordis Service base + SandboxedFileSystem
    const mockFsCtx: any = {
      reflect: { provide: () => {} },
      sandboxPolicy: {
        assertWritable: () => {},
        checkWrite: () => ({ allowed: true }),
      },
      provide: () => {},
      set: () => {},
      get: () => undefined,
      effect: () => () => {},
      scope: { effect: () => () => {} },
      on: () => () => {},
      inject: () => {},
    }
    const strictFs = new StrictUserSandboxedFileSystem(mockFsCtx, { cwd: usersRoot, usersRoot })

    // Even if caller passes Carol's workspace as cwd, Bob's ALS context MUST block cross-user read!
    const carolTarget = await strictFs.resolve(path.join(carol.sandboxRoot, 'private.txt'), { cwd: carol.sandboxRoot })
    await expect(
      runWithUserContext({ user: bob, quota: bob.quota }, () => strictFs.readText(carolTarget)),
    ).rejects.toThrow(/denied access outside authenticated user workspace/i)

    // Upward `.git` / `AGENTS.md` stat probes outside sandbox return `undefined` (zero leak, no turn crash)
    const parentGitTarget = await strictFs.resolve(path.join(path.dirname(bob.sandboxRoot), '.git'), {
      cwd: bob.sandboxRoot,
    })
    expect(
      await runWithUserContext({ user: bob, quota: bob.quota }, () => strictFs.stat(parentGitTarget)),
    ).toBeUndefined()
    expect(
      await runWithUserContext({ user: bob, quota: bob.quota }, () => strictFs.stat(carolTarget)),
    ).toBeUndefined()

    // Enforce 1 MB workspace disk quota: writing 1.2 MB must throw FS_TOO_LARGE
    const tightQuota = { ...bob.quota, workspaceQuotaMb: 1 }
    const bigBuf = new Uint8Array(Math.floor(1.2 * 1024 * 1024))
    const hugeTarget = await strictFs.resolve(path.join(bob.sandboxRoot, 'huge.bin'), { cwd: bob.sandboxRoot })
    await expect(
      runWithUserContext({ user: bob, quota: tightQuota }, () =>
        strictFs.writeBytes(
          hugeTarget,
          bigBuf,
          { mode: 'overwrite' },
          undefined,
          { mode: 'workspace-write', workspaceRoot: bob.sandboxRoot } as any,
        ),
      ),
    ).rejects.toThrow(/Workspace disk quota exceeded/)

    // Writing a small file within quota succeeds and is counted by calculateDirectorySizeBytes
    const smallTarget = await strictFs.resolve(path.join(bob.sandboxRoot, 'small.txt'), { cwd: bob.sandboxRoot })
    await runWithUserContext({ user: bob, quota: tightQuota }, () =>
      strictFs.writeText(
        smallTarget,
        'hello quota world',
        { mode: 'overwrite' },
        undefined,
        { mode: 'workspace-write', workspaceRoot: bob.sandboxRoot } as any,
      ),
    )
    expect(await calculateDirectorySizeBytes(bob.sandboxRoot)).toBeGreaterThanOrEqual(17)
  })

  it('fairly queues concurrent sandbox executions respecting global and per-user concurrency caps', async () => {
    const queue = new SandboxExecutionQueue({
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 10,
      queueTimeoutMs: 5000,
    })

    let peakGlobal = 0
    let activeGlobal = 0
    const activeByUser = new Map<string, number>()
    let peakPerUser = 0

    const runTask = async (uid: string) => {
      const release = await queue.acquire(uid, false)
      activeGlobal += 1
      peakGlobal = Math.max(peakGlobal, activeGlobal)
      const uNext = (activeByUser.get(uid) ?? 0) + 1
      activeByUser.set(uid, uNext)
      peakPerUser = Math.max(peakPerUser, uNext)
      await new Promise((r) => setTimeout(r, 30))
      activeGlobal -= 1
      activeByUser.set(uid, (activeByUser.get(uid) ?? 1) - 1)
      release()
    }

    await Promise.all([runTask('u1'), runTask('u1'), runTask('u2'), runTask('u2')])
    expect(peakGlobal).toBeLessThanOrEqual(2)
    expect(peakPerUser).toBeLessThanOrEqual(1)
    expect(queue.getSnapshot().running).toBe(0)
    expect(queue.getSnapshot().queued).toBe(0)
  })

  it('supports self-service password change (revoking other sessions) and deleted-user workspace archive & purge', async () => {
    const dave = await store.createUser({ username: 'dave', password: 'dave-old-password' })
    const s1 = await store.createAuthSession({ userId: dave.id, ttlSec: 3600 })
    const s2 = await store.createAuthSession({ userId: dave.id, ttlSec: 3600 })

    // Wrong current password rejected
    await expect(store.changeOwnPassword(dave.id, 'wrong-old', 'dave-new-password', s1.token)).rejects.toThrow(/不正确/)

    // Valid password change keeps s1 alive and revokes s2
    await store.changeOwnPassword(dave.id, 'dave-old-password', 'dave-new-password', s1.token)
    expect(await store.verifyAuthToken(s1.token)).toBeDefined()
    expect(await store.verifyAuthToken(s2.token)).toBeUndefined()
    expect(await store.authenticate('dave', 'dave-new-password')).toBeDefined()

    // Archive deleted user's workspace
    await store.ensureUserSandboxDir(dave.sandboxRoot)
    await fs.writeFile(path.join(dave.sandboxRoot, 'work.txt'), 'important-data')
    const archived = await store.handleDeletedUserWorkspace(dave.id, dshHome, 'archive')
    expect(archived.action).toBe('archive')
    expect(archived.archivePath).toBeDefined()
    expect(await fs.readFile(path.join(archived.archivePath!, 'workspace', 'work.txt'), 'utf8')).toBe('important-data')

    // Purge another user's workspace completely
    const eve = await store.createUser({ username: 'eve', password: 'eve-password-1' })
    await store.ensureUserSandboxDir(eve.sandboxRoot)
    await fs.writeFile(path.join(eve.sandboxRoot, 'temp.txt'), 'bye')
    const purged = await store.handleDeletedUserWorkspace(eve.id, dshHome, 'purge')
    expect(purged.action).toBe('purge')
    await expect(fs.access(path.dirname(eve.sandboxRoot))).rejects.toThrow()
  })
})

describe('Phases 1-4: Plugin Compiler, Per-User Frontend Profiles/Plugins, Boot Composer & OpenUI', () => {
  it('compiles all starter TSX templates into DSH __ModuleLoader__ format and rejects forbidden Node/host imports', async () => {
    expect(USER_PLUGIN_TEMPLATES.length).toBeGreaterThanOrEqual(3)
    for (const tpl of USER_PLUGIN_TEMPLATES) {
      const compiled = await compileClientPluginSource({
        pluginId: `user-plugin/u_test/${tpl.slug}`,
        sourceCode: tpl.sourceCode,
      })
      expect(compiled.compiledJs).toContain(`window.__ModuleLoader__.load({id:"user-plugin/u_test/${tpl.slug}"`)
      expect(compiled.compiledJs).toContain('__unwrapCfg')
      expect(compiled.rev).toMatch(/^[0-9a-f]{12}$/)
      expect(compiled.injectServices).toContain('slots')
    }

    // Security check: Node built-ins, server packages, and arbitrary relative imports MUST fail compilation
    await expect(
      compileClientPluginSource({
        pluginId: 'user-plugin/u_test/evil-fs',
        sourceCode: `import fs from 'node:fs'\nexport function apply() { console.log(fs) }`,
      }),
    ).rejects.toThrow(PluginCompileError)

    await expect(
      compileClientPluginSource({
        pluginId: 'user-plugin/u_test/evil-db',
        sourceCode: `import { DshServerStore } from '@dsh-server/storage-pg'\nexport function apply() { console.log(DshServerStore) }`,
      }),
    ).rejects.toThrow(PluginCompileError)
  })

  it('persists per-user frontend profiles (with CSS/URL sanitization) and enforces strict cross-user plugin ownership', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!

    // Default profile when none saved yet
    const defProf = await store.getUserFrontendProfile(bob.id)
    expect(defProf.features.openui).toBe(true)
    expect(defProf.features.sidebarBrowser).toBe(true)

    // Upsert Bob's profile including malicious CSS/URL payloads that must be sanitized away
    const updatedBob = await store.upsertUserFrontendProfile(bob.id, {
      theme: {
        accentColor: '#ec4899',
        backgroundImage: 'javascript:alert(1)',
        brandName: 'Bob Studio',
        customCssVars: {
          '--ok-var': '12px',
          '--evil-var': 'red; } body { display:none',
          'not-a-css-var': '10px',
        },
      },
      features: { openui: true, sidebarBrowser: false, userTheme: true },
    })
    expect(updatedBob.theme.accentColor).toBe('#ec4899')
    expect(updatedBob.theme.backgroundImage).toBe('')
    expect(updatedBob.theme.brandName).toBe('Bob Studio')
    expect(updatedBob.theme.customCssVars).toEqual({ '--ok-var': '12px' })
    expect(updatedBob.features.sidebarBrowser).toBe(false)

    // Compile & persist private frontend plugins for Bob and Carol
    const tpl0 = USER_PLUGIN_TEMPLATES[0]!
    const tpl2 = USER_PLUGIN_TEMPLATES[2]!
    const bobCompiled = await compileClientPluginSource({
      pluginId: buildUserClientPluginBootId(bob.id, tpl0.slug),
      sourceCode: tpl0.sourceCode,
    })
    const bobPlugin = await store.createUserClientPlugin({
      ownerUserId: bob.id,
      slug: tpl0.slug,
      name: tpl0.name,
      targetSlots: tpl0.targetSlots,
      sourceCode: tpl0.sourceCode,
      compiledJs: bobCompiled.compiledJs,
      compiledRev: bobCompiled.rev,
      externalDeps: bobCompiled.externalDeps,
      injectServices: bobCompiled.injectServices,
      config: { title: 'Bob Card' },
      enabled: true,
    })

    const carolCompiled = await compileClientPluginSource({
      pluginId: buildUserClientPluginBootId(carol.id, tpl2.slug),
      sourceCode: tpl2.sourceCode,
    })
    const carolPlugin = await store.createUserClientPlugin({
      ownerUserId: carol.id,
      slug: tpl2.slug,
      name: tpl2.name,
      targetSlots: tpl2.targetSlots,
      sourceCode: tpl2.sourceCode,
      compiledJs: carolCompiled.compiledJs,
      compiledRev: carolCompiled.rev,
      externalDeps: carolCompiled.externalDeps,
      injectServices: carolCompiled.injectServices,
      isolationMode: 'script',
      config: { greeting: 'Hi Carol' },
      enabled: true,
    })

    // Strict cross-user isolation & non-admin publish restriction
    await expect(store.updateUserClientPlugin(bobPlugin.id, carol.id, false, { name: 'Hacked' })).rejects.toThrow(/Access denied/)
    await expect(store.deleteUserClientPlugin(bobPlugin.id, carol.id, false)).rejects.toThrow(/Access denied/)
    await expect(store.updateUserClientPlugin(bobPlugin.id, bob.id, false, { visibility: 'published' })).rejects.toThrow(/Only administrators/)

    // Each user only sees their own enabled plugins
    const bobEnabled = await store.listEnabledUserClientPlugins(bob.id)
    const carolEnabled = await store.listEnabledUserClientPlugins(carol.id)
    expect(bobEnabled.map((p) => p.id)).toEqual([bobPlugin.id])
    expect(carolEnabled.map((p) => p.id)).toEqual([carolPlugin.id])
  })

  it('composes per-user __DSH_BOOT__ manifests simultaneously with distinct features, plugins, isolation, and safeMode', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const carol = (await store.findUserByUsername('carol'))!
    const bobProfile = await store.getUserFrontendProfile(bob.id)
    const bobPlugins = await store.listEnabledUserClientPlugins(bob.id)
    const carolPlugins = await store.listEnabledUserClientPlugins(carol.id)

    const baseGraph = {
      rev: 'base-rev-1',
      entries: [
        { id: '@deepseek-ai/dsh-client-ui-slots', url: '/slots.js?rev=1', rev: '1' },
        { id: '@deepseek-ai/dsh-client-ui-conversation', url: '/conv.js?rev=1', rev: '1' },
        { id: SIDEBAR_BROWSER_CLIENT_PLUGIN_ID, url: '/browser.js?rev=1', rev: '1' },
        { id: '@deepseek-ai/dsh-cordis-client-runner', url: '/cordis.js?rev=1', rev: '1' },
      ],
      batches: [
        {
          phase: 'application',
          url: '/app-batch.js?rev=1',
          rev: '1',
          entries: [
            '@deepseek-ai/dsh-client-ui-slots',
            '@deepseek-ai/dsh-client-ui-conversation',
            SIDEBAR_BROWSER_CLIENT_PLUGIN_ID,
            '@deepseek-ai/dsh-cordis-client-runner',
          ],
        },
      ],
    }

    const featuresCatalog = {
      userTheme: {
        id: '@dsh-server/feature-user-theme',
        featureKey: 'user-theme' as const,
        url: '/api/dsh-server/features/user-theme/client.js?rev=t1',
        rev: 't1',
        externalDeps: ['react', 'react/jsx-runtime'],
        injectServices: ['slots'],
      },
      openui: {
        id: '@dsh-server/feature-openui',
        featureKey: 'openui' as const,
        url: '/api/dsh-server/features/openui/client.js?rev=o1',
        rev: 'o1',
        externalDeps: ['react', 'react/jsx-runtime'],
        injectServices: ['slots'],
      },
    }

    // Bob: sidebarBrowser=false, openui=true, userTheme=true, non-isolated user plugin
    const bobTable: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: baseGraph }]
    const bobRes = composeUserBootInjections(bobTable, {
      role: 'user',
      profile: bobProfile,
      userPlugins: bobPlugins,
      featuresCatalog,
    })
    const bobBoot = bobTable.find((r) => r.kind === 'global' && r.name === '__DSH_BOOT__').value
    const bobIds = new Set(bobBoot.entries.map((e: any) => e.id))
    expect(bobRes.removed).toContain('@deepseek-ai/dsh-cordis-client-runner')
    expect(bobRes.removed).toContain(SIDEBAR_BROWSER_CLIENT_PLUGIN_ID)
    expect(bobIds.has('@dsh-server/feature-user-theme')).toBe(true)
    expect(bobIds.has('@dsh-server/feature-openui')).toBe(true)
    expect(bobIds.has(buildUserClientPluginBootId(bob.id, 'left-sidebar-card'))).toBe(true)
    expect(bobIds.has(buildUserClientPluginBootId(carol.id, 'custom-hero-banner'))).toBe(false)
    // Non-script-isolated user plugin MUST have a batch entry
    expect(bobBoot.batches.some((b: any) => b.entries.includes(buildUserClientPluginBootId(bob.id, 'left-sidebar-card')))).toBe(true)

    // Carol: openui=false, sidebarBrowser=true, script-isolated user plugin (MUST NOT appear in batches per protocol.ts!)
    const carolTable: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: baseGraph }]
    composeUserBootInjections(carolTable, {
      role: 'user',
      profile: {
        ...DEFAULT_USER_FRONTEND_PROFILE,
        features: { openui: false, sidebarBrowser: true, userTheme: false },
      },
      userPlugins: carolPlugins,
      featuresCatalog,
    })
    const carolBoot = carolTable.find((r) => r.kind === 'global' && r.name === '__DSH_BOOT__').value
    const carolIds = new Set(carolBoot.entries.map((e: any) => e.id))
    const carolPluginId = buildUserClientPluginBootId(carol.id, 'custom-hero-banner')
    expect(carolIds.has(SIDEBAR_BROWSER_CLIENT_PLUGIN_ID)).toBe(true)
    expect(carolIds.has('@dsh-server/feature-openui')).toBe(false)
    expect(carolIds.has(carolPluginId)).toBe(true)
    expect(carolBoot.batches.some((b: any) => b.entries.includes(carolPluginId))).toBe(false)

    // Safe mode: skips ALL user plugins and feature overlays
    const safeTable: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: baseGraph }]
    const safeRes = composeUserBootInjections(safeTable, {
      role: 'user',
      profile: bobProfile,
      userPlugins: bobPlugins,
      featuresCatalog,
      safeMode: true,
    })
    expect(safeRes.safeMode).toBe(true)
    expect(safeRes.added).toHaveLength(0)
    // Shared baseGraph remained 100% immutable!
    expect(baseGraph.entries).toHaveLength(4)
  })

  it('generates OpenUI system prompt, validates OpenUI Lang programs, and sanitizes unsafe URLs', () => {
    const prompt = buildOpenUiSystemPrompt()
    expect(prompt).toContain('render_openui')
    for (const comp of OPENUI_COMPONENT_NAMES) {
      expect(prompt).toContain(comp)
    }

    const validProg = [
      'root = Stack([hdr, grid, chart])',
      'hdr = Text("Service Status", "h2")',
      'grid = Grid([m1, m2], 2)',
      'm1 = Metric("Uptime", "99.98%", "+0.02%", "up")',
      'm2 = Metric("Errors", "0", "stable", "neutral")',
      'chart = BarChart("Latency", [{label: "P50", value: 18}, {label: "P95", value: 42}], "ms")',
    ].join('\n')
    const res = validateOpenUiProgram(validProg)
    expect(res.valid).toBe(true)
    expect(res.rootType).toBe('Stack')
    expect(res.errors).toHaveLength(0)

    expect(validateOpenUiProgram('').valid).toBe(false)
    expect(sanitizeOpenUiUrl('https://github.com/DinkerLay/dsh-server')).toBe('https://github.com/DinkerLay/dsh-server')
    expect(sanitizeOpenUiUrl('mailto:dev@example.com')).toBe('mailto:dev@example.com')
    expect(sanitizeOpenUiUrl('javascript:alert(1)')).toBeNull()
    expect(sanitizeOpenUiUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(sanitizeOpenUiUrl('//evil.example/xss')).toBeNull()
  })
})

describe('Unified Multi-Tenant Isolation (WorkspaceFeed 0.4.0, Models/BYOK, UI Strip, Quota Recovery)', () => {
  it('filters DSH 0.4.0 WorkspaceFeed baseline.value.items, environments, upsert, order, archived and pinned frames strictly per user', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const ownedWorkspaces = new Set(['ws_bob_default'])
    const ownedSessions = new Set(['sess_bob_1'])
    const ownedEnvs = new Set<string>()
    const lookup = {
      ownsWorkspace: async (id: string) => ownedWorkspaces.has(id),
      ownsSession: async (id: string) => ownedSessions.has(id),
      trackEnvironment: (envId: string) => ownedEnvs.add(envId),
      hasEnvironment: (envId: string) => ownedEnvs.has(envId),
    }

    // 1. Baseline frame containing both admin's folders and bob's workspace (exact DSH 0.4.0 WorkspaceFeed wire format)
    const baseline = {
      type: 'baseline',
      value: {
        items: [
          {
            workspaceId: 'ws_admin_1',
            title: 'workspace',
            path: '/dsh/workspace',
            defaultEnvironmentId: 'env_admin',
            sessionIds: ['sess_admin_1'],
          },
          {
            workspaceId: 'ws_bob_default',
            title: 'default',
            path: `${bob.sandboxRoot}/default`,
            defaultEnvironmentId: 'env_bob',
            sessionIds: ['sess_bob_1', 'sess_other_leak'],
          },
        ],
        environments: [
          { environmentId: 'env_admin', name: 'Admin Host' },
          { environmentId: 'env_bob', name: 'Bob Sandbox' },
        ],
        archivedSessionIds: ['sess_admin_1', 'sess_bob_1'],
        pinnedSessionIds: ['sess_admin_1', 'sess_bob_1'],
      },
    }

    const filteredBaselineRes = await filterStreamFrameForUser('workspace.follow', baseline, lookup)
    expect(filteredBaselineRes.keep).toBe(true)
    const filteredBaseline = filteredBaselineRes.value as any
    expect(filteredBaseline.value.items).toHaveLength(1)
    expect(filteredBaseline.value.items[0].workspaceId).toBe('ws_bob_default')
    expect(filteredBaseline.value.items[0].sessionIds).toEqual(['sess_bob_1'])
    expect(filteredBaseline.value.environments.map((e: any) => e.environmentId)).toEqual(['env_bob'])
    expect(filteredBaseline.value.archivedSessionIds).toEqual(['sess_bob_1'])
    expect(filteredBaseline.value.pinnedSessionIds).toEqual(['sess_bob_1'])

    // 2. Incremental upsert of admin's workspace MUST be dropped completely
    const adminUpsert = await filterStreamFrameForUser(
      'workspace.follow',
      { type: 'upsert', workspace: { workspaceId: 'ws_admin_2', title: 'test', sessionIds: [] } },
      lookup,
    )
    expect(adminUpsert.keep).toBe(false)

    // 3. Incremental order/archived/pinned MUST strip foreign IDs
    const orderFrameRes = await filterStreamFrameForUser(
      'workspace.follow',
      { type: 'order', workspaceIds: ['ws_admin_1', 'ws_bob_default', 'ws_admin_2'] },
      lookup,
    )
    expect(orderFrameRes.keep).toBe(true)
    expect((orderFrameRes.value as any).workspaceIds).toEqual(['ws_bob_default'])

    // 4. Environment update for foreign env MUST be dropped; owned env passes
    expect(
      (
        await filterStreamFrameForUser(
          'workspace.follow',
          { type: 'environment', environment: { environmentId: 'env_admin' } },
          lookup,
        )
      ).keep,
    ).toBe(false)
    expect(
      (
        await filterStreamFrameForUser(
          'workspace.follow',
          { type: 'environment', environment: { environmentId: 'env_bob' } },
          lookup,
        )
      ).keep,
    ).toBe(true)
  })

  it('strips single-user DeepSeek Account & native Models UI plugins for BOTH admins and users', () => {
    const graph = {
      entries: [
        { id: '@deepseek-ai/dsh-client-ui-conversation', url: '/conv.js', rev: '1' },
        { id: '@deepseek-ai/dsh-client-ui-settings-account', url: '/acc.js', rev: '1' },
        { id: '@deepseek-ai/dsh-client-ui-account-notifications', url: '/notif.js', rev: '1' },
        { id: '@deepseek-ai/dsh-client-ui-settings-models', url: '/models.js', rev: '1' },
        { id: '@deepseek-ai/dsh-client-ui-directory-picker-browse', url: '/picker.js', rev: '1' },
      ],
      batches: [
        {
          phase: 'application',
          url: '/app.js',
          rev: '1',
          entries: [
            '@deepseek-ai/dsh-client-ui-conversation',
            '@deepseek-ai/dsh-client-ui-settings-account',
            '@deepseek-ai/dsh-client-ui-account-notifications',
            '@deepseek-ai/dsh-client-ui-settings-models',
            '@deepseek-ai/dsh-client-ui-directory-picker-browse',
          ],
        },
      ],
    }

    for (const role of ['admin', 'user'] as const) {
      const table: any[] = [{ kind: 'global', name: '__DSH_BOOT__', value: graph }]
      const res = composeUserBootInjections(table, {
        role,
        profile: DEFAULT_USER_FRONTEND_PROFILE,
        userPlugins: [],
        featuresCatalog: {},
      })
      const ids = new Set(table[0].value.entries.map((e: any) => e.id))
      expect(ids.has('@deepseek-ai/dsh-client-ui-settings-account')).toBe(false)
      expect(ids.has('@deepseek-ai/dsh-client-ui-account-notifications')).toBe(false)
      expect(ids.has('@deepseek-ai/dsh-client-ui-settings-models')).toBe(false)
      // Sandbox-jailed directory picker remains available for both admin & user
      expect(ids.has('@deepseek-ai/dsh-client-ui-directory-picker-browse')).toBe(true)
      expect(res.removed).toContain('@deepseek-ai/dsh-client-ui-settings-models')
    }
  })

  it('recovers stale/stuck concurrency slots via releaseAllUserSessions and pruneStaleSessions', async () => {
    const bob = (await store.findUserByUsername('bob'))!
    const qm = new QuotaConcurrencyManager(store)
    const fakeQuota = {
      maxActiveSessions: 2,
      maxSubagentsPerTree: 2,
      maxTotalActiveAgents: 4,
      dailyRequestLimit: 100,
      dailyTokenLimit: 100_000,
      workspaceQuotaMb: 1024,
      allowSandboxAuto: true,
      allowSandboxNetwork: false,
      allowByok: true,
      allowPlatformKeys: true,
    }
    expect((await qm.admitRootSession(bob, fakeQuota, 'sess_1')).allowed).toBe(true)
    expect((await qm.admitRootSession(bob, fakeQuota, 'sess_2')).allowed).toBe(true)
    expect((await qm.admitRootSession(bob, fakeQuota, 'sess_3')).allowed).toBe(false)

    // Admin force-release frees all stuck slots cleanly
    expect(qm.releaseAllUserSessions(bob.id)).toBe(2)
    expect(qm.getUserActiveCounts(bob.id).rootSessions).toBe(0)
    expect((await qm.admitRootSession(bob, fakeQuota, 'sess_3')).allowed).toBe(true)

    // Prune with maxAgeMs=-1 sweeps stale entries immediately
    expect(qm.pruneStaleSessions(-1)).toBeGreaterThanOrEqual(1)
    expect(qm.getUserActiveCounts(bob.id).rootSessions).toBe(0)
  })

  it('strictly isolates host credentials from non-admins and enforces platform allowedModels whitelist', async () => {
    const admin = (await store.findUserByUsername('admin1'))!
    const isolatedUser = await store.createUser({
      username: 'isolated_no_keys',
      password: 'password-isolated-1',
      role: 'user',
    })

    // Ensure no platform keys exist right now
    for (const pk of await store.listPlatformProviderKeys()) {
      await store.deleteProviderKey(pk.id, admin.id, true)
    }

    // Fake Cordis host with a host-level native DeepSeek key in `.credentials.yaml`
    const listeners = new Map<string, Array<(...args: any[]) => any>>()
    const registerOn = (name: string, fn: (...args: any[]) => any) => {
      const arr = listeners.get(name) ?? []
      arr.push(fn)
      listeners.set(name, arr)
      return () => {}
    }
    const hostCreds = {
      resolve: async (ref: string) =>
        ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-host-secret-admin-only', source: 'file' } : undefined,
      describe: async (ref: string) => ({
        configured: ref === 'DEEPSEEK_API_KEY',
        source: 'file',
        writable: true,
      }),
      readRecord: async (key: string) =>
        key === 'llm-pi-ai/openai' ? { kind: 'api-key', key: 'sk-host-openai' } : undefined,
      describeRecord: async (key: string) => ({
        configured: key === 'llm-pi-ai/openai',
        kind: 'api-key',
        writable: true,
      }),
      listRecords: async () => ['llm-pi-ai/openai'],
    }
    const fakeCatalog = {
      catalog: async () => ({
        routableProviders: ['deepseek-api-key', 'openai'],
        default: { provider: 'deepseek-api-key', model: 'deepseek-flash' },
        groups: [
          {
            id: 'deepseek-api-key',
            name: 'DeepSeek API',
            models: [
              { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
              { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
            ],
          },
        ],
      }),
    }
    const fakeLlm = {
      listModels: async () => [],
    }
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
    const fakeCtx: any = {
      inject: (deps: string[], fn: (c: any) => void) => {
        if (deps.includes('credentials')) {
          fn({ get: () => hostCreds, effect: (cb: () => void) => cb(), logger: () => noopLogger })
        }
        if (deps.includes('modelController')) {
          fn({ get: () => fakeCatalog, effect: (cb: () => void) => cb(), logger: () => noopLogger })
        }
        if (deps.includes('llm')) {
          fn({
            get: () => fakeLlm,
            effect: (cb: () => void) => cb(),
            logger: () => noopLogger,
          })
        }
      },
      on: registerOn,
      logger: () => noopLogger,
      get: () => undefined,
    }
    const qm = new QuotaConcurrencyManager(store)
    installLlmByokBridge(fakeCtx, store, qm)

    const userCtx = {
      user: isolatedUser,
      quota: isolatedUser.quota,
      sessionToken: 'tok-iso',
      isAdmin: false,
    }
    const adminCtx = {
      user: admin,
      quota: admin.quota,
      sessionToken: 'tok-adm',
      isAdmin: true,
    }

    // 1. Non-admin with NO personal/platform keys MUST NOT see host credentials or host models!
    await runWithUserContext(userCtx, async () => {
      expect(await hostCreds.resolve('DEEPSEEK_API_KEY')).toBeUndefined()
      expect(await hostCreds.listRecords()).toEqual([])
      const cat = await fakeCatalog.catalog()
      expect(cat.groups).toHaveLength(0)
      expect(cat.routableProviders).toHaveLength(0)
    })

    // 2. Admin STILL sees host native key cleanly
    await runWithUserContext(adminCtx, async () => {
      const resolved = await hostCreds.resolve('DEEPSEEK_API_KEY')
      expect(resolved?.value).toBe('sk-host-secret-admin-only')
      const cat = await fakeCatalog.catalog()
      expect(cat.groups.length).toBeGreaterThanOrEqual(1)
    })

    // 3. Admin adds a Platform DeepSeek key with allowedModels = ['deepseek-flash'] ONLY
    const platKey = await store.createProviderKey({
      scope: 'platform',
      userId: null,
      provider: 'deepseek',
      label: 'Shared Flash Only',
      apiKey: 'sk-platform-flash-only-123456',
      defaultModel: 'deepseek-flash',
      allowedModels: ['deepseek-flash'],
      isDefault: true,
    })

    await runWithUserContext(userCtx, async () => {
      // Credential resolves to the platform key, NOT the host key
      const resolved = await hostCreds.resolve('DEEPSEEK_API_KEY')
      expect(resolved?.value).toBe('sk-platform-flash-only-123456')

      // Model catalog ONLY includes `deepseek-flash` (NOT `deepseek-v4-pro`)!
      const cat = await fakeCatalog.catalog()
      expect(cat.groups).toHaveLength(1)
      expect(cat.groups[0]!.name).toContain('平台托管')
      expect(cat.groups[0]!.models.map((m: any) => m.id)).toEqual(['deepseek-flash'])

      // llm/stream waterfall MUST reject disallowed model `deepseek-v4-pro` with MODEL_NOT_ALLOWED / FORBIDDEN
      const streamHook = listeners.get('llm/stream')![0]!
      const chunks: any[] = []
      for await (const chunk of streamHook(
        { provider: 'deepseek-api-key', model: 'deepseek-v4-pro' },
        () => (async function* () {
          yield { type: 'text', text: 'SHOULD_NOT_RUN' }
        })(),
      )) {
        chunks.push(chunk)
      }
      expect(chunks).toHaveLength(1)
      expect(chunks[0]?.type).toBe('finish')
      expect(chunks[0]?.reason?.kind).toBe('error')
      expect(String(chunks[0]?.reason?.failure?.message ?? '')).toMatch(/未向普通用户开放平台模型/)
    })

    // Cleanup platform key
    await store.deleteProviderKey(platKey.id, admin.id, true)
  })

  it('persists session_events durably on appendEvents (stripping NUL bytes) and collects PostgreSQL server telemetry', async () => {
    const bob = (await store.findUserByUsername('bob'))!

    // 1. Verify llm.listConfigurableProviders is permitted in RBAC (hooked to [] for non-admins to prevent 500ms retry storm)
    expect(evaluateMethodPolicy(bob, bob.quota, 'llm.listConfigurableProviders').allowed).toBe(true)

    // 2. Durable appendEvents without explicit flush() MUST immediately write to PostgreSQL session_events & sanitize \u0000
    const pgLog = new PgSessionLogStore(pool)
    await pgLog.createSession({ id: 'pg_durable_1', version: 4, createdAt: Date.now() })
    await pgLog.appendEvents('pg_durable_1', [
      { seq: 0, type: 'user/message', timestamp: Date.now(), text: 'hello\u0000world' },
      { seq: 1, type: 'assistant/message', timestamp: Date.now(), text: 'durable ok' },
    ])
    const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM session_events WHERE session_id = $1', [
      'pg_durable_1',
    ])
    expect(rows[0].cnt).toBe(2)
    await pgLog.releaseWriter('pg_durable_1')

    // 3. ServerMetricsCollector samples real Linux/Node/PG metrics into server_metrics_samples and generates report
    const qm = new QuotaConcurrencyManager(store)
    const sq = new SandboxExecutionQueue()
    const collector = new ServerMetricsCollector(pool, qm, sq, { dshHome, usersRoot })
    try {
      const sample = await collector.sampleAndPersist()
      expect(sample.memTotalMb).toBeGreaterThan(0)
      expect(sample.nodeRssMb).toBeGreaterThan(0)
      expect(sample.diskTotalGb).toBeGreaterThan(0)

      const report = await collector.getReport('6h')
      expect(report.host.cpuCores).toBeGreaterThanOrEqual(1)
      expect(report.tables.sessionEvents).toBeGreaterThanOrEqual(2)
      expect(report.tables.metricsSamples).toBeGreaterThanOrEqual(1)
      expect(report.history.length).toBeGreaterThanOrEqual(1)
      expect(report.summary.sampleCount).toBeGreaterThanOrEqual(1)
    } finally {
      collector.stop()
    }
  })
})





