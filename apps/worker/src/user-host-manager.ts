import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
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
import {
  detectContainerMemoryLimitMb,
  detectContainerMemoryWorkingSetMb,
  logWarn,
  type RedisClusterBus,
} from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  DshServerStore,
  PgAttachmentRepository,
  PgSessionLogStore,
  PgStorageRepository,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import {
  disablePlugin,
  enablePlugin,
  getConnectionService,
  insertPlugin,
  patchPluginConfig,
  type CordisPatchLayer,
} from './dsh-internal-types.js'
import { ScopedWebServer } from './scoped-web-server.js'
import { mountTenantPgStorage } from './seams/storage-pg-plugin.js'
import {
  TenantPgSessionPersistenceService,
  TenantPgSessionSearchService,
} from './seams/session-persistence-pg-plugin.js'
import { TenantPgAttachmentStore } from './seams/attachments-pg-plugin.js'
import { TenantRemoteSandboxProvider } from './seams/remote-sandbox-plugin.js'
import {
  mountTenantBridge,
  type CancelExpiredTurnsOptions,
  type ReapIdleSessionsOptions,
} from './seams/tenant-bridge-plugin.js'

/** Default offline (0 WS, 0 active turns, 0 in-flight HTTP) UserHost idle TTL: tightened from 10m -> 3m (INV-U6). */
export const DEFAULT_USER_HOST_IDLE_MS = 3 * 60_000
/** Default max live root sessions retained in memory per long-lived UserHost before LRU eviction to PG (INV-U6). */
export const DEFAULT_USER_MAX_LIVE_SESSIONS = 4
/** Default idle age before an unfollowed excess session is LRU-evicted back to PG (INV-U6). */
export const DEFAULT_SESSION_IDLE_EVICT_MS = 10 * 60_000

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const OPENUI_FEATURE_ENTRY = path.resolve(REPO_ROOT, 'plugins/features/openui/dist/index.js')

const PROFILE_ROOT_FILENAME = 'cordis.yml'
const PROFILE_ROOT_CONFIG = '# dsh-server v2 runtime root\n[]\n'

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

const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'NODE_ENV', 'COLORTERM', 'FORCE_COLOR'] as const

/**
 * Build a strictly allowlisted environment snapshot for DSH hosts.
 * Never leaks cluster credentials (`DATABASE_URL`, `REDIS_URL`, `DSH_INTERNAL_SECRET`,
 * `DSH_SERVER_KEY_ENCRYPTION_SECRET`, `POSTGRES_PASSWORD`, etc.) into Cordis hosts.
 */
function buildSanitizedEnvironment(overrides: Record<string, string>): LaunchEnvironmentSnapshot {
  const safe: Record<string, string> = {}
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key]
    if (typeof val === 'string' && val.length > 0) safe[key] = val
  }
  for (const [k, v] of Object.entries(overrides)) {
    safe[k] = v
  }
  return createLaunchEnvironmentSnapshot([{ source: 'process', values: safe }])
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
  const environment = buildSanitizedEnvironment({
    DSH_HOME: opts.dshHome,
    HOME: path.join(os.tmpdir(), 'dsh-worker-shell-scratch'),
  })

  return { profile, resolution, profileContext, rootConfig, basePatches, environment, pluginPackages }
}

/** Patch layer for the Process-Shared Shell (Branch 1 static/plugins + Branch 2 index HTML). */
export function buildSharedShellPatches(trustedHosts: string[], port: number): CordisPatchLayer[] {
  return [
    disablePlugin('webserver'),
    disablePlugin('authentication-token'),
    disablePlugin('hmr'),
    disablePlugin('client-hmr'),
    disablePlugin('cordis-host-runner'),
    disablePlugin('desktop-product-telemetry'),
    disablePlugin('open-in-app'),
    disablePlugin('ui-open-in-app'),
    disablePlugin('ui-deliverables'),
    disablePlugin('shared-texture'),
    disablePlugin('plugin-manager'),
    disablePlugin('tool-plugin-manager'),
    disablePlugin('ui-plugin-manager'),
    disablePlugin('plugin-recommendations'),
    disablePlugin('client-ui-plugin-recommendations'),
    disablePlugin('creation-recommendations'),
    disablePlugin('client-ui-creation-recommendations'),
    disablePlugin('llm-deepseek-account'),
    disablePlugin('ui-settings-account'),
    disablePlugin('ui-account-notifications'),
    disablePlugin('ui-settings-models'),
    disablePlugin('remote-connection'),
    disablePlugin('schedule'),
    disablePlugin('mcp-manager'),
    disablePlugin('mcp-account'),
    disablePlugin('config-editor'),
    disablePlugin('settings'),
    disablePlugin('settings-controller'),
    // Symmetrically disable desktop/unused client-UI modules whose server RPCs are disabled in UserHost (P1-1)
    disablePlugin('deepseek-chat-import'),
    disablePlugin('action-cards'),
    disablePlugin('client-ui-action-cards'),
    disablePlugin('device-hub'),
    disablePlugin('ui-device-info'),
    disablePlugin('plugin-inventory'),
    enablePlugin('ui-sidebar-browser'),
    patchPluginConfig('web-startup', {
      host: '127.0.0.1',
      port,
      trustedHosts,
      openBrowser: false,
      printUrl: false,
    }),
    patchPluginConfig('web-runtime', {
      openBrowser: false,
      printUrl: false,
    }),
    insertPlugin('dsh-server-feature-openui', OPENUI_FEATURE_ENTRY),
  ]
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return fallback
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

export function resolveMockLlmModelConfig(env: NodeJS.ProcessEnv = process.env): {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
} {
  const contextWindow = parsePositiveIntEnv(env.DSH_MOCK_LLM_CONTEXT_WINDOW, 1_000_000, 16_384, 10_000_000)
  const rawMaxTokens = parsePositiveIntEnv(env.DSH_MOCK_LLM_MAX_TOKENS, 32_768, 1_024, 262_144)
  return {
    id: env.DSH_MOCK_LLM_MODEL?.trim() || 'mock-llm-v1',
    name: 'Mock LLM Replay',
    contextWindow,
    maxTokens: Math.min(rawMaxTokens, Math.floor(contextWindow / 2)),
  }
}

/** Patch layer for each isolated Per-User `UserHost` Cordis instance (Branch 3 dynamic traffic). */
export function buildUserHostPatches(opts: {
  trustedHosts: string[]
  port: number
  workspaceRoot: string
  maxSubagentsPerTree: number
}): CordisPatchLayer[] {
  return [
    // Process-global singletons & static frontend shell stay ONLY in the Shared Shell!
    disablePlugin('webserver'),
    disablePlugin('web-runtime'),
    disablePlugin('modules'),
    disablePlugin('hmr'),
    disablePlugin('client-hmr'),
    disablePlugin('cordis-host-runner'),
    disablePlugin('desktop-product-telemetry'),
    disablePlugin('authentication-token'),
    disablePlugin('harness-dev-context'),
    disablePlugin('remote-connection'),
    // Critical multi-tenant safety: disable disk profile editor (`config-editor`/`settings`) so
    // `session/selectModel` or settings writes NEVER overwrite shared `profiles/web/cordis.patch.yml`
    // or call `reconcileProfilePatches()` (which drops in-memory UserHost security patches and kills live WSs).
    disablePlugin('config-editor'),
    disablePlugin('settings'),
    disablePlugin('settings-controller'),
    // Disabled host-escape / desktop / single-user / unsafe plugins
    disablePlugin('terminal-controller'),
    disablePlugin('job-controller'),
    disablePlugin('schedule'),
    disablePlugin('mcp-manager'),
    disablePlugin('mcp-account'),
    disablePlugin('open-in-app'),
    disablePlugin('ui-open-in-app'),
    disablePlugin('ui-deliverables'),
    disablePlugin('shared-texture'),
    disablePlugin('plugin-manager'),
    disablePlugin('tool-plugin-manager'),
    disablePlugin('ui-plugin-manager'),
    disablePlugin('plugin-recommendations'),
    disablePlugin('client-ui-plugin-recommendations'),
    disablePlugin('creation-recommendations'),
    disablePlugin('client-ui-creation-recommendations'),
    disablePlugin('llm-deepseek-account'),
    disablePlugin('deepseek-account'),
    disablePlugin('cli-account'),
    disablePlugin('ui-connector-account'),
    disablePlugin('client-ui-connectors'),
    disablePlugin('ui-settings-account'),
    disablePlugin('ui-account-notifications'),
    disablePlugin('ui-settings-models'),
    // Slim Per-User UserHost (INV-HP-6): browser UI assets & client module roster are served
    // exclusively by Process-Shared Shell (Branch 1/2), and telemetry is collected by ClusterNodeReporter.
    disablePlugin('otel'),
    disablePlugin('session-telemetry-otel'),
    disablePlugin('product-analytics'),
    disablePlugin('ui-file-actions'),
    disablePlugin('ui-context-menu'),
    disablePlugin('ui-sidebar'),
    disablePlugin('ui-sidebar-right'),
    disablePlugin('ui-code-viewer'),
    disablePlugin('ui-sidebar-documentpreview'),
    disablePlugin('ui-sidebar-browser'),
    disablePlugin('ui-sidebar-terminal'),
    disablePlugin('ui-sidebar-files'),
    disablePlugin('ui-settings'),
    disablePlugin('ui-settings-general'),
    disablePlugin('ui-device-info'),
    disablePlugin('ui-conversation'),
    disablePlugin('ui-approval'),
    // Additional confirmed browser-only client-UI & unused desktop plugins (INV-H6);
    // Shared Shell (Branches 1/2) serves all frontend UI assets, keeping server-side tools/APIs 100% intact.
    disablePlugin('ui-theme'),
    disablePlugin('ui-shortcuts'),
    disablePlugin('ui-layout'),
    disablePlugin('ui-responsive'),
    disablePlugin('ui-react'),
    disablePlugin('ui-slots'),
    disablePlugin('ui-primitives'),
    disablePlugin('ui-dockkit'),
    disablePlugin('ui-renderer'),
    disablePlugin('ui-session'),
    disablePlugin('ui-chat'),
    disablePlugin('ui-brand-official'),
    disablePlugin('ui-attachment'),
    disablePlugin('ui-file-drag'),
    disablePlugin('ui-tool'),
    disablePlugin('ui-cordis'),
    disablePlugin('client-ui-action-cards'),
    disablePlugin('ui-workspace'),
    disablePlugin('ui-directory-picker-browse'),
    disablePlugin('ui-directory-picker-native'),
    disablePlugin('ui-input-trigger'),
    disablePlugin('ui-commands'),
    disablePlugin('ui-skill'),
    disablePlugin('ui-agent-team'),
    disablePlugin('ui-subagent'),
    disablePlugin('ui-reference'),
    disablePlugin('ui-secret-mask'),
    disablePlugin('ui-jobs'),
    disablePlugin('ui-schedule'),
    disablePlugin('ui-session-panel'),
    disablePlugin('ui-goal'),
    disablePlugin('ui-message-feedback'),
    disablePlugin('ui-model-selection'),
    disablePlugin('ui-permission'),
    disablePlugin('ui-agent-preset'),
    disablePlugin('ui-settings-session-log'),
    disablePlugin('ui-settings-shell'),
    // INV-S5: Disable per-UserHost 100ms fs.watchFile ancestor polling over shared NFS paths
    // (eliminates StatWatcher MaxListenersExceededWarning and thousands of redundant stat() calls/s;
    // skills are still discovered on demand).
    patchPluginConfig('skill-filesystem', { watch: false }),
    disablePlugin('ui-settings-agent-loop'),
    disablePlugin('ui-settings-subagent'),
    disablePlugin('ui-settings-web-search'),
    disablePlugin('ui-plan'),
    disablePlugin('ui-user-questions'),
    disablePlugin('cordis-client-runner'),
    disablePlugin('script-realm'),
    disablePlugin('script-realm-iframe'),
    disablePlugin('device-hub'),
    disablePlugin('deepseek-chat-import'),
    disablePlugin('action-cards'),
    disablePlugin('plugin-inventory'),
    // INV-U6: 9 additional audited zero-RPC / browser-only / Windows-only plugins (zero server typert endpoints,
    // zero provide; disabling `plugin-package-inventory-deepseek` also eliminates per-LLM-turn sync fs reads).
    // Server-RPC plugins (`ui-session-status`, `file-upload`, `ui-trajectory`, `connection`) remain enabled.
    disablePlugin('pwsh-sandbox'),
    disablePlugin('tool-pwsh'),
    disablePlugin('plugin-package-inventory-deepseek'),
    disablePlugin('locale'),
    disablePlugin('shortcuts'),
    disablePlugin('resources'),
    disablePlugin('input-trigger'),
    disablePlugin('client-commands'),
    disablePlugin('entry-customization'),
    ...((process.env.DSH_DISABLE_AUTO_SESSION_TITLE ?? '').trim().toLowerCase() === 'true'
      ? [disablePlugin('session-title-llm')]
      : []),
    // Local file / SQLite backends replaced by our 4 tenant-bound Cloud Seams
    disablePlugin('session-persistence-jsonl'),
    disablePlugin('session-search-sqlite'),
    disablePlugin('storage-json'),
    disablePlugin('attachment-local'),
    disablePlugin('fs-sandbox'),
    disablePlugin('sandbox'),
    // Keep ctx.sessionQuery active (required by session-controller & session-reference)
    // while setting openAt='never' so no SQLite DB file is opened; FTS runs in PG via TenantPgSessionSearchService!
    patchPluginConfig('session-query-sqlite', {
      path: ':memory:',
      openAt: 'never',
    }),
    // INV-U7: Tighten outbound `web-fetch-http` response & timeout bounds for high-density multi-tenant Workers
    // (cuts peak concurrent fetch buffer RAM by 60% vs 5MiB default and fails dead upstream sites in 15s).
    patchPluginConfig('web-fetch-http', {
      maxResponseBytes: parsePositiveIntEnv(process.env.DSH_WEB_FETCH_MAX_BYTES, 2_097_152, 65_536, 20_971_520),
      maxBodyChars: parsePositiveIntEnv(process.env.DSH_WEB_FETCH_MAX_BODY_CHARS, 100_000, 4_096, 1_000_000),
      timeoutMs: parsePositiveIntEnv(process.env.DSH_WEB_FETCH_TIMEOUT_MS, 15_000, 1_000, 120_000),
      maxRedirects: parsePositiveIntEnv(process.env.DSH_WEB_FETCH_MAX_REDIRECTS, 3, 0, 10),
    }),
    // Public internet / Cloudflare WS heartbeat (20s instead of 2s loopback default)
    patchPluginConfig('typert-gateway', {
      websocketHeartbeatIntervalMs: 20_000,
    }),
    patchPluginConfig('web-startup', {
      host: '127.0.0.1',
      port: opts.port,
      trustedHosts: opts.trustedHosts,
      openBrowser: false,
      printUrl: false,
    }),
    patchPluginConfig('sandbox-policy', {
      mode: 'workspace-write',
      workspaceRoot: opts.workspaceRoot,
    }),
    patchPluginConfig(
      'permission',
      {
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
      '@deepseek-ai/dsh-permission-presets',
    ),
    patchPluginConfig(
      'subagent',
      {
        maxActiveSubagents: opts.maxSubagentsPerTree,
      },
      '@deepseek-ai/dsh-subagent',
    ),
    ...(process.env.DSH_MOCK_LLM_URL?.trim()
      ? [
          patchPluginConfig('llm-pi-ai', {
            providers: {
              'openai-compatible': {
                displayName: 'Mock LLM',
                api: 'openai-completions',
                baseURL: process.env.DSH_MOCK_LLM_URL.trim().replace(/\/+$/, ''),
                apiKeyEnv: 'OPENAI_COMPAT_API_KEY',
                models: [resolveMockLlmModelConfig(process.env)],
              },
            },
          }),
          patchPluginConfig(
            'auxiliary-model',
            {
              model: {
                provider: 'openai-compatible',
                model: process.env.DSH_MOCK_LLM_MODEL?.trim() || 'mock-llm-v1',
              },
              candidates: [
                {
                  provider: 'openai-compatible',
                  model: process.env.DSH_MOCK_LLM_MODEL?.trim() || 'mock-llm-v1',
                },
              ],
            },
            '@deepseek-ai/dsh-auxiliary-model',
          ),
        ]
      : []),
    insertPlugin('dsh-server-feature-openui', OPENUI_FEATURE_ENTRY),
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
  const shellScratchHome = path.join(os.tmpdir(), 'dsh-worker-shell-scratch')
  await fsp.mkdir(shellScratchHome, { recursive: true })

  const patches = [...opts.runtime.basePatches, ...buildSharedShellPatches(opts.trustedHosts, opts.port)]
  const ctx = await boot('dsh-worker-shell', opts.runtime.rootConfig, patches, async (hostCtx) => {
    hostCtx.provide('profileContext', {
      ...opts.runtime.profileContext,
      home: shellScratchHome,
      cwd: shellScratchHome,
    })
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, opts.runtime.environment)
    hostCtx.provide('pluginPackages', opts.runtime.pluginPackages)
    provideCmdline(hostCtx, {
      args: ['--no-open'],
      exit: () => {},
      ready: appReady.service,
    })

    webServer = new ScopedWebServer(hostCtx, { host: '127.0.0.1', port: opts.port })

    hostCtx.inject(['connection', 'connection:authentication'], (connCtx) => {
      const conn = getConnectionService(connCtx)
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
      await webServer.closeAllUpgradedSockets().catch((err) => logWarn('shared-shell', 'closeAllUpgradedSockets failed', err))
    },
  }
}

export interface UserHostInstance {
  userId: string
  username: string
  role: UserRecord['role']
  ctx: Context
  webServer: ScopedWebServer
  persistence: TenantPgSessionPersistenceService
  getUserPeer: () => PeerScope | null
  updateQuota: (nextQuota: UserQuota) => void
  createdAt: number
  lastActivityAt: number
  activeTurns: number
  inFlightHttpRequests?: number
  beginHttpRequest?: () => () => void
  getWsCount: () => number
  /** Timestamp when active WS count dropped to 0 (`null` while >= 1 WS is connected). */
  zeroWsSince?: number | null
  /** Last HTTP RPC activity timestamp (protects active headless HTTP/polling clients from false orphan cancel). */
  lastHttpActivityAt?: number
  /** Best-effort cancel & release for offline orphan or max-wall-clock turns (INV-H5). */
  cancelExpiredTurns?: (params: CancelExpiredTurnsOptions) => number
  /** Safe Session-level idle LRU eviction back to PG while preserving browser sidebar (INV-U6). */
  reapIdleSessions?: (params: ReapIdleSessionsOptions) => Promise<number>
  dispose: () => Promise<void>
}

export class WorkerMemoryPressureError extends Error {
  readonly code = 'WORKER_MEMORY_PRESSURE'
  readonly statusCode = 503
  readonly retryAfterSec = 3

  constructor(
    readonly usedMb: number,
    readonly limitMb: number,
    readonly pct: number,
  ) {
    super(
      `Worker container memory at ${pct.toFixed(1)}% (${Math.round(usedMb)}MB / ${Math.round(limitMb)}MB); rejecting new cold-boot to protect live sessions`,
    )
    this.name = 'WorkerMemoryPressureError'
  }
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
  rebalanceIdleGraceMs?: number
  /** Container working-set memory % threshold that tightens offline-host fast-reap (default 60). */
  reapPressureMemPct?: number
  /** Container working-set memory % hard ceiling rejecting NEW cold-boots with 503 (default 88, 0 disables). */
  admissionMemPct?: number
  /** Grace window before auto-cancelling active turns after ALL client WS connections close (default 600_000ms = 10m; 0 disables). */
  orphanTurnGraceMs?: number
  /** Hard wall-clock ceiling for any single active turn even with WS open (default 2_700_000ms = 45m; 0 disables). */
  maxTurnWallMs?: number
  /** Max live root sessions retained in memory per long-lived UserHost before LRU eviction (default 4; 0 disables). */
  maxLiveSessionsPerUser?: number
  /** Idle age before an unfollowed excess session is LRU-evicted back to PG (default 10m; tightened to 2m under RAM pressure). */
  sessionIdleEvictMs?: number
  /** Optional memory probe override for deterministic unit testing. */
  memoryProbeImpl?: () => Promise<{ usedMb: number; limitMb?: number }>
  createUserHostImpl?: (user: UserRecord, quota: UserQuota) => Promise<UserHostInstance>
}

/**
 * Manages the in-process pool of isolated Per-User Cordis `UserHost` instances.
 *
 * - Lazy-creates `UserHost(userId)` on first Branch 3 request (`/api/*` or `/api/remote.mux`)
 * - Deduplicates concurrent wakeups for the same `userId`
 * - Enforces container working-set RAM fast-reap (60%) + cold-boot anti-OOM admission guard (88%)
 * - Sweeps orphan turns after WS disconnect grace + max-wall ceiling so zombie turns never pin memory
 * - Safely LRU-evicts excess idle unfollowed sessions inside long-lived UserHosts back to PG (INV-U6)
 * - Tracks live WebSocket connections, in-flight HTTP RPCs, and active prompt turns per user
 * - Automatically evicts idle hosts (`flush → release owner_fence → dispose → delete Redis route`)
 * - Supports instant `evict(userId)` (kick/reroute) and graceful `drainAll(timeoutMs)` (rolling deploy)
 */
export class UserHostManager {
  private readonly hosts = new Map<string, UserHostInstance>()
  private readonly booting = new Map<string, Promise<UserHostInstance>>()
  private readonly idleTtlMs: number
  private readonly rebalanceIdleGraceMs: number
  private readonly reapPressureMemPct: number
  private readonly admissionMemPct: number
  private readonly orphanTurnGraceMs: number
  private readonly maxTurnWallMs: number
  private readonly maxLiveSessionsPerUser: number
  private readonly sessionIdleEvictMs: number
  private maxConcurrentBoots: number
  private activeBoots = 0
  private readonly bootWaiters: Array<() => void> = []
  private reaperTimer: NodeJS.Timeout | null = null
  private leaseTimer: NodeJS.Timeout | null = null
  private containerMemLimitMb: number | undefined
  private containerMemLimitProbed = false
  private lastForcedGcAt = 0
  private draining = false
  private drainInFlight: Promise<void> | null = null

  constructor(private readonly opts: UserHostManagerOptions) {
    this.idleTtlMs = opts.idleTtlMs ?? Number(process.env.DSH_USER_HOST_IDLE_MS ?? DEFAULT_USER_HOST_IDLE_MS)
    const envGraceRaw = process.env.DSH_REBALANCE_IDLE_GRACE_MS?.trim()
    const rawGrace =
      opts.rebalanceIdleGraceMs ?? (envGraceRaw && envGraceRaw.length > 0 ? Number(envGraceRaw) : 15_000)
    this.rebalanceIdleGraceMs = Number.isFinite(rawGrace) && rawGrace >= 0 ? Math.floor(rawGrace) : 15_000
    const rawReapPct = opts.reapPressureMemPct ?? Number(process.env.DSH_WORKER_REAP_MEM_PCT ?? 60)
    this.reapPressureMemPct =
      Number.isFinite(rawReapPct) && rawReapPct >= 30 && rawReapPct <= 95 ? rawReapPct : 60
    const rawAdmPct = opts.admissionMemPct ?? Number(process.env.DSH_WORKER_ADMISSION_MEM_PCT ?? 88)
    this.admissionMemPct =
      rawAdmPct === 0 ? 0 : Number.isFinite(rawAdmPct) && rawAdmPct >= 50 && rawAdmPct <= 99 ? rawAdmPct : 88
    const rawOrphanMs = opts.orphanTurnGraceMs ?? Number(process.env.DSH_ORPHAN_TURN_GRACE_MS ?? 600_000)
    this.orphanTurnGraceMs = Number.isFinite(rawOrphanMs) && rawOrphanMs >= 0 ? Math.floor(rawOrphanMs) : 600_000
    const rawMaxWallMs = opts.maxTurnWallMs ?? Number(process.env.DSH_MAX_TURN_WALL_MS ?? 2_700_000)
    this.maxTurnWallMs = Number.isFinite(rawMaxWallMs) && rawMaxWallMs >= 0 ? Math.floor(rawMaxWallMs) : 2_700_000
    const envMaxSessionsRaw = process.env.DSH_USER_MAX_LIVE_SESSIONS?.trim()
    const rawMaxSessions =
      opts.maxLiveSessionsPerUser ??
      (envMaxSessionsRaw ? Number(envMaxSessionsRaw) : DEFAULT_USER_MAX_LIVE_SESSIONS)
    this.maxLiveSessionsPerUser =
      rawMaxSessions === 0
        ? 0
        : Number.isFinite(rawMaxSessions) && rawMaxSessions >= 1
          ? Math.min(64, Math.floor(rawMaxSessions))
          : DEFAULT_USER_MAX_LIVE_SESSIONS
    const rawSessionIdleMs =
      opts.sessionIdleEvictMs ?? Number(process.env.DSH_SESSION_IDLE_EVICT_MS ?? DEFAULT_SESSION_IDLE_EVICT_MS)
    this.sessionIdleEvictMs =
      Number.isFinite(rawSessionIdleMs) && rawSessionIdleMs >= 10_000
        ? Math.floor(rawSessionIdleMs)
        : DEFAULT_SESSION_IDLE_EVICT_MS
    const autoBoots = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)))
    const rawBoots = Number(process.env.DSH_MAX_CONCURRENT_BOOTS ?? autoBoots)
    this.maxConcurrentBoots = Number.isFinite(rawBoots) && rawBoots >= 1 ? Math.min(8, Math.floor(rawBoots)) : autoBoots
    // Check idle hosts & orphan turns at most every 30s (faster when idleTtlMs is short) so rotating-user memory stays bounded.
    const reaperIntervalMs = Math.min(30_000, Math.max(5_000, Math.floor(this.idleTtlMs / 2)))
    this.reaperTimer = setInterval(() => {
      void this.reapIdleHosts().catch((err) => logWarn('user-host-manager', 'reapIdleHosts failed', err))
    }, reaperIntervalMs)
    this.reaperTimer.unref()
    this.leaseTimer = setInterval(() => {
      void this.renewAllHostLeases().catch((err) =>
        logWarn('user-host-manager', `Batched lease renewal failed on node=${this.opts.nodeId}`, err),
      )
    }, 30_000)
    this.leaseTimer.unref()
  }

  private async sampleMemoryUsage(): Promise<{ usedMb: number; limitMb?: number; pct: number }> {
    if (this.opts.memoryProbeImpl) {
      const probed = await this.opts.memoryProbeImpl()
      const limitMb = typeof probed.limitMb === 'number' && probed.limitMb > 0 ? probed.limitMb : undefined
      const usedMb = Math.max(0, Number(probed.usedMb) || 0)
      return { usedMb, limitMb, pct: limitMb ? (usedMb / limitMb) * 100 : 0 }
    }
    if (!this.containerMemLimitProbed) {
      this.containerMemLimitProbed = true
      this.containerMemLimitMb = await detectContainerMemoryLimitMb().catch(() => undefined)
    }
    const rssMb = process.memoryUsage().rss / (1024 * 1024)
    const cgroupMb =
      this.containerMemLimitMb !== undefined
        ? await detectContainerMemoryWorkingSetMb().catch(() => undefined)
        : undefined
    const usedMb = cgroupMb !== undefined ? cgroupMb : rssMb
    const limitMb = this.containerMemLimitMb
    return {
      usedMb,
      limitMb,
      pct: limitMb && limitMb > 0 ? (usedMb / limitMb) * 100 : 0,
    }
  }

  /**
   * Cold-Boot Anti-OOM Admission Guard (INV-H3):
   * Protects existing live sessions from container OOM kills when a rotating surge pushes
   * working-set RAM >= `admissionMemPct` (default 88%). First attempts a synchronous offline
   * idle reap; if still over threshold, rejects ONLY the new cold-boot with retryable 503.
   */
  private async checkColdBootAdmission(userId: string): Promise<void> {
    if (this.admissionMemPct <= 0) return
    let mem = await this.sampleMemoryUsage()
    if (!mem.limitMb || mem.limitMb <= 0 || mem.pct < this.admissionMemPct) return
    await this.reapIdleHosts().catch(() => 0)
    mem = await this.sampleMemoryUsage()
    if (mem.limitMb && mem.limitMb > 0 && mem.pct >= this.admissionMemPct) {
      logWarn(
        'user-host-manager',
        `${this.opts.nodeId} rejecting cold-boot for user=${userId}: container working-set RAM ${mem.pct.toFixed(1)}% (${Math.round(mem.usedMb)}MB / ${Math.round(mem.limitMb)}MB, hosts=${this.hosts.size})`,
      )
      throw new WorkerMemoryPressureError(mem.usedMb, mem.limitMb, mem.pct)
    }
  }

  /** Single Worker-level batched `owner_fence` renewal across all loaded UserHost log stores. */
  async renewAllHostLeases(): Promise<{ renewed: number; lostSessionIds: string[] }> {
    const stores: PgSessionLogStore[] = []
    for (const host of this.hosts.values()) {
      if (host.persistence?.logStore) stores.push(host.persistence.logStore)
    }
    if (stores.length === 0) return { renewed: 0, lostSessionIds: [] }
    const res = await PgSessionLogStore.renewLeasesForStores(this.opts.pool, this.opts.nodeId, stores)
    if (res.lostSessionIds.length > 0) {
      logWarn(
        'user-host-manager',
        `Lost owner_fence for ${res.lostSessionIds.length} session(s) on node=${this.opts.nodeId}: ${res.lostSessionIds.join(',')}`,
      )
    }
    return res
  }

  getMaxConcurrentBoots(): number {
    return this.maxConcurrentBoots
  }

  private drainBootWaiters(): void {
    while (this.activeBoots < this.maxConcurrentBoots && this.bootWaiters.length > 0) {
      const wake = this.bootWaiters.shift()
      if (wake) {
        // Transfer slot ownership synchronously BEFORE scheduling the waiter microtask
        // so concurrent callers can never exceed `maxConcurrentBoots` (fixes P0-2).
        this.activeBoots++
        wake()
      }
    }
  }

  setMaxConcurrentBoots(next: number): number {
    if (Number.isFinite(next) && next >= 1) {
      this.maxConcurrentBoots = Math.max(1, Math.min(8, Math.floor(next)))
      this.drainBootWaiters()
    }
    return this.maxConcurrentBoots
  }

  private async acquireBootSlot(): Promise<void> {
    if (this.activeBoots < this.maxConcurrentBoots && this.bootWaiters.length === 0) {
      this.activeBoots++
      return
    }
    await new Promise<void>((resolve) => {
      this.bootWaiters.push(resolve)
    })
  }

  private releaseBootSlot(): void {
    this.activeBoots = Math.max(0, this.activeBoots - 1)
    this.drainBootWaiters()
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
      maxConcurrentBoots: this.maxConcurrentBoots,
      users,
    }
  }

  private readonly userInvalidationGen = new Map<string, number>()
  private readonly userKickGen = new Map<string, number>()

  invalidateUser(userId: string, forceEvict = false): void {
    this.userInvalidationGen.set(userId, (this.userInvalidationGen.get(userId) ?? 0) + 1)
    if (this.userInvalidationGen.size > 4096) {
      const oldest = this.userInvalidationGen.keys().next().value
      if (oldest !== undefined) this.userInvalidationGen.delete(oldest)
    }
    if (forceEvict) {
      this.userKickGen.set(userId, (this.userKickGen.get(userId) ?? 0) + 1)
      if (this.userKickGen.size > 4096) {
        const oldest = this.userKickGen.keys().next().value
        if (oldest !== undefined) this.userKickGen.delete(oldest)
      }
    }
  }

  private readonly evicting = new Map<string, Promise<void>>()
  private readonly acquireWaiters = new Map<string, number>()
  private reapInFlight: Promise<number> | null = null

  getIfLoaded(userId: string): UserHostInstance | undefined {
    return this.hosts.get(userId)
  }

  async acquire(user: UserRecord, quota: UserQuota): Promise<UserHostInstance> {
    // Wait for any in-flight eviction of this user to finish flushing PG owner_fence before booting (P1-3 / R2-P1-2).
    // Increment acquireWaiters so idle eviction preserves the Redis route when traffic arrives mid-dispose.
    if (this.evicting.has(user.id)) {
      this.acquireWaiters.set(user.id, (this.acquireWaiters.get(user.id) ?? 0) + 1)
      try {
        while (this.evicting.has(user.id)) {
          await this.evicting.get(user.id)
        }
      } finally {
        const rem = (this.acquireWaiters.get(user.id) ?? 1) - 1
        if (rem <= 0) this.acquireWaiters.delete(user.id)
        else this.acquireWaiters.set(user.id, rem)
      }
    }
    const existing = this.hosts.get(user.id)
    if (existing) {
      if (existing.role !== user.role) {
        await this.evict(user.id)
      } else {
        existing.lastActivityAt = Date.now()
        existing.updateQuota(quota)
        return existing
      }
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
    const startGen = this.userInvalidationGen.get(user.id) ?? 0
    const startKickGen = this.userKickGen.get(user.id) ?? 0
    await this.acquireBootSlot()
    // Yield once so pending heartbeats, health probes, and PG TCP handshakes are never starved during cold-boot bursts.
    await new Promise<void>((r) => setImmediate(r))
    try {
      await this.checkColdBootAdmission(user.id)
      const inst = this.opts.createUserHostImpl
        ? await this.opts.createUserHostImpl(user, quota)
        : await this.createUserHostInner(user, quota)
      // P2-3: If kick/reroute arrived while booting, dispose immediately so user cannot remain pinned here.
      if ((this.userKickGen.get(user.id) ?? 0) !== startKickGen) {
        this.hosts.delete(user.id)
        await inst.dispose().catch(() => {})
        throw new Error(`User ${user.id} was kicked or rerouted during UserHost boot`)
      }
      // P2-3: If invalidate_user arrived while booting, re-verify live user state from PG before exposing host.
      if ((this.userInvalidationGen.get(user.id) ?? 0) !== startGen) {
        const fresh = await this.opts.store.findUserById(user.id, { bypassCache: true })
        if (!fresh || fresh.status !== 'active' || fresh.role !== user.role) {
          this.hosts.delete(user.id)
          await inst.dispose().catch(() => {})
          throw new Error(`User ${user.id} was invalidated or disabled during UserHost boot`)
        }
        inst.updateQuota(fresh.quota)
      }
      this.hosts.set(user.id, inst)
      return inst
    } finally {
      this.releaseBootSlot()
    }
  }

  private async createUserHostInner(user: UserRecord, quota: UserQuota): Promise<UserHostInstance> {
    const workspaceRoot = path.resolve(this.opts.usersRoot, user.id, 'workspace')
    const userTmpDir = path.resolve(this.opts.usersRoot, user.id, 'tmp')
    const userDshHome = path.resolve(this.opts.usersRoot, user.id, '.dsh')
    await fsp.mkdir(workspaceRoot, { recursive: true, mode: 0o750 })
    await fsp.mkdir(userTmpDir, { recursive: true, mode: 0o750 })
    await fsp.mkdir(userDshHome, { recursive: true, mode: 0o750 })

    const userEnvironment = buildSanitizedEnvironment({
      HOME: workspaceRoot,
      TMPDIR: userTmpDir,
      DSH_HOME: userDshHome,
    })

    const appReady = createAppReady()
    let webServer!: ScopedWebServer
    let persistence!: TenantPgSessionPersistenceService
    let getUserPeer: () => PeerScope | null = () => null
    let getActiveTurnCount: () => number = () => 0
    let releaseAllActiveTurns: () => void = () => {}
    let cancelExpiredTurns: (params: CancelExpiredTurnsOptions) => number = () => 0
    let reapIdleSessions: (params: ReapIdleSessionsOptions) => Promise<number> = async () => 0
    let liveQuota: UserQuota = quota
    let bridgeUpdateQuota: (nextQuota: UserQuota) => void = () => {}
    let lastActivityAt = Date.now()
    let zeroWsSince: number | null = Date.now()

    const patches = [
      ...this.opts.runtime.basePatches,
      ...buildUserHostPatches({
        trustedHosts: this.opts.trustedHosts,
        port: this.opts.port,
        workspaceRoot,
        maxSubagentsPerTree: quota.maxSubagentsPerTree,
      }),
    ]

    const isNodeAlive = async (remoteNodeId: string): Promise<boolean> => {
      if (!this.opts.bus) return false
      const hb = await this.opts.bus.getNode(remoteNodeId)
      return Boolean(hb && hb.status === 'online')
    }

    const ctx = await boot(`dsh-user-${user.id}`, this.opts.runtime.rootConfig, patches, async (hostCtx) => {
      hostCtx.provide('profileContext', {
        ...this.opts.runtime.profileContext,
        cwd: workspaceRoot,
        home: userDshHome,
      })
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, userEnvironment)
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
          zeroWsSince = null
        },
        onSocketClosed: () => {
          const nowTs = Date.now()
          lastActivityAt = nowTs
          if (webServer && webServer.activeUpgradeSocketCount === 0) {
            zeroWsSince = nowTs
          }
        },
      })

      // 2. Seam 1: Tenant-bound PostgreSQL Session Persistence (owner_fence) + PG Full-Text Search
      persistence = new TenantPgSessionPersistenceService(hostCtx, this.opts.pool, user.id, this.opts.nodeId, {
        isNodeAlive,
        disableLocalLeaseTimer: true,
      })
      new TenantPgSessionSearchService(hostCtx, persistence.logStore, user.id)

      // 3. Seam 2: Tenant-bound PostgreSQL KV Storage (`storage-pg` replacing `storage-json`)
      mountTenantPgStorage(hostCtx, this.opts.storageRepo, user.id)

      // 4. Seam 3: Tenant-bound PostgreSQL / S3 Attachments (`attachments-pg` replacing `attachment-local`)
      new TenantPgAttachmentStore(hostCtx, this.opts.attachmentRepo, user.id)

      // 5. Seam 4: Tenant-bound Remote Sandbox Pool driver (`ctx.sandbox` -> dynamic Redis `sandbox-1..N` + native C proxy)
      new TenantRemoteSandboxProvider(hostCtx, {
        userId: user.id,
        username: user.username,
        workspaceRoot,
        allowNetwork: () => liveQuota.allowSandboxNetwork,
        bus: this.opts.bus,
        sandboxPoolUrl: this.opts.sandboxPoolUrl,
      })

      // 6. Per-User FS jail, Peer binding, BYOK LLM & authoritative active-turn tracking (INV-T1)
      const bridge = mountTenantBridge(hostCtx, {
        store: this.opts.store,
        quotaManager: this.opts.quotaManager,
        user,
        quota,
        usersRoot: this.opts.usersRoot,
        workspaceRoot,
        onTurnStart: () => {
          lastActivityAt = Date.now()
        },
        onTurnEnd: () => {
          lastActivityAt = Date.now()
        },
        onTurnActivity: () => {
          lastActivityAt = Date.now()
        },
      })
      getUserPeer = bridge.getUserPeer
      getActiveTurnCount = bridge.getActiveTurnCount
      releaseAllActiveTurns = bridge.releaseAllActiveTurns
      cancelExpiredTurns = bridge.cancelExpiredTurns
      reapIdleSessions = bridge.reapIdleSessions
      bridgeUpdateQuota = bridge.updateQuota
    })

    if (ctx.fiber.state === FiberState.ACTIVE) {
      appReady.commit()
    }

    // Wait briefly for core async Cordis services (`workspace` -> `workspaceController` +
    // `sessionController` + `permissionPresets` + `api-gateway` WS `/api/remote.mux`) to
    // finish `[Service.init]()`. If any core service failed to activate (e.g. transient DB timeout),
    // dispose immediately instead of caching a broken zombie UserHost!
    const readyDeadline = Date.now() + 10_000
    while (
      Date.now() < readyDeadline &&
      (!webServer.hasUpgrade('/api/remote.mux') ||
        !ctx.get('workspaceController') ||
        !ctx.get('sessionController') ||
        !ctx.get('permissionPresets'))
    ) {
      await new Promise((r) => setTimeout(r, 20))
    }

    const missingCore: string[] = []
    if (!webServer.hasUpgrade('/api/remote.mux')) missingCore.push('/api/remote.mux')
    if (!ctx.get('workspaceController')) missingCore.push('workspaceController')
    if (!ctx.get('sessionController')) missingCore.push('sessionController')
    if (!ctx.get('permissionPresets')) missingCore.push('permissionPresets')

    if (missingCore.length > 0) {
      logWarn(
        'user-host-manager',
        `UserHost for user=${user.id} booted incomplete (missing: ${missingCore.join(', ')}); disposing instead of caching`,
      )
      releaseAllActiveTurns()
      await webServer.closeAllUpgradedSockets().catch(() => {})
      await persistence.flushAndReleaseAll().catch(() => {})
      await Promise.race([
        ctx.fiber.dispose().catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 3000)),
      ])
      throw new Error(`UserHost initialization incomplete for ${user.username} (missing ${missingCore.join(', ')})`)
    }

    let inFlightHttpRequests = 0
    const readyAt = Date.now()
    lastActivityAt = readyAt
    let lastHttpActivityAt = readyAt
    zeroWsSince = webServer.activeUpgradeSocketCount === 0 ? readyAt : null

    const inst: UserHostInstance = {
      userId: user.id,
      username: user.username,
      role: user.role,
      ctx,
      webServer,
      persistence,
      getUserPeer,
      updateQuota: (nextQuota: UserQuota) => {
        liveQuota = nextQuota
        bridgeUpdateQuota(nextQuota)
      },
      createdAt: readyAt,
      get lastActivityAt() {
        return lastActivityAt
      },
      set lastActivityAt(v: number) {
        lastActivityAt = v
      },
      get activeTurns() {
        return getActiveTurnCount()
      },
      get inFlightHttpRequests() {
        return inFlightHttpRequests
      },
      beginHttpRequest: () => {
        inFlightHttpRequests++
        const nowTs = Date.now()
        lastActivityAt = nowTs
        lastHttpActivityAt = nowTs
        let released = false
        return () => {
          if (released) return
          released = true
          inFlightHttpRequests = Math.max(0, inFlightHttpRequests - 1)
          const doneTs = Date.now()
          lastActivityAt = doneTs
          lastHttpActivityAt = doneTs
        }
      },
      getWsCount: () => webServer.activeUpgradeSocketCount,
      get zeroWsSince() {
        return webServer.activeUpgradeSocketCount > 0 ? null : zeroWsSince
      },
      get lastHttpActivityAt() {
        return lastHttpActivityAt
      },
      cancelExpiredTurns,
      reapIdleSessions,
      dispose: async () => {
        this.hosts.delete(user.id)
        try {
          releaseAllActiveTurns()
        } catch (err) {
          logWarn('user-host-manager', `releaseAllActiveTurns failed for user=${user.id}`, err)
        }
        try {
          await webServer.closeAllUpgradedSockets()
        } catch (err) {
          logWarn('user-host-manager', `closeAllUpgradedSockets failed for user=${user.id}`, err)
        }
        try {
          await persistence.flushAndReleaseAll()
        } catch (err) {
          logWarn('user-host-manager', `flushAndReleaseAll failed for user=${user.id}`, err)
        }
        try {
          await Promise.race([
            ctx.fiber
              .dispose()
              .catch((err) => logWarn('user-host-manager', `ctx.fiber.dispose failed for user=${user.id}`, err)),
            new Promise<void>((r) => setTimeout(r, 4000)),
          ])
        } catch (err) {
          logWarn('user-host-manager', `UserHost dispose wait failed for user=${user.id}`, err)
        }
      },
    }

    return inst
  }

  async evict(
    userId: string,
    clearRedisRoute = true,
    onlyIfIdle = false,
    requireZeroWs = false,
    minIdleMs = 0,
  ): Promise<boolean> {
    const existingEvict = this.evicting.get(userId)
    if (existingEvict) {
      await existingEvict
      return false
    }
    const inst = this.hosts.get(userId)
    if (onlyIfIdle) {
      if (
        !inst ||
        inst.activeTurns > 0 ||
        (inst.inFlightHttpRequests ?? 0) > 0 ||
        (requireZeroWs && inst.getWsCount() > 0) ||
        (minIdleMs > 0 && Date.now() - inst.lastActivityAt < minIdleMs)
      ) {
        return false
      }
    }
    // Synchronously detach from live map AND register in `evicting` BEFORE any await so concurrent
    // `acquire(userId)` waits for PG owner_fence flush/release + Redis route delete (fixes P0-4 & P1-3).
    if (inst) {
      this.hosts.delete(userId)
      this.opts.quotaManager.invalidateDailyUsage(userId)
    }
    let resolveBarrier!: () => void
    const barrier = new Promise<void>((r) => {
      resolveBarrier = r
    })
    this.evicting.set(userId, barrier)
    try {
      if (inst) {
        await inst.dispose()
      }
      const hasIncomingWaiter = onlyIfIdle && !this.draining && (this.acquireWaiters.get(userId) ?? 0) > 0
      if (clearRedisRoute && this.opts.bus && !this.hosts.has(userId) && !this.booting.has(userId) && !hasIncomingWaiter) {
        await this.opts.bus
          .deleteUserRoute(userId)
          .catch((err) => logWarn('user-host-manager', `deleteUserRoute failed during evict user=${userId}`, err))
      }
      return Boolean(inst)
    } finally {
      this.evicting.delete(userId)
      resolveBarrier()
    }
  }

  async reapIdleHosts(): Promise<number> {
    if (this.reapInFlight) return this.reapInFlight
    this.reapInFlight = this.reapIdleHostsInner().finally(() => {
      this.reapInFlight = null
    })
    return this.reapInFlight
  }

  private async reapIdleHostsInner(): Promise<number> {
    const mem = await this.sampleMemoryUsage()
    const underMemoryPressure =
      typeof mem.limitMb === 'number' && mem.limitMb > 0 && mem.pct >= this.reapPressureMemPct
    const highMemoryPressure =
      typeof mem.limitMb === 'number' && mem.limitMb > 0 && mem.pct >= Math.max(this.reapPressureMemPct + 15, 80)
    // Under container working-set RAM pressure (>=60% of cgroup memory.max, lowered from 70%),
    // tighten idle eviction strictly for completely offline hosts (0 WS, 0 active turns, 0 in-flight HTTP)
    // to 30s (or 15s above 80%) so rotating-user clusters reclaim memory well before hitting OOM ceilings.
    const effectiveIdleTtlMs = highMemoryPressure
      ? Math.min(this.idleTtlMs, Math.min(30_000, Math.max(this.rebalanceIdleGraceMs, 15_000)))
      : underMemoryPressure
        ? Math.min(this.idleTtlMs, 30_000)
        : this.idleTtlMs

    const now = Date.now()
    // INV-H5 + P1-3: Sweep offline orphan turns (past `orphanTurnGraceMs`) & runaway max-wall turns
    // (`maxTurnWallMs`), while exempting both connected WS sessions AND active headless HTTP clients
    // (`inFlightHttpRequests > 0` or recent HTTP polling activity).
    if (this.orphanTurnGraceMs > 0 || this.maxTurnWallMs > 0) {
      let totalSwept = 0
      for (const inst of [...this.hosts.values()]) {
        if (inst.activeTurns <= 0 || !inst.cancelExpiredTurns) continue
        const wsCount = inst.getWsCount()
        const inFlightHttp = inst.inFlightHttpRequests ?? 0
        const allWsClosedSinceMs =
          wsCount > 0 || inFlightHttp > 0
            ? null
            : Math.max(inst.zeroWsSince ?? 0, inst.lastHttpActivityAt ?? 0) || inst.lastActivityAt
        const swept = inst.cancelExpiredTurns({
          nowMs: now,
          allWsClosedSinceMs,
          orphanGraceMs: this.orphanTurnGraceMs,
          maxTurnWallMs: this.maxTurnWallMs,
        })
        totalSwept += swept
      }
      if (totalSwept > 0) {
        logWarn(
          'user-host-manager',
          `${this.opts.nodeId} orphan/wall-clock watchdog cancelled ${totalSwept} expired turn(s) (orphanGraceMs=${this.orphanTurnGraceMs}, maxWallMs=${this.maxTurnWallMs})`,
        )
      }
    }

    let evicted = 0
    for (const [uid, inst] of [...this.hosts.entries()]) {
      if (
        inst.getWsCount() === 0 &&
        inst.activeTurns === 0 &&
        (inst.inFlightHttpRequests ?? 0) === 0 &&
        now - inst.lastActivityAt >= effectiveIdleTtlMs
      ) {
        const ok = await this.evict(uid, true, true, true, effectiveIdleTtlMs)
        if (ok) evicted++
      }
    }

    // INV-U6: For long-lived online UserHosts, safely LRU-evict excess idle unfollowed sessions back to PG
    // (tightening from 4->2 sessions and 10m->2m idle age under Worker RAM pressure) while preserving sidebar history.
    let evictedSessions = 0
    if (this.maxLiveSessionsPerUser > 0) {
      const effectiveMaxSessions = underMemoryPressure
        ? Math.min(this.maxLiveSessionsPerUser, 2)
        : this.maxLiveSessionsPerUser
      const effectiveSessionIdleMs = underMemoryPressure
        ? Math.min(this.sessionIdleEvictMs, 2 * 60_000)
        : this.sessionIdleEvictMs
      for (const inst of [...this.hosts.values()]) {
        if (!inst.reapIdleSessions) continue
        try {
          evictedSessions += await inst.reapIdleSessions({
            nowMs: now,
            maxLiveSessions: effectiveMaxSessions,
            idleMs: effectiveSessionIdleMs,
          })
        } catch (err) {
          logWarn('user-host-manager', `reapIdleSessions failed for user=${inst.userId}`, err)
        }
      }
    }

    if ((evicted > 0 || evictedSessions > 0) && underMemoryPressure) {
      console.log(
        `[user-host-manager] ${this.opts.nodeId} memory-pressure reap evictedHosts=${evicted} evictedSessions=${evictedSessions} (mem=${Math.round(mem.usedMb)}MB / limit=${Math.round(mem.limitMb ?? 0)}MB [${mem.pct.toFixed(1)}%], remainingHosts=${this.hosts.size})`,
      )
    }
    if ((evicted > 0 && (this.hosts.size === 0 || highMemoryPressure)) || (evictedSessions > 0 && highMemoryPressure)) {
      const gcNow = Date.now()
      if (gcNow - this.lastForcedGcAt >= 60_000) {
        const maybeGc = (
          globalThis as {
            gc?: (opts?: { type?: 'major' | 'minor'; execution?: 'sync' | 'async' }) => void | Promise<void>
          }
        ).gc
        if (typeof maybeGc === 'function') {
          this.lastForcedGcAt = gcNow
          try {
            // Prefer non-blocking async major GC (Node 22/24+) so forced GC never spikes eventLoopP99Ms (P1-8)
            void Promise.resolve(maybeGc({ type: 'major', execution: 'async' })).catch(() => {
              try {
                maybeGc()
              } catch {
                // ignore
              }
            })
          } catch {
            try {
              maybeGc()
            } catch {
              // ignore GC errors
            }
          }
        }
      }
    }
    return evicted
  }

  /**
   * Soft Rebalance Idle Users (INV-1 + L-5 + L-6):
   * Evicts up to `maxUsers` loaded UserHosts that are strictly offline, have zero in-flight
   * HTTP RPCs, and have been idle past `rebalanceIdleGraceMs` (default 15s), oldest-activity first,
   * so neither active turns, connected WS tabs, nor hot users mid `workspace/initializeDefault` or
   * `session/create -> WS` handshake are EVER disrupted during horizontal Worker scale-out.
   */
  async softRebalanceIdle(maxUsers: number, reason = 'soft_rebalance_idle'): Promise<string[]> {
    if (!Number.isFinite(maxUsers) || maxUsers <= 0) return []
    const cap = Math.min(50, Math.floor(maxUsers))
    if (cap <= 0) return []

    const now = Date.now()
    const candidates = [...this.hosts.values()]
      .filter(
        (h) =>
          h.activeTurns === 0 &&
          (h.inFlightHttpRequests ?? 0) === 0 &&
          h.getWsCount() === 0 &&
          now - h.lastActivityAt >= this.rebalanceIdleGraceMs,
      )
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt)

    const evicted: string[] = []
    for (const host of candidates) {
      if (evicted.length >= cap) break
      const ok = await this.evict(host.userId, true, true, true, this.rebalanceIdleGraceMs)
      if (ok) evicted.push(host.userId)
    }
    if (evicted.length > 0) {
      console.log(
        `[user-host-manager] ${this.opts.nodeId} softRebalanceIdle evicted=${evicted.length} users (reason=${reason})`,
      )
    }
    return evicted
  }

  /**
   * Two-Phase Graceful Drain (rolling deploy / autoscaler scale-in):
   * - Single-flight: concurrent drain calls share the active drain promise.
   * - Phase 1: Immediately evict truly idle UserHosts (`activeTurns === 0 && inFlightHttpRequests === 0 && wsCount === 0`).
   * - Phase 2: Grant idle-with-WS tabs (`activeTurns === 0 && inFlightHttpRequests === 0 && wsCount > 0`) a short grace window
   *            before evicting while waiting up to `timeoutMs` for active turns/RPCs to finish and flush to PG.
   * - Phase 3: Only force-evict active hosts after deadline if `forceAfterTimeout === true` (process SIGTERM);
   *            autoscaler scale-down passes `forceAfterTimeout = false` so active turns are NEVER killed (INV-1).
   */
  async drainAll(timeoutMs = 60_000, forceAfterTimeout = false): Promise<void> {
    this.draining = true
    if (this.drainInFlight) return this.drainInFlight

    this.drainInFlight = (async () => {
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs
      const wsGraceMs = Math.min(5_000, Math.max(400, Math.floor(timeoutMs / 4)))
      const wsGraceDeadline = startedAt + wsGraceMs

      while (this.draining && this.hosts.size > 0) {
        const now = Date.now()
        let anyPending = false
        for (const [uid, inst] of [...this.hosts.entries()]) {
          if (!this.draining) break
          const inFlight = inst.inFlightHttpRequests ?? 0
          if (inst.activeTurns === 0 && inFlight === 0 && inst.getWsCount() === 0) {
            await this.evict(uid, true, true)
          } else if (inst.activeTurns === 0 && inFlight === 0 && now >= wsGraceDeadline) {
            await this.evict(uid, true, true)
          } else {
            anyPending = true
          }
        }
        if (!this.draining || !anyPending || Date.now() >= deadline) break
        await new Promise((r) => setTimeout(r, 150))
      }

      if (this.draining && forceAfterTimeout) {
        for (const uid of [...this.hosts.keys()]) {
          await this.evict(uid, true, false)
        }
      }
    })().finally(() => {
      this.drainInFlight = null
    })

    return this.drainInFlight
  }

  resume(): void {
    this.draining = false
  }

  async close(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
    if (this.leaseTimer) {
      clearInterval(this.leaseTimer)
      this.leaseTimer = null
    }
    await this.drainAll(15_000, true)
  }
}
