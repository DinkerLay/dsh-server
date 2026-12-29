import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  assertPathInsideRoot,
  isBwrapAvailable,
  runInUserSandbox,
  SandboxContainmentError,
} from '@dsh-server/sandbox'
import { evaluateMethodPolicy } from '@dsh-server/server-plugin'
import {
  createPgPool,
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
      'directoryPicker.list',
      'desktopFiles.open',
      'cuaAccess.requestPermission',
      'remoteConnection.create',
      'connectors.saveServer',
    ]

    for (const ep of blockedForUsers) {
      expect(evaluateMethodPolicy(bob, bob.quota, ep).allowed, `expected ${ep} denied for user`).toBe(false)
      expect(evaluateMethodPolicy(admin, admin.quota, ep).allowed, `expected ${ep} allowed for admin`).toBe(true)
    }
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

