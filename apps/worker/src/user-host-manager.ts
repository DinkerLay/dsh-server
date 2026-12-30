import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import {
  boot,
  createRuntimeResolution,
  getDshRuntimeVersion,
  initProfile,
  loadProfile,
  PluginPackages,
  PROFILE_PATCH_FILENAME,
  readProfilePatches,
  resolveProfileDir,
  type Profile,
  type ProfileContext,
  type RuntimeResolution,
} from '@deepseek-ai/dsh-app-boot'
import { provideCmdline, type AppReady } from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  createLaunchEnvironmentSnapshot,
  DSH_LAUNCH_ENVIRONMENT_KEY,
  type LaunchEnvironmentSnapshot,
} from '@deepseek-ai/dsh-launch-environment'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type pg from 'pg'
import type { RedisClusterBus } from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  DshServerStore,
  PgAttachmentRepository,
  PgStorageRepository,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import { ScopedWebServer } from './scoped-web-server.js'
import { mountTenantPgStorage } from './seams/storage-pg-plugin.js'
import {
  TenantPgSessionPersistenceService,
  TenantPgSessionSearchService,
} from './seams/session-persistence-pg-plugin.js'
import { TenantPgAttachmentStore } from './seams/attachments-pg-plugin.js'
import { TenantRemoteSandboxProvider } from './seams/remote-sandbox-plugin.js'
import { mountTenantBridge } from './seams/tenant-bridge-plugin.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const OPENUI_FEATURE_ENTRY = path.resolve(REPO_ROOT, 'plugins/features/openui/dist/index.js')

const PROFILE_ROOT_FILENAME = 'cordis.yml'
const PROFILE_ROOT_CONFIG = '# dsh-server v2 runtime root\n[]\n'

type CordisPatchLayer = NonNullable<Parameters<typeof boot>[2]>[number]

function resolveDshInstallAnchor(): string {
  const req = createRequire(import.meta.url)
  return req.resolve('@deepseek-ai/dsh/package.json')
}

function createAppReady(): { service: AppReady; commit(): void } {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener) {
        if (ready) {
          listener()
          return () => {}
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const l of [...listeners]) l()
      listeners.clear()
    },
  }
}

export interface PreparedDshRuntime {
  profile: Profile
  resolution: RuntimeResolution
  profileContext: ProfileContext
  rootConfig: string
  basePatches: CordisPatchLayer[]
  environment: LaunchEnvironmentSnapshot
  pluginPackages: PluginPackages
}

let processPluginPackages: PluginPackages | null = null

function getOrInstallProcessPluginPackages(resolution: RuntimeResolution): PluginPackages {
  if (!processPluginPackages) {
    const pkgCtx = new Context()
    processPluginPackages = new PluginPackages(pkgCtx, { resolution })
  }
  return processPluginPackages
}

/**
 * Resolve the official DSH `web` profile & package dependency graph ONCE per Worker process.
 * Reused across the Process-Shared Shell AND every Per-User `UserHost` Cordis instance.
 */
export async function prepareDshRuntimeOnce(opts: {
  dshHome: string
  trustedHosts: string[]
}): Promise<PreparedDshRuntime> {
  process.env.DSH_HOME = opts.dshHome
  await fsp.mkdir(opts.dshHome, { recursive: true, mode: 0o750 })

  const profileDir = resolveProfileDir('web', opts.dshHome)
  const template = PROFILE_TEMPLATES.web
  if (!fs.existsSync(path.join(profileDir, 'package.json'))) {
    initProfile(profileDir, template.bundles)
  }
  const rootConfig = path.join(profileDir, PROFILE_ROOT_FILENAME)
  if (!fs.existsSync(rootConfig)) {
    fs.writeFileSync(rootConfig, PROFILE_ROOT_CONFIG, 'utf8')
  }

  const installAnchor = resolveDshInstallAnchor()
  const profile = loadProfile('dsh-worker', 'web', installAnchor, opts.dshHome)
  const resolution = await createRuntimeResolution({ installAnchor, profile })
  const pluginPackages = getOrInstallProcessPluginPackages(resolution)

  const profileContext: ProfileContext = {
    name: 'web',
    runtimeVersion: getDshRuntimeVersion(),
    dir: profile.dir,
    patchPath: profile.patchPath ?? path.join(profile.dir, PROFILE_PATCH_FILENAME),
    installAnchor,
    startedBundles: profile.layers.map((l) => l.packageName),
    cwd: process.cwd(),
    home: resolveDshHome(),
    overlayPaths: [],
    telemetryDisabledEnv: 'true',
    telemetryModeEnv: 'off',
  }

  const basePatches = readProfilePatches('dsh-worker', profileContext, profile, () => {})
  const cleanEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') cleanEnv[k] = v
  }
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: cleanEnv }])

  return { profile, resolution, profileContext, rootConfig, basePatches, environment, pluginPackages }
}

/** Patch layer for the Process-Shared Shell (Branch 1 static/plugins + Branch 2 index HTML). */
function buildSharedShellPatches(trustedHosts: string[], port: number): CordisPatchLayer[] {
  const disable = (id: string): CordisPatchLayer => ({ id, disabled: true }) as unknown as CordisPatchLayer
  return [
    disable('webserver'),
    disable('authentication-token'),
    disable('hmr'),
    disable('client-hmr'),
    disable('cordis-host-runner'),
    disable('desktop-product-telemetry'),
    disable('open-in-app'),
    disable('ui-open-in-app'),
    disable('ui-deliverables'),
    disable('shared-texture'),
    disable('plugin-manager'),
    disable('tool-plugin-manager'),
    disable('ui-plugin-manager'),
    disable('plugin-recommendations'),
    disable('client-ui-plugin-recommendations'),
    disable('creation-recommendations'),
    disable('client-ui-creation-recommendations'),
    disable('llm-deepseek-account'),
    disable('llm-deepseek'),
    disable('ui-settings-account'),
    disable('ui-account-notifications'),
    disable('ui-settings-models'),
    disable('session-persistence-jsonl'),
    disable('session-query-sqlite'),
    disable('session-search-sqlite'),
    disable('storage-json'),
    disable('attachment-local'),
    disable('fs-sandbox'),
    disable('sandbox'),
    disable('session-controller'),
    disable('workspace-controller'),
    disable('workspace-files'),
    disable('terminal-controller'),
    disable('job-controller'),
    disable('schedule'),
    disable('mcp-manager'),
    disable('mcp-account'),
    disable('directory-picker'),
    {
      id: 'ui-sidebar-browser',
      disabled: false,
    } as unknown as CordisPatchLayer,
    {
      id: 'web-startup',
      config: {
        host: '127.0.0.1',
        port,
        trustedHosts,
        openBrowser: false,
        printUrl: false,
      },
    } as unknown as CordisPatchLayer,
    {
      id: 'web-runtime',
      config: {
        openBrowser: false,
        printUrl: false,
      },
    } as unknown as CordisPatchLayer,
    {
      insert: [
        {
          id: 'dsh-server-feature-openui',
          name: OPENUI_FEATURE_ENTRY,
        },
      ],
    } as unknown as CordisPatchLayer,
  ]
}

/** Patch layer for each isolated Per-User `UserHost` Cordis instance (Branch 3 dynamic traffic). */
function buildUserHostPatches(opts: {
  trustedHosts: string[]
  port: number
  workspaceRoot: string
  maxSubagentsPerTree: number
}): CordisPatchLayer[] {
  const disable = (id: string): CordisPatchLayer => ({ id, disabled: true }) as unknown as CordisPatchLayer
  return [
    // Process-global singletons & static frontend shell stay ONLY in the Shared Shell!
    disable('webserver'),
    disable('web-runtime'),
    disable('modules'),
    disable('hmr'),
    disable('client-hmr'),
    disable('cordis-host-runner'),
    disable('desktop-product-telemetry'),
    disable('authentication-token'),
    disable('harness-dev-context'),
    disable('remote-connection'),
    // Disabled desktop / single-user / unsafe rows
    disable('open-in-app'),
    disable('ui-open-in-app'),
    disable('ui-deliverables'),
    disable('shared-texture'),
    disable('plugin-manager'),
    disable('tool-plugin-manager'),
    disable('ui-plugin-manager'),
    disable('plugin-recommendations'),
    disable('client-ui-plugin-recommendations'),
    disable('creation-recommendations'),
    disable('client-ui-creation-recommendations'),
    disable('llm-deepseek-account'),
    disable('ui-settings-account'),
    disable('ui-account-notifications'),
    disable('ui-settings-models'),
    // Local file / SQLite backends replaced by our 4 tenant-bound Cloud Seams
    disable('session-persistence-jsonl'),
    disable('session-search-sqlite'),
    disable('storage-json'),
    disable('attachment-local'),
    disable('fs-sandbox'),
    disable('sandbox'),
    // Public internet / Cloudflare WS heartbeat (20s instead of 2s loopback default)
    {
      id: 'typert-gateway',
      config: {
        websocketHeartbeatIntervalMs: 20_000,
      },
    } as unknown as CordisPatchLayer,
    {
      id: 'web-startup',
      config: {
        host: '127.0.0.1',
        port: opts.port,
        trustedHosts: opts.trustedHosts,
        openBrowser: false,
        printUrl: false,
      },
    } as unknown as CordisPatchLayer,
    {
      id: 'sandbox-policy',
      config: {
        mode: 'workspace-write',
        workspaceRoot: opts.workspaceRoot,
      },
    } as unknown as CordisPatchLayer,
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      config: {
        presets: {
          'read-only': {
            sandbox: 'read-only',
            approval: 'ask',
            name: '仅可查看',
            description: '仅可读取当前用户专属工作区，禁止修改或执行写入命令',
          },
          'workspace-write': {
            sandbox: 'workspace-write',
            approval: 'ask',
            name: '工作区内修改',
            description: '在独立远端沙箱与专属工作区内修改与运行代码，高危操作需确认',
          },
          'workspace-auto': {
            sandbox: 'workspace-write',
            approval: 'never',
            name: '沙箱内完全授权',
            description: '在独立远端沙箱与专属工作区内免审批自动写代码与运行（严格禁止越界访问宿主机或其他用户）',
          },
        },
        defaultPreset: 'workspace-write',
      },
    } as unknown as CordisPatchLayer,
    {
      id: 'subagent',
      name: '@deepseek-ai/dsh-subagent',
      config: {
        maxActiveSubagents: opts.maxSubagentsPerTree,
      },
    } as unknown as CordisPatchLayer,
    {
      insert: [
        {
          id: 'dsh-server-feature-openui',
          name: OPENUI_FEATURE_ENTRY,
        },
      ],
    } as unknown as CordisPatchLayer,
  ]
}

export interface SharedShellInstance {
  ctx: Context
  webServer: ScopedWebServer
  getShellPeer: () => PeerScope | null
  dispose: () => Promise<void>
}

export async function bootSharedShell(opts: {
  runtime: PreparedDshRuntime
  port: number
  trustedHosts: string[]
}): Promise<SharedShellInstance> {
  const appReady = createAppReady()
  let webServer!: ScopedWebServer
  let shellPeer: PeerScope | null = null

  const patches = [...opts.runtime.basePatches, ...buildSharedShellPatches(opts.trustedHosts, opts.port)]
  const ctx = await boot('dsh-worker-shell', opts.runtime.rootConfig, patches, async (hostCtx) => {
    hostCtx.provide('profileContext', opts.runtime.profileContext)
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, opts.runtime.environment)
    hostCtx.provide('pluginPackages', opts.runtime.pluginPackages)
    provideCmdline(hostCtx, {
      args: ['--no-open'],
      exit: () => {},
      ready: appReady.service,
    })

    webServer = new ScopedWebServer(hostCtx, { host: '127.0.0.1', port: opts.port })

    hostCtx.inject(['connection', 'connection:authentication'], (connCtx) => {
      const conn = (connCtx as unknown as {
        connection?: {
          createPeer?: (o: { principal: { kind: 'owner' }; interactions?: 'answer' | 'none' }) => PeerScope
          authentication?: {
            register: (provider: { authenticate: (req: unknown) => PeerScope | undefined }) => () => void
          }
        }
      }).connection
      if (!conn?.createPeer || !conn.authentication) return
      const peer = conn.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
      shellPeer = peer
      connCtx.effect(() => {
        const off = conn.authentication!.register({
          authenticate() {
            return peer
          },
        })
        return () => {
          off()
          shellPeer = null
        }
      })
    })
  })

  if (ctx.fiber.state === FiberState.ACTIVE) {
    appReady.commit()
  }

  return {
    ctx,
    webServer,
    getShellPeer: () => shellPeer,
    dispose: async () => {
      shellPeer = null
      await webServer.closeAllUpgradedSockets().catch(() => {})
    },
  }
}

export interface UserHostInstance {
  userId: string
  username: string
  ctx: Context
  webServer: ScopedWebServer
  persistence: TenantPgSessionPersistenceService
  getUserPeer: () => PeerScope | null
  createdAt: number
  lastActivityAt: number
  activeTurns: number
  getWsCount: () => number
  dispose: () => Promise<void>
}

export interface UserHostManagerOptions {
  nodeId: string
  port: number
  trustedHosts: string[]
  usersRoot: string
  sandboxPoolUrl?: string
  runtime: PreparedDshRuntime
  pool: pg.Pool
  store: DshServerStore
  storageRepo: PgStorageRepository
  attachmentRepo: PgAttachmentRepository
  quotaManager: QuotaConcurrencyManager
  bus?: RedisClusterBus | null
  idleTtlMs?: number
}

/**
 * Manages the in-process pool of isolated Per-User Cordis `UserHost` instances.
 *
 * - Lazy-creates `UserHost(userId)` on first Branch 3 request (`/api/*` or `/api/remote.mux`)
 * - Deduplicates concurrent wakeups for the same `userId`
 * - Tracks live WebSocket connections and active prompt turns per user
 * - Automatically evicts idle hosts (`flush → release owner_fence → dispose → delete Redis route`)
 * - Supports instant `evict(userId)` (kick/reroute) and graceful `drainAll(timeoutMs)` (rolling deploy)
 */
export class UserHostManager {
  private readonly hosts = new Map<string, UserHostInstance>()
  private readonly booting = new Map<string, Promise<UserHostInstance>>()
  private readonly idleTtlMs: number
  private reaperTimer: NodeJS.Timeout | null = null
  private draining = false

  constructor(private readonly opts: UserHostManagerOptions) {
    this.idleTtlMs = opts.idleTtlMs ?? Number(process.env.DSH_USER_HOST_IDLE_MS ?? 10 * 60_000)
    this.reaperTimer = setInterval(() => {
      void this.reapIdleHosts().catch(() => {})
    }, 60_000)
    this.reaperTimer.unref()
  }

  get isDraining(): boolean {
    return this.draining
  }

  getStats() {
    let activeWs = 0
    let activeAgents = 0
    const users: Array<{
      userId: string
      username: string
      wsCount: number
      activeTurns: number
      idleSec: number
    }> = []
    const now = Date.now()
    for (const h of this.hosts.values()) {
      const ws = h.getWsCount()
      activeWs += ws
      activeAgents += h.activeTurns
      users.push({
        userId: h.userId,
        username: h.username,
        wsCount: ws,
        activeTurns: h.activeTurns,
        idleSec: Math.round((now - h.lastActivityAt) / 1000),
      })
    }
    return {
      activeUsers: this.hosts.size,
      activeWs,
      activeAgents,
      users,
    }
  }

  getIfLoaded(userId: string): UserHostInstance | undefined {
    return this.hosts.get(userId)
  }

  async acquire(user: UserRecord, quota: UserQuota): Promise<UserHostInstance> {
    const existing = this.hosts.get(user.id)
    if (existing) {
      existing.lastActivityAt = Date.now()
      return existing
    }
    const inflight = this.booting.get(user.id)
    if (inflight) return inflight

    const bootPromise = this.createUserHost(user, quota).finally(() => {
      this.booting.delete(user.id)
    })
    this.booting.set(user.id, bootPromise)
    return bootPromise
  }

  private async createUserHost(user: UserRecord, quota: UserQuota): Promise<UserHostInstance> {
    const workspaceRoot = path.resolve(this.opts.usersRoot, user.id, 'workspace')
    await fsp.mkdir(workspaceRoot, { recursive: true, mode: 0o750 })
    await fsp.mkdir(path.resolve(this.opts.usersRoot, user.id, 'tmp'), { recursive: true, mode: 0o750 })

    const appReady = createAppReady()
    let webServer!: ScopedWebServer
    let persistence!: TenantPgSessionPersistenceService
    let getUserPeer: () => PeerScope | null = () => null
    let activeTurns = 0
    let lastActivityAt = Date.now()

    const patches = [
      ...this.opts.runtime.basePatches,
      ...buildUserHostPatches({
        trustedHosts: this.opts.trustedHosts,
        port: this.opts.port,
        workspaceRoot,
        maxSubagentsPerTree: quota.maxSubagentsPerTree,
      }),
    ]

    const ctx = await boot(`dsh-user-${user.id}`, this.opts.runtime.rootConfig, patches, async (hostCtx) => {
      hostCtx.provide('profileContext', {
        ...this.opts.runtime.profileContext,
        cwd: workspaceRoot,
      })
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, this.opts.runtime.environment)
      hostCtx.provide('pluginPackages', this.opts.runtime.pluginPackages)
      provideCmdline(hostCtx, {
        args: ['--no-open'],
        exit: () => {},
        ready: appReady.service,
      })

      // 1. Zero-port in-memory ScopedWebServer for this user
      webServer = new ScopedWebServer(hostCtx, {
        host: '127.0.0.1',
        port: this.opts.port,
        onSocketOpened: () => {
          lastActivityAt = Date.now()
        },
        onSocketClosed: () => {
          lastActivityAt = Date.now()
        },
      })

      // 2. Seam 1: Tenant-bound PostgreSQL Session Persistence (owner_fence) + PG Full-Text Search
      persistence = new TenantPgSessionPersistenceService(hostCtx, this.opts.pool, user.id, this.opts.nodeId)
      new TenantPgSessionSearchService(hostCtx, persistence.logStore, user.id)

      // 3. Seam 2: Tenant-bound PostgreSQL KV Storage (`storage-pg` replacing `storage-json`)
      mountTenantPgStorage(hostCtx, this.opts.storageRepo, user.id)

      // 4. Seam 3: Tenant-bound PostgreSQL / S3 Attachments (`attachments-pg` replacing `attachment-local`)
      new TenantPgAttachmentStore(hostCtx, this.opts.attachmentRepo, user.id)

      // 5. Seam 4: Tenant-bound Remote Sandbox Pool driver (`ctx.sandbox` -> `sandbox-runner` container)
      new TenantRemoteSandboxProvider(hostCtx, {
        userId: user.id,
        username: user.username,
        workspaceRoot,
        allowNetwork: quota.allowSandboxNetwork,
        sandboxPoolUrl: this.opts.sandboxPoolUrl,
      })

      // 6. Per-User FS jail, Peer binding, BYOK LLM & active-turn counter
      const bridge = mountTenantBridge(hostCtx, {
        store: this.opts.store,
        quotaManager: this.opts.quotaManager,
        user,
        quota,
        usersRoot: this.opts.usersRoot,
        workspaceRoot,
        onTurnStart: () => {
          activeTurns++
          lastActivityAt = Date.now()
        },
        onTurnEnd: () => {
          activeTurns = Math.max(0, activeTurns - 1)
          lastActivityAt = Date.now()
        },
      })
      getUserPeer = bridge.getUserPeer
    })

    if (ctx.fiber.state === FiberState.ACTIVE) {
      appReady.commit()
    }

    const inst: UserHostInstance = {
      userId: user.id,
      username: user.username,
      ctx,
      webServer,
      persistence,
      getUserPeer,
      createdAt: Date.now(),
      get lastActivityAt() {
        return lastActivityAt
      },
      set lastActivityAt(v: number) {
        lastActivityAt = v
      },
      get activeTurns() {
        return activeTurns
      },
      getWsCount: () => webServer.activeUpgradeSocketCount,
      dispose: async () => {
        this.hosts.delete(user.id)
        try {
          await webServer.closeAllUpgradedSockets()
        } catch {
          // ignore
        }
        try {
          await persistence.flushAndReleaseAll()
        } catch {
          // ignore
        }
        try {
          await Promise.race([
            ctx.fiber.dispose().catch(() => {}),
            new Promise<void>((r) => setTimeout(r, 4000)),
          ])
        } catch {
          // ignore
        }
      },
    }

    this.hosts.set(user.id, inst)
    return inst
  }

  async evict(userId: string, clearRedisRoute = true): Promise<boolean> {
    const inst = this.hosts.get(userId)
    if (clearRedisRoute && this.opts.bus) {
      await this.opts.bus.deleteUserRoute(userId).catch(() => {})
    }
    if (!inst) return false
    await inst.dispose()
    return true
  }

  async reapIdleHosts(): Promise<number> {
    const now = Date.now()
    let evicted = 0
    for (const [uid, inst] of [...this.hosts.entries()]) {
      if (inst.getWsCount() === 0 && inst.activeTurns === 0 && now - inst.lastActivityAt >= this.idleTtlMs) {
        await this.evict(uid, true)
        evicted++
      }
    }
    return evicted
  }

  /**
   * Graceful Drain (rolling deploy / node maintenance):
   * 1. Immediately evict all idle UserHosts (flush -> release owner_fence -> dispose -> clear route)
   * 2. Wait up to `timeoutMs` for in-flight LLM turns to complete and flush to PG
   * 3. Force-close remaining WebSockets (client auto-reconnects to another healthy Worker via Gateway)
   */
  async drainAll(timeoutMs = 60_000): Promise<void> {
    this.draining = true
    const deadline = Date.now() + timeoutMs

    while (this.hosts.size > 0) {
      let anyActiveTurn = false
      for (const [uid, inst] of [...this.hosts.entries()]) {
        if (inst.activeTurns === 0) {
          await this.evict(uid, true)
        } else {
          anyActiveTurn = true
        }
      }
      if (!anyActiveTurn || Date.now() >= deadline) break
      await new Promise((r) => setTimeout(r, 500))
    }

    // Flush & dispose any remaining hosts after deadline
    for (const uid of [...this.hosts.keys()]) {
      await this.evict(uid, true)
    }
  }

  resume(): void {
    this.draining = false
  }

  async close(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
    await this.drainAll(15_000)
  }
}
