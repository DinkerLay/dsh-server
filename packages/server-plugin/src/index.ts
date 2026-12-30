import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { IndexInjection, WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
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
  assertValidProvider,
  createPgPool,
  DEFAULT_USER_FRONTEND_PROFILE,
  DshServerStore,
  runMigrations,
  sanitizePluginSlug,
  SUPPORTED_LLM_PROVIDERS,
  type ClientPluginIsolationMode,
  type UserClientPluginRecord,
  type UserFrontendProfile,
  type UserRole,
  type VerifiedAuthSession,
} from '@dsh-server/storage-pg'
import {
  buildClearSessionCookie,
  buildSessionCookie,
  extractSessionToken,
  getClientIp,
  isRequestSecure,
  isTrustedServerRequest,
  readBodyBuffer,
  readHeader,
  readJsonBody,
  sendHtml,
  sendJson,
  sendRedirect,
} from './http-utils.js'
import { installLlmByokBridge, testProviderKeyConnectivity } from './llm-byok-bridge.js'
import {
  deriveUserCapabilities,
  evaluateMethodPolicy,
  extractResourceIds,
  normalizeEndpointMethod,
  OWNERSHIP_FILTER_METHODS,
  OWNERSHIP_RECORD_METHODS,
  SESSION_SCOPED_METHODS,
  WORKSPACE_SCOPED_METHODS,
} from './rbac.js'
import { assertPublicFetchUrl, installSsrfGuard } from './ssrf-guard.js'
import { installStreamIsolationGuard } from './stream-guard.js'
import { parseMetricsRange, ServerMetricsCollector } from './system-metrics.js'
import { calculateDirectorySizeBytes } from './strict-fs-plugin.js'
import {
  buildUserClientPluginBootId,
  composeUserBootInjections,
  type FeatureClientBundleDescriptor,
} from './ui-role-gate.js'
import { getCurrentUserContext, runWithUserContext, unwrapCordisService } from './user-context.js'
import {
  renderAdminPage,
  renderAuthFallbackHeadScript,
  renderLoginPage,
  renderSetupPage,
  renderUserAccountPage,
  renderUserKeysPage,
  renderUserOverlayScript,
  renderUserStudioPage,
} from './web-ui.js'

export const name = 'dsh-server'
export const inject = ['webServer', 'connection', 'connection:authentication']

export interface DshServerPluginConfig {
  databaseUrl?: string
  usersRoot?: string
  dshHome?: string
  sessionTtlSec?: number
  allowOpenSignup?: boolean
  allowProxyPreview?: boolean
  trustedHosts?: string[]
  poolMax?: number
  migrationsDir?: string
  quietDenials?: boolean
}

interface PeerScopeLike {
  readonly id: string
  readonly principal: unknown
  readonly signal?: AbortSignal
  dispose(): Promise<void>
}

interface ConnectionLike {
  createPeer?(options: {
    readonly principal: { readonly kind: 'owner' }
    readonly interactions?: 'answer' | 'none'
  }): PeerScopeLike
  authentication?: {
    register(provider: {
      authenticate(request: {
        readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
        readonly url?: string | URL
      }): PeerScopeLike | undefined
    }): () => Promise<void>
    authenticate?(request: unknown): { peer: PeerScopeLike } | { rejection: number }
  }
}

export interface DshServerRuntimeService {
  readonly store: DshServerStore
  readonly quota: QuotaConcurrencyManager
  readonly sandboxQueue: SandboxExecutionQueue
  readonly usersRoot: string
  readonly dshHome: string
}

const PEER_CACHE_MAX = 512

/**
 * Filter `session.list` / `workspace.list` JSON-RPC responses so ordinary users
 * ONLY ever see their own sessions/workspaces.
 */
function filterListPayload(
  endpoint: string,
  payload: unknown,
  ownedIds: ReadonlySet<string>,
): unknown {
  if (!payload || typeof payload !== 'object') return payload
  const filterItems = (items: unknown[]): unknown[] =>
    items.filter((item) => {
      if (!item || typeof item !== 'object') return false
      const rec = item as Record<string, unknown>
      const id = String(rec.id ?? rec.sessionId ?? rec.workspaceId ?? '')
      return id.length > 0 && ownedIds.has(id)
    })

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return filterItems(node)
    if (!node || typeof node !== 'object') return node
    const copy = { ...(node as Record<string, unknown>) }
    if (Array.isArray(copy.items)) copy.items = filterItems(copy.items)
    if (Array.isArray(copy.sessions) && endpoint === 'session.list') copy.sessions = filterItems(copy.sessions)
    if (Array.isArray(copy.workspaces) && endpoint === 'workspace.list') copy.workspaces = filterItems(copy.workspaces)
    if (copy.result && typeof copy.result === 'object') copy.result = walk(copy.result)
    if (copy.value && typeof copy.value === 'object') copy.value = walk(copy.value)
    return copy
  }

  return walk(payload)
}

/** Extract created session/workspace ID from a JSON-RPC response envelope. */
function extractCreatedId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const rec = payload as Record<string, unknown>
  if (typeof rec.id === 'string' && rec.id.length > 0) return rec.id
  if (typeof rec.sessionId === 'string' && rec.sessionId.length > 0) return rec.sessionId
  if (typeof rec.workspaceId === 'string' && rec.workspaceId.length > 0) return rec.workspaceId
  if (rec.workspace && typeof rec.workspace === 'object') return extractCreatedId(rec.workspace)
  if (rec.session && typeof rec.session === 'object') return extractCreatedId(rec.session)
  if (rec.result && typeof rec.result === 'object') return extractCreatedId(rec.result)
  if (rec.value && typeof rec.value === 'object') return extractCreatedId(rec.value)
  return undefined
}

/**
 * Main Cordis Host plugin for `dsh-server`:
 * Layers PostgreSQL multi-user auth, Cordis RBAC lockdown, per-user ownership,
 * concurrency quotas, sandbox execution verification, and Admin Console UI
 * directly onto official DSH 0.4.0 without forking DSH core.
 */
export async function apply(ctx: Context, config: DshServerPluginConfig = {}): Promise<void> {
  const databaseUrl =
    config.databaseUrl ??
    process.env.DATABASE_URL ??
    'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'

  const dshHome = path.resolve(
    config.dshHome ?? process.env.DSH_HOME ?? path.resolve(process.cwd(), '.dsh-data'),
  )
  const usersRoot = path.resolve(
    config.usersRoot ?? process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users'),
  )
  const sessionTtlSec = config.sessionTtlSec ?? Number(process.env.DSH_SERVER_SESSION_TTL_SEC ?? 604800)
  const quietDenials = config.quietDenials ?? true
  const trustedHosts =
    config.trustedHosts ??
    (process.env.DSH_SERVER_TRUSTED_HOSTS ?? 'localhost,127.0.0.1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const allowProxyPreview =
    config.allowProxyPreview ?? process.env.DSH_SERVER_ALLOW_PROXY_PREVIEW !== 'false'

  const pool = createPgPool({
    connectionString: databaseUrl,
    max: config.poolMax ?? Number(process.env.PG_POOL_MAX ?? 40),
  })

  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const migrationsDir = config.migrationsDir ?? path.resolve(__dirname, '../../../sql/migrations')
  await runMigrations(pool, migrationsDir)

  const store = new DshServerStore(pool, usersRoot)
  const quota = new QuotaConcurrencyManager(store)
  const sandboxQueue = new SandboxExecutionQueue()

  // Restore saved global limits & open signup flag from PostgreSQL if set
  const savedLimits = await store.getSetting<{
    maxActiveAgents?: number
    maxWsConnections?: number
    maxWsPerUser?: number
  }>('global_limits', {})
  quota.updateGlobalLimits(savedLimits)

  let allowOpenSignup = await store.getSetting<boolean>(
    'allow_open_signup',
    config.allowOpenSignup ?? process.env.DSH_SERVER_ALLOW_OPEN_SIGNUP === 'true',
  )

  // Optional zero-touch admin bootstrap from environment variables
  const bootstrapAdminUser = process.env.DSH_ADMIN_USERNAME?.trim()
  const bootstrapAdminPass = process.env.DSH_ADMIN_PASSWORD
  if (bootstrapAdminUser && bootstrapAdminPass && (await store.countUsers()) === 0) {
    await store.createUser({
      username: bootstrapAdminUser,
      displayName: 'Administrator',
      password: bootstrapAdminPass,
      role: 'admin',
    })
  }

  // Provide `ctx.dshServer` for sibling plugins (permission-guard, etc.)
  const service: DshServerRuntimeService = { store, quota, sandboxQueue, usersRoot, dshHome }
  try {
    if ((ctx as unknown as { get?: (k: string) => unknown }).get?.('dshServer') === undefined) {
      ;(ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('dshServer', service)
    }
  } catch {
    // ignore if already provided
  }

  // Disable `tool-plugin-manager` inside all mounted and future agent presets when
  // host-level `plugin-manager` is disabled (prevents `waiting for pluginManager` from
  // breaking `session/create` on `standard`, `ptc`, and `cordis` presets).
  const isBlockedPresetPlugin = (row: Record<string, unknown>): boolean =>
    row.id === 'tool-plugin-manager' || row.name === '@deepseek-ai/dsh-plugin-manager/tools'

  const stripBlockedPresetRows = (rows: unknown): unknown => {
    if (!Array.isArray(rows)) return rows
    return rows.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const rec = item as Record<string, unknown>
      if (isBlockedPresetPlugin(rec)) {
        return { ...rec, disabled: true }
      }
      if (rec.group === true && Array.isArray(rec.config)) {
        return { ...rec, config: stripBlockedPresetRows(rec.config) }
      }
      return rec
    })
  }

  ctx.inject(['agentPresets'], (presetCtx) => {
    const registry = (presetCtx as unknown as {
      agentPresets?: {
        register?: (def: Record<string, unknown>) => Promise<unknown>
        definitions?: Map<
          string,
          {
            config: Record<string, unknown>
            ready?: Promise<void>
            generation?: {
              mount?: {
                tree?: {
                  entries: () => Iterable<{
                    id: string
                    options: Record<string, unknown>
                    disabled?: boolean
                    update?: (opts: Record<string, unknown>, ...rest: unknown[]) => Promise<void>
                  }>
                }
              }
            }
          }
        >
      }
    }).agentPresets
    if (!registry) return

    if (typeof registry.register === 'function') {
      const origRegister = registry.register.bind(registry)
      registry.register = async (def: Record<string, unknown>) => {
        const sanitized = { ...def, plugins: stripBlockedPresetRows(def.plugins) }
        return origRegister(sanitized)
      }
      presetCtx.effect(() => () => {
        registry.register = origRegister
      })
    }

    const sanitizeMounted = async (): Promise<void> => {
      if (!(registry.definitions instanceof Map)) return
      for (const record of registry.definitions.values()) {
        try {
          if (record.ready) await record.ready
          record.config.plugins = stripBlockedPresetRows(record.config.plugins)
          const tree = record.generation?.mount?.tree
          if (!tree) continue
          for (const entry of tree.entries()) {
            if (!entry.disabled && entry.options && isBlockedPresetPlugin(entry.options)) {
              if (typeof entry.update === 'function') {
                await entry.update({ ...entry.options, disabled: true }, true, true)
              }
            }
          }
        } catch {
          // best-effort preset sanitization
        }
      }
    }
    void sanitizeMounted()
  })

  // Sandbox-jail `ctx.directoryPicker` for non-admin users so DSH's native in-app folder
  // browser ("Choose workspace" / "New folder") opens directly inside the user's own
  // `sandboxRoot` and can NEVER view or navigate to host directories or sibling users.
  ctx.inject(['directoryPicker'], (pickerCtx) => {
    const rawPicker = (pickerCtx as unknown as { get?: (k: string) => unknown }).get?.('directoryPicker') as
      | {
          capability?: () => {
            kind: string
            list?: (targetPath?: string, signal?: AbortSignal) => Promise<{
              path: string
              home: string
              crumbs: Array<{ label: string; path: string }>
              entries: unknown[]
              truncated: boolean
            }>
            createDirectory?: (parentPath: string, name: string) => Promise<string>
            pick?: (signal?: AbortSignal) => Promise<string | null>
          }
        }
      | undefined
    const picker = rawPicker ? unwrapCordisService(rawPicker) : undefined
    if (!picker || typeof picker.capability !== 'function') return

    const origCapability = picker.capability.bind(picker)
    const buildSandboxCrumbs = (target: string, root: string): Array<{ label: string; path: string }> => {
      const crumbs: Array<{ label: string; path: string }> = [{ label: 'My Sandbox', path: root }]
      const rel = path.relative(root, target)
      if (!rel || rel === '.') return crumbs
      let acc = root
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        acc = path.join(acc, seg)
        crumbs.push({ label: seg, path: acc })
      }
      return crumbs
    }

    picker.capability = () => {
      const base = origCapability()
      if (!base || base.kind !== 'browse') return base
      return {
        ...base,
        list: async (requestedPath?: string, signal?: AbortSignal) => {
          const reqCtx = getCurrentUserContext()
          if (!reqCtx || reqCtx.user.role === 'admin') {
            return base.list!(requestedPath, signal)
          }
          const root = await store.ensureUserSandboxDir(reqCtx.user.sandboxRoot)
          let clamped = root
          if (requestedPath && requestedPath.trim()) {
            try {
              clamped = assertPathInsideRoot(requestedPath.trim(), root)
            } catch {
              clamped = root
            }
          }
          const result = await base.list!(clamped, signal)
          return {
            ...result,
            path: clamped,
            home: root,
            crumbs: buildSandboxCrumbs(clamped, root),
          }
        },
        createDirectory: async (parentPath: string, name: string) => {
          const reqCtx = getCurrentUserContext()
          if (!reqCtx || reqCtx.user.role === 'admin') {
            return base.createDirectory!(parentPath, name)
          }
          const root = await store.ensureUserSandboxDir(reqCtx.user.sandboxRoot)
          const clampedParent = assertPathInsideRoot(parentPath, root)
          return base.createDirectory!(clampedParent, name)
        },
      }
    }
    pickerCtx.effect(() => () => {
      picker.capability = origCapability
    })
  })

  // Auto-provision and claim each user's personal default workspace inside their sandbox root
  // (replaces desktop-only `xdg-user-dir DOCUMENTS` lookup which fails in headless Linux servers).
  let workspaceControllerRef:
    | {
        create?: (req: { path: string; title?: string }) => Promise<{ workspace?: { workspaceId?: string; id?: string } }>
        initializeDefault?: (signal?: AbortSignal) => Promise<unknown>
      }
    | undefined

  const ensurePersonalDefaultWorkspace = async (user: {
    id: string
    role: UserRole
    sandboxRoot: string
  }): Promise<{ workspaceId: string; path: string } | undefined> => {
    const wc = workspaceControllerRef
    if (!wc || typeof wc.create !== 'function') return undefined
    const ownedIds = await store.listOwnedResourceIds('workspace', user.id)
    const firstOwned = ownedIds.values().next().value
    if (firstOwned) {
      return { workspaceId: firstOwned, path: path.join(user.sandboxRoot, 'default') }
    }
    const sandboxRoot = await store.ensureUserSandboxDir(user.sandboxRoot)
    const defaultDir = path.join(sandboxRoot, 'default')
    await fs.mkdir(defaultDir, { recursive: true })
    try {
      const created = await wc.create({ path: defaultDir })
      const wid = created?.workspace?.workspaceId ?? created?.workspace?.id
      if (wid) {
        await store.claimResource('workspace', wid, user.id)
        return { workspaceId: wid, path: defaultDir }
      }
    } catch {
      // non-fatal if workspace controller is not ready yet
    }
    return undefined
  }

  ctx.inject(['workspaceController'], (wcCtx) => {
    const rawWc = (wcCtx as unknown as { get?: (k: string) => unknown }).get?.('workspaceController') as
      | typeof workspaceControllerRef
      | undefined
    const wc = rawWc ? unwrapCordisService(rawWc) : undefined
    if (!wc) return
    workspaceControllerRef = wc

    if (typeof wc.initializeDefault === 'function' && typeof wc.create === 'function') {
      const origInitDefault = wc.initializeDefault.bind(wc)
      wc.initializeDefault = async (signal?: AbortSignal) => {
        const reqCtx = getCurrentUserContext()
        if (!reqCtx) return origInitDefault(signal)
        const sandboxRoot = await store.ensureUserSandboxDir(reqCtx.user.sandboxRoot)
        const defaultDir = path.join(sandboxRoot, 'default')
        await fs.mkdir(defaultDir, { recursive: true })
        const res = await wc.create!({ path: defaultDir })
        const wid = res?.workspace?.workspaceId ?? res?.workspace?.id
        if (wid) {
          await store.claimResource('workspace', wid, reqCtx.user.id)
        }
        return res?.workspace ? { workspace: res.workspace } : res
      }
      wcCtx.effect(() => () => {
        wc.initializeDefault = origInitDefault
        if (workspaceControllerRef === wc) workspaceControllerRef = undefined
      })
    }
  })

  // Peer cache: maps live session token -> { peer, auth }
  const peerByToken = new Map<string, { peer: PeerScopeLike; auth: VerifiedAuthSession }>()
  const authByPeerId = new Map<string, VerifiedAuthSession>()
  // Per-request `?safe_mode=1` rescue context (AsyncLocalStorage eliminates races across concurrent tabs)
  const requestBootContextStorage = new AsyncLocalStorage<{ safeMode: boolean }>()
  const safeModeByPeerId = new Map<string, boolean>()
  // Short-lived per-user frontend profile + compiled plugins cache (preloaded during async `webserver/request`
  // so synchronous `collectIndexInjections(peer)` can compose per-user `__DSH_BOOT__` with zero latency)
  const FRONTEND_CACHE_TTL_MS = 15_000
  const frontendStateByUserId = new Map<
    string,
    { profile: UserFrontendProfile; enabledPlugins: UserClientPluginRecord[]; fetchedAt: number }
  >()
  // Track live WebSocket TCP sockets per user so Admin "Kick" / "Delete" closes streams immediately
  const socketsByUserId = new Map<string, Set<Duplex>>()

  const invalidateUserFrontendCache = (userId: string): void => {
    frontendStateByUserId.delete(userId)
  }

  const preloadUserFrontendState = async (
    userId: string,
    force = false,
  ): Promise<{ profile: UserFrontendProfile; enabledPlugins: UserClientPluginRecord[] }> => {
    const cached = frontendStateByUserId.get(userId)
    if (!force && cached && Date.now() - cached.fetchedAt < FRONTEND_CACHE_TTL_MS) {
      return cached
    }
    const [profile, enabledPlugins] = await Promise.all([
      store.getUserFrontendProfile(userId),
      store.listEnabledUserClientPlugins(userId),
    ])
    const entry = { profile, enabledPlugins, fetchedAt: Date.now() }
    frontendStateByUserId.set(userId, entry)
    return entry
  }

  // Load built first-party client feature bundles (`plugins/features/{user-theme,openui}/dist/`)
  const featuresRoot = path.resolve(__dirname, '../../../plugins/features')
  const featureBundles = new Map<
    'user-theme' | 'openui',
    { code: string; descriptor: FeatureClientBundleDescriptor }
  >()
  const loadFeatureBundle = async (featureKey: 'user-theme' | 'openui'): Promise<void> => {
    try {
      const dir = path.join(featuresRoot, featureKey, 'dist')
      const [code, manifestRaw] = await Promise.all([
        fs.readFile(path.join(dir, 'client.js'), 'utf8'),
        fs.readFile(path.join(dir, 'manifest.json'), 'utf8'),
      ])
      const manifest = JSON.parse(manifestRaw) as {
        id: string
        rev: string
        externalDeps?: string[]
        injectServices?: string[]
      }
      if (manifest.id && manifest.rev && code) {
        featureBundles.set(featureKey, {
          code,
          descriptor: {
            id: manifest.id,
            featureKey,
            url: `/api/dsh-server/features/${featureKey}/client.js?rev=${encodeURIComponent(manifest.rev)}`,
            rev: manifest.rev,
            externalDeps: Array.isArray(manifest.externalDeps) ? manifest.externalDeps : [],
            injectServices: Array.isArray(manifest.injectServices) ? manifest.injectServices : ['slots'],
          },
        })
      }
    } catch {
      // Feature bundle not built yet — gracefully degrade without crashing startup
    }
  }
  await Promise.all([loadFeatureBundle('user-theme'), loadFeatureBundle('openui')])
  const featuresCatalog = {
    userTheme: featureBundles.get('user-theme')?.descriptor,
    openui: featureBundles.get('openui')?.descriptor,
  }

  const closeUserSockets = (userId: string): number => {
    const set = socketsByUserId.get(userId)
    if (!set) return 0
    let closed = 0
    for (const sock of [...set]) {
      try {
        sock.destroy()
        closed += 1
      } catch {
        // ignore already-closed socket
      }
    }
    socketsByUserId.delete(userId)
    return closed
  }

  // Install P0 runtime guards on official DSH 0.4.0 seams:
  // 1) Runtime BYOK API key injection + real token accounting (`ctx.credentials` + `llm/stream`)
  // 2) Dispatch-seam WebSocket stream & `$events` per-user isolation + live WS session tracking (`typertGateway`)
  // 3) Dual-layer `web_fetch` SSRF protection (`tools/pre-execute` + `ctx.web.fetch`)
  installLlmByokBridge(ctx, store, quota)
  installStreamIsolationGuard(ctx, store, authByPeerId, quota)
  installSsrfGuard(ctx)

  const metricsCollector = new ServerMetricsCollector(pool, quota, sandboxQueue, {
    dshHome,
    usersRoot,
    sampleIntervalMs: Number(process.env.DSH_METRICS_SAMPLE_MS ?? 30_000),
    retentionDays: Number(process.env.DSH_METRICS_RETENTION_DAYS ?? 7),
  })
  metricsCollector.start()

  // Deduplicate high-frequency identical `rbac.denied` audit writes (max 1 per user+endpoint per 60s)
  const recentDeniedAudit = new Map<string, number>()

  const evictTokenPeer = (token: string): void => {
    const entry = peerByToken.get(token)
    if (!entry) return
    peerByToken.delete(token)
    authByPeerId.delete(entry.peer.id)
    safeModeByPeerId.delete(entry.peer.id)
    void entry.peer.dispose().catch(() => {})
  }

  const clearAllPeers = (): void => {
    for (const [token] of peerByToken) evictTokenPeer(token)
    for (const [uid] of [...socketsByUserId.entries()]) closeUserSockets(uid)
  }

  const getConnection = (): ConnectionLike | undefined =>
    (ctx as unknown as { connection?: ConnectionLike }).connection

  const getOrCreatePeerForAuth = (token: string, auth: VerifiedAuthSession): PeerScopeLike | undefined => {
    const existing = peerByToken.get(token)
    if (existing) {
      existing.auth = auth
      authByPeerId.set(existing.peer.id, auth)
      return existing.peer
    }
    const conn = getConnection()
    if (!conn?.createPeer) return undefined
    const peer = conn.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
    while (peerByToken.size >= PEER_CACHE_MAX) {
      const oldest = peerByToken.keys().next().value
      if (!oldest) break
      evictTokenPeer(oldest)
    }
    peerByToken.set(token, { peer, auth })
    authByPeerId.set(peer.id, auth)
    return peer
  }

  const lookupCachedPeer = (
    headers: Parameters<typeof extractSessionToken>[0],
    urlInput?: string | URL,
  ): PeerScopeLike | undefined => {
    const token = extractSessionToken(headers, urlInput)
    if (!token) return undefined
    const entry = peerByToken.get(token)
    if (!entry) return undefined
    if (entry.auth.expiresAt.getTime() <= Date.now() || entry.peer.signal?.aborted) {
      evictTokenPeer(token)
      return undefined
    }
    return entry.peer
  }

  // Register multi-user session authentication provider with DSH 0.4.0's ConnectionAuthentication
  const conn = getConnection()
  if (conn?.authentication?.register) {
    const dispose = conn.authentication.register({
      authenticate(request) {
        return lookupCachedPeer(request.headers, request.url)
      },
    })
    ctx.effect(() => () => {
      void dispose().catch(() => {})
    })
  }

  const on = (
    ctx as unknown as {
      on: (event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }) => () => void
    }
  ).on

  // Prepend `webserver/authorize` BEFORE `@deepseek-ai/dsh-client-connection`'s strict loopback-only
  // listener so reverse proxies and cross-site preview iframes work seamlessly while enforcing
  // `dsh-server`'s multi-user session authentication on every protected route.
  on.call(
    ctx,
    'webserver/authorize',
    (
      request: {
        headers: Parameters<typeof extractSessionToken>[0]
        url?: string | URL
        method?: string
        transport?: string
        signal?: AbortSignal
        socket?: { destroyed?: boolean }
      },
      policy: 'anonymous' | 'required' | 'deny',
    ) => {
      if (policy === 'deny') return { kind: 'deny', status: 403 }
      if (!isTrustedServerRequest(request.headers, trustedHosts, allowProxyPreview)) {
        return { kind: 'deny', status: 403 }
      }
      if (policy === 'anonymous') {
        return { kind: 'allow' }
      }
      const peer = lookupCachedPeer(request.headers, request.url)
      if (peer) {
        return { kind: 'allow', peer }
      }
      // Fall back to any other registered ConnectionAuthentication providers if present
      if (conn?.authentication?.authenticate) {
        const facts = {
          ...request,
          url: request.url instanceof URL ? request.url.href : (request.url ?? '/'),
        }
        const admission = conn.authentication.authenticate(facts)
        if ('peer' in admission && admission.peer) {
          return { kind: 'allow', peer: admission.peer }
        }
        return { kind: 'deny', status: 'rejection' in admission ? admission.rejection : 401 }
      }
      return { kind: 'deny', status: 401 }
    },
    { prepend: true },
  )

  const resolveRequestAuth = async (req: IncomingMessage): Promise<{ token: string; auth: VerifiedAuthSession } | undefined> => {
    const token = extractSessionToken(req.headers, req.url)
    if (!token) return undefined
    const auth = await store.verifyAuthToken(token)
    if (!auth) {
      evictTokenPeer(token)
      return undefined
    }
    getOrCreatePeerForAuth(token, auth)
    return { token, auth }
  }

  const webServer = (ctx as unknown as { webServer: WebServer }).webServer
  const addRoute = (route: WebRoute): void => {
    webServer.register(route)
  }

  // ── Public / Auth Routes ────────────────────────────────────────────────────

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/health',
    auth: 'anonymous',
    async handler(_req, res) {
      try {
        await pool.query('SELECT 1')
        sendJson(res, 200, {
          ok: true,
          version: '0.1.0',
          dshVersion: '0.4.0-rc.2',
          database: 'postgresql',
          bwrapAvailable: isBwrapAvailable(),
          live: quota.getLiveSnapshot(),
          sandboxQueue: sandboxQueue.getSnapshot(),
        })
      } catch (err) {
        sendJson(res, 503, { ok: false, error: String(err) })
      }
    },
  })

  addRoute({
    kind: 'exact',
    path: '/setup',
    auth: 'anonymous',
    async handler(_req, res) {
      const count = await store.countUsers()
      if (count > 0) {
        sendRedirect(res, '/login')
        return
      }
      sendHtml(res, 200, renderSetupPage())
    },
  })

  addRoute({
    kind: 'exact',
    path: '/login',
    auth: 'anonymous',
    async handler(req, res) {
      const count = await store.countUsers()
      if (count === 0) {
        sendRedirect(res, '/setup')
        return
      }
      const url = new URL(req.url ?? '/login', 'http://localhost')
      if (url.searchParams.get('force') !== '1') {
        const existing = await resolveRequestAuth(req)
        if (existing) {
          sendRedirect(res, '/')
          return
        }
      }
      sendHtml(res, 200, renderLoginPage({ allowOpenSignup, defaultTab: 'login' }))
    },
  })

  addRoute({
    kind: 'exact',
    path: '/register',
    auth: 'anonymous',
    async handler(req, res) {
      const count = await store.countUsers()
      if (count === 0) {
        sendRedirect(res, '/setup')
        return
      }
      const url = new URL(req.url ?? '/register', 'http://localhost')
      const code = url.searchParams.get('code') ?? ''
      sendHtml(res, 200, renderLoginPage({ allowOpenSignup, defaultTab: 'register', inviteCode: code }))
    },
  })

  addRoute({
    kind: 'exact',
    path: '/logout',
    auth: 'anonymous',
    async handler(req, res) {
      const token = extractSessionToken(req.headers, req.url)
      if (token) {
        evictTokenPeer(token)
        await store.revokeAuthToken(token)
      }
      sendRedirect(res, '/login', {
        'set-cookie': buildClearSessionCookie(isRequestSecure(req), allowProxyPreview),
      })
    },
  })

  addRoute({
    kind: 'exact',
    path: '/dsh-server/overlay.js',
    auth: 'anonymous',
    handler(_req, res) {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(renderUserOverlayScript())
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/auth/status',
    auth: 'anonymous',
    async handler(req, res) {
      const count = await store.countUsers()
      const resolved = await resolveRequestAuth(req)
      sendJson(res, 200, {
        needsSetup: count === 0,
        allowOpenSignup,
        authenticated: Boolean(resolved),
        capabilities: resolved ? deriveUserCapabilities(resolved.auth.user, resolved.auth.quota) : null,
      })
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/auth/setup',
    auth: 'anonymous',
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      try {
        if ((await store.countUsers()) > 0) {
          sendJson(res, 409, { error: 'Server is already initialized' })
          return
        }
        const body = await readJsonBody<{ username?: string; displayName?: string; password?: string }>(req)
        const user = await store.createUser({
          username: String(body.username ?? ''),
          displayName: body.displayName,
          password: String(body.password ?? ''),
          role: 'admin',
        })
        const session = await store.createAuthSession({
          userId: user.id,
          ttlSec: sessionTtlSec,
          ip: getClientIp(req),
          userAgent: readHeader(req.headers, 'user-agent'),
        })
        await store.recordAudit({
          actorUserId: user.id,
          action: 'server.setup',
          targetType: 'user',
          targetId: user.id,
          details: { username: user.username },
        })
        const verified = await store.verifyAuthToken(session.token)
        if (verified) getOrCreatePeerForAuth(session.token, verified)
        sendJson(
          res,
          201,
          { ok: true, sessionToken: session.token, user: deriveUserCapabilities(user, user.quota) },
          { 'set-cookie': buildSessionCookie(session.token, sessionTtlSec, isRequestSecure(req), allowProxyPreview) },
        )
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/auth/login',
    auth: 'anonymous',
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      try {
        const body = await readJsonBody<{ username?: string; password?: string }>(req)
        const user = await store.authenticate(String(body.username ?? ''), String(body.password ?? ''))
        if (!user) {
          sendJson(res, 401, { error: '用户名或密码错误，或账号已被禁用' })
          return
        }
        const session = await store.createAuthSession({
          userId: user.id,
          ttlSec: sessionTtlSec,
          ip: getClientIp(req),
          userAgent: readHeader(req.headers, 'user-agent'),
        })
        await store.recordAudit({
          actorUserId: user.id,
          action: 'auth.login',
          targetType: 'user',
          targetId: user.id,
          details: { ip: getClientIp(req) },
        })
        const verified = await store.verifyAuthToken(session.token)
        if (verified) getOrCreatePeerForAuth(session.token, verified)
        sendJson(
          res,
          200,
          { ok: true, sessionToken: session.token, capabilities: deriveUserCapabilities(user, user.quota) },
          { 'set-cookie': buildSessionCookie(session.token, sessionTtlSec, isRequestSecure(req), allowProxyPreview) },
        )
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/auth/register',
    auth: 'anonymous',
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      try {
        const body = await readJsonBody<{
          inviteCode?: string
          username?: string
          email?: string
          displayName?: string
          password?: string
        }>(req)
        const code = String(body.inviteCode ?? '').trim()
        let user
        if (code) {
          user = await store.redeemInviteAndCreateUser({
            code,
            username: String(body.username ?? ''),
            email: body.email,
            displayName: body.displayName,
            password: String(body.password ?? ''),
          })
        } else if (allowOpenSignup) {
          user = await store.createUser({
            username: String(body.username ?? ''),
            email: body.email,
            displayName: body.displayName,
            password: String(body.password ?? ''),
            role: 'user',
          })
        } else {
          sendJson(res, 403, { error: '当前仅支持邀请码注册，请联系管理员获取邀请码' })
          return
        }

        const session = await store.createAuthSession({
          userId: user.id,
          ttlSec: sessionTtlSec,
          ip: getClientIp(req),
          userAgent: readHeader(req.headers, 'user-agent'),
        })
        await store.recordAudit({
          actorUserId: user.id,
          action: 'auth.register',
          targetType: 'user',
          targetId: user.id,
          details: { inviteCode: code || null },
        })
        const verified = await store.verifyAuthToken(session.token)
        if (verified) getOrCreatePeerForAuth(session.token, verified)
        sendJson(
          res,
          201,
          { ok: true, sessionToken: session.token, capabilities: deriveUserCapabilities(user, user.quota) },
          { 'set-cookie': buildSessionCookie(session.token, sessionTtlSec, isRequestSecure(req), allowProxyPreview) },
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const status = msg.includes('duplicate key') ? 409 : 400
        sendJson(res, status, { error: status === 409 ? '用户名或邮箱已被使用' : msg })
      }
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/auth/logout',
    auth: 'anonymous',
    async handler(req, res) {
      const token = extractSessionToken(req.headers, req.url)
      if (token) {
        evictTokenPeer(token)
        await store.revokeAuthToken(token)
      }
      sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': buildClearSessionCookie(isRequestSecure(req), allowProxyPreview) },
      )
    },
  })

  // ── Authenticated User Endpoints ────────────────────────────────────────────

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/me',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const [daily, effective] = await Promise.all([
        quota.getDailyUsageCached(resolved.auth.user.id),
        store.listEffectiveProvidersForUser(resolved.auth.user.id),
      ])
      const active = quota.getUserActiveCounts(resolved.auth.user.id)
      sendJson(res, 200, {
        ...deriveUserCapabilities(resolved.auth.user, resolved.auth.quota),
        dailyUsage: daily,
        activeCounts: active,
        effectiveProviders: effective.map((e) => ({
          provider: e.provider,
          scope: e.scope,
          label: e.label,
          defaultModel: e.defaultModel,
          allowedModels: e.allowedModels,
        })),
      })
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/sandbox/exec',
    auth: 'anonymous',
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      try {
        const { user, quota: userQuota } = resolved.auth
        const budget = await quota.checkDailyBudget(user.id, userQuota)
        if (!budget.allowed && user.role !== 'admin') {
          sendJson(res, 429, { error: budget.message, code: budget.code })
          return
        }
        const body = await readJsonBody<{ command?: string[]; mode?: 'read-only' | 'workspace-write'; timeoutMs?: number }>(req)
        if (!Array.isArray(body.command) || body.command.length === 0) {
          sendJson(res, 400, { error: 'command must be a non-empty string array' })
          return
        }
        const mode = body.mode === 'read-only' ? 'read-only' : 'workspace-write'
        await store.ensureUserSandboxDir(user.sandboxRoot)
        const releaseSlot = await sandboxQueue.acquire(user.id, user.role === 'admin')
        let result
        try {
          result = await runInUserSandbox({
            userWorkspace: user.sandboxRoot,
            usersRoot,
            dshHome,
            mode,
            allowNetwork: userQuota.allowSandboxNetwork,
            timeoutMs: Math.min(60_000, Math.max(1000, Number(body.timeoutMs ?? 15_000))),
            command: body.command.map(String),
          })
        } finally {
          releaseSlot()
        }
        await store.recordUsage({
          userId: user.id,
          action: 'sandbox_exec',
          latencyMs: result.durationMs,
        })
        quota.bumpCachedUsage(user.id, 1, 0)
        sendJson(res, 200, { ok: true, mode, result })
      } catch (err) {
        const statusCode =
          err && typeof err === 'object' && 'statusCode' in err && typeof (err as { statusCode: unknown }).statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 400
        sendJson(res, statusCode, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  // ── User Self-Service Account & Usage (/account & /api/dsh-server/account/*) ──

  addRoute({
    kind: 'exact',
    path: '/account',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendRedirect(res, '/login')
        return
      }
      sendHtml(res, 200, renderUserAccountPage())
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/account/usage',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const { user, quota: userQuota } = resolved.auth
      const url = new URL(req.url ?? '/', 'http://localhost')
      const days = Number(url.searchParams.get('days') ?? 7)
      await store.ensureUserSandboxDir(user.sandboxRoot)
      const [usage, workspaceBytes] = await Promise.all([
        store.getUserUsageSummary(user.id, days),
        calculateDirectorySizeBytes(user.sandboxRoot),
      ])
      sendJson(res, 200, {
        usage,
        workspaceBytes,
        workspaceQuotaMb: userQuota.workspaceQuotaMb,
        quota: userQuota,
      })
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/account/password',
    auth: 'anonymous',
    async handler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      try {
        const body = await readJsonBody<{ currentPassword?: string; newPassword?: string }>(req)
        await store.changeOwnPassword(
          resolved.auth.user.id,
          String(body.currentPassword ?? ''),
          String(body.newPassword ?? ''),
          resolved.token,
        )
        // Evict all OTHER cached peer tokens belonging to this user
        for (const [tok, entry] of peerByToken) {
          if (entry.auth.user.id === resolved.auth.user.id && tok !== resolved.token) {
            evictTokenPeer(tok)
          }
        }
        await store.recordAudit({
          actorUserId: resolved.auth.user.id,
          action: 'user.password_change',
          targetType: 'user',
          targetId: resolved.auth.user.id,
        })
        sendJson(res, 200, { ok: true })
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  // ── Per-User BYOK Model API Keys (/keys & /api/dsh-server/keys) ─────────────

  addRoute({
    kind: 'exact',
    path: '/keys',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendRedirect(res, '/login')
        return
      }
      sendHtml(res, 200, renderUserKeysPage())
    },
  })

  addRoute({
    kind: 'prefix',
    path: '/api/dsh-server/keys',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const { user, quota: userQuota } = resolved.auth
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sub = url.pathname.replace(/^\/api\/dsh-server\/keys\/?/, '')
      const method = req.method ?? 'GET'

      try {
        if (sub === '' && method === 'GET') {
          const [userKeys, platformProviders] = await Promise.all([
            store.listUserProviderKeys(user.id),
            userQuota.allowPlatformKeys || user.role === 'admin'
              ? store.listAvailablePlatformProviders()
              : Promise.resolve([]),
          ])
          sendJson(res, 200, {
            allowByok: userQuota.allowByok || user.role === 'admin',
            allowPlatformKeys: userQuota.allowPlatformKeys || user.role === 'admin',
            supportedProviders: SUPPORTED_LLM_PROVIDERS,
            userKeys,
            platformProviders,
          })
          return
        }

        if (sub === '' && method === 'POST') {
          if (!userQuota.allowByok && user.role !== 'admin') {
            sendJson(res, 403, { error: '管理员未开启当前账号的自带模型密钥 (BYOK) 权限' })
            return
          }
          const body = await readJsonBody<{
            provider?: string
            label?: string
            apiKey?: string
            baseUrl?: string
            defaultModel?: string
            isDefault?: boolean
          }>(req)
          if (body.baseUrl && body.baseUrl.trim() && process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS !== 'true') {
            try {
              await assertPublicFetchUrl(body.baseUrl.trim())
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : '自定义 Base URL 禁止指向内网或保留地址' })
              return
            }
          }
          const created = await store.createProviderKey({
            scope: 'user',
            userId: user.id,
            provider: String(body.provider ?? ''),
            label: String(body.label ?? ''),
            apiKey: String(body.apiKey ?? ''),
            baseUrl: body.baseUrl,
            defaultModel: body.defaultModel,
            isDefault: Boolean(body.isDefault ?? true),
          })
          await store.recordAudit({
            actorUserId: user.id,
            action: 'user_key.create',
            targetType: 'provider_key',
            targetId: created.id,
            details: { provider: created.provider, label: created.label, hint: created.keyHint },
          })
          sendJson(res, 201, { key: created })
          return
        }

        if (sub === 'test' && method === 'POST') {
          if (!userQuota.allowByok && user.role !== 'admin') {
            sendJson(res, 403, { error: '管理员未开启当前账号的 BYOK 权限' })
            return
          }
          const body = await readJsonBody<{
            keyId?: string
            provider?: string
            apiKey?: string
            baseUrl?: string
          }>(req)
          let provider
          let apiKey = String(body.apiKey ?? '').trim()
          let baseUrl = body.baseUrl
          if (body.keyId) {
            const saved = await store.getDecryptedProviderKeyById(
              String(body.keyId),
              user.id,
              user.role === 'admin',
            )
            if (!saved) {
              sendJson(res, 404, { error: 'Key not found' })
              return
            }
            provider = saved.provider
            apiKey = saved.apiKey
            baseUrl = saved.baseUrl
          } else {
            provider = assertValidProvider(String(body.provider ?? ''))
          }
          const result = await testProviderKeyConnectivity({ provider, apiKey, baseUrl })
          sendJson(res, 200, result)
          return
        }

        const keyId = decodeURIComponent(sub)
        if (keyId && !keyId.includes('/')) {
          if (method === 'PATCH') {
            const body = await readJsonBody<{
              label?: string
              apiKey?: string
              baseUrl?: string
              defaultModel?: string
              isDefault?: boolean
              enabled?: boolean
            }>(req)
            const updated = await store.updateProviderKey(keyId, user.id, user.role === 'admin', body)
            if (!updated) {
              sendJson(res, 404, { error: 'Key not found' })
              return
            }
            sendJson(res, 200, { key: updated })
            return
          }

          if (method === 'DELETE') {
            const ok = await store.deleteProviderKey(keyId, user.id, user.role === 'admin')
            if (!ok) {
              sendJson(res, 404, { error: 'Key not found' })
              return
            }
            await store.recordAudit({
              actorUserId: user.id,
              action: 'user_key.delete',
              targetType: 'provider_key',
              targetId: keyId,
            })
            sendJson(res, 200, { ok: true })
            return
          }
        }

        sendJson(res, 404, { error: 'Unknown keys endpoint' })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const status = msg.includes('Access denied') || msg.includes('Only administrators') ? 403 : 400
        sendJson(res, status, { error: msg })
      }
    },
  })

  // ── Per-User Frontend Studio, Profiles & Client Cordis Plugins ──────────────

  const MAX_USER_PLUGINS_PER_ACCOUNT = 25

  const toPublicUserPlugin = (p: UserClientPluginRecord) => ({
    id: p.id,
    ownerUserId: p.ownerUserId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    targetSlots: p.targetSlots,
    sourceCode: p.sourceCode,
    compiledRev: p.compiledRev,
    compiledBytes: Buffer.byteLength(p.compiledJs, 'utf8'),
    externalDeps: p.externalDeps,
    injectServices: p.injectServices,
    isolationMode: p.isolationMode,
    config: p.config,
    enabled: p.enabled,
    visibility: p.visibility,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  })

  addRoute({
    kind: 'exact',
    path: '/studio',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendRedirect(res, '/login')
        return
      }
      sendHtml(res, 200, renderUserStudioPage())
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/frontend/templates',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      sendJson(res, 200, { templates: USER_PLUGIN_TEMPLATES })
    },
  })

  addRoute({
    kind: 'exact',
    path: '/api/dsh-server/frontend/profile',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const { user } = resolved.auth
      const method = req.method ?? 'GET'
      try {
        if (method === 'GET') {
          const profile = await store.getUserFrontendProfile(user.id)
          sendJson(res, 200, { profile })
          return
        }
        if (method === 'PUT' || method === 'PATCH') {
          const body = await readJsonBody<Record<string, unknown>>(req)
          const profile = await store.upsertUserFrontendProfile(user.id, body)
          invalidateUserFrontendCache(user.id)
          await store.recordAudit({
            actorUserId: user.id,
            action: 'frontend_profile.update',
            targetType: 'user',
            targetId: user.id,
            details: { features: profile.features, brandName: profile.theme.brandName },
          })
          sendJson(res, 200, { profile })
          return
        }
        sendJson(res, 405, { error: 'Method not allowed' })
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  addRoute({
    kind: 'prefix',
    path: '/api/dsh-server/frontend/plugins',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const { user } = resolved.auth
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sub = url.pathname.replace(/^\/api\/dsh-server\/frontend\/plugins\/?/, '')
      const method = req.method ?? 'GET'

      try {
        if (sub === '' && method === 'GET') {
          const list = await store.listUserClientPlugins(user.id)
          sendJson(res, 200, { plugins: list.map(toPublicUserPlugin) })
          return
        }

        if (sub === '' && method === 'POST') {
          if (user.role !== 'admin') {
            const existingList = await store.listUserClientPlugins(user.id)
            if (existingList.length >= MAX_USER_PLUGINS_PER_ACCOUNT) {
              sendJson(res, 400, { error: `每个用户最多创建 ${MAX_USER_PLUGINS_PER_ACCOUNT} 个前端插件` })
              return
            }
          }
          const body = await readJsonBody<{
            slug?: string
            name?: string
            description?: string
            targetSlots?: string[]
            sourceCode?: string
            isolationMode?: ClientPluginIsolationMode
            config?: Record<string, unknown>
            enabled?: boolean
          }>(req)
          const slug = sanitizePluginSlug(String(body.slug ?? ''))
          const pluginBootId = buildUserClientPluginBootId(user.id, slug)
          const compiled = await compileClientPluginSource({
            pluginId: pluginBootId,
            sourceCode: String(body.sourceCode ?? ''),
            loader: 'tsx',
          })
          const created = await store.createUserClientPlugin({
            ownerUserId: user.id,
            slug,
            name: String(body.name ?? slug),
            description: body.description,
            targetSlots: Array.isArray(body.targetSlots) ? body.targetSlots.map(String) : [],
            sourceCode: String(body.sourceCode ?? ''),
            compiledJs: compiled.compiledJs,
            compiledRev: compiled.rev,
            externalDeps: compiled.externalDeps,
            injectServices: compiled.injectServices,
            isolationMode: body.isolationMode,
            config:
              body.config && typeof body.config === 'object' && !Array.isArray(body.config)
                ? body.config
                : {},
            enabled: body.enabled ?? true,
          })
          invalidateUserFrontendCache(user.id)
          await store.recordAudit({
            actorUserId: user.id,
            action: 'frontend_plugin.create',
            targetType: 'user_client_plugin',
            targetId: created.id,
            details: { slug: created.slug, rev: created.compiledRev, bytes: compiled.bytes },
          })
          sendJson(res, 201, { plugin: toPublicUserPlugin(created), compiledBytes: compiled.bytes })
          return
        }

        const pluginId = decodeURIComponent(sub)
        if (pluginId && !pluginId.includes('/')) {
          if (method === 'PATCH') {
            const existing = await store.getUserClientPluginById(pluginId)
            if (!existing) {
              sendJson(res, 404, { error: 'Plugin not found' })
              return
            }
            if (existing.ownerUserId !== user.id && user.role !== 'admin') {
              sendJson(res, 403, { error: 'Access denied: cannot modify another user\'s frontend plugin' })
              return
            }
            const body = await readJsonBody<{
              name?: string
              description?: string
              targetSlots?: string[]
              sourceCode?: string
              isolationMode?: ClientPluginIsolationMode
              config?: Record<string, unknown>
              enabled?: boolean
              visibility?: 'private' | 'published'
            }>(req)

            let compiledFields:
              | {
                  sourceCode: string
                  compiledJs: string
                  compiledRev: string
                  externalDeps: string[]
                  injectServices: string[]
                }
              | undefined
            let compiledBytes = Buffer.byteLength(existing.compiledJs, 'utf8')

            if (body.sourceCode !== undefined) {
              const pluginBootId = buildUserClientPluginBootId(existing.ownerUserId, existing.slug)
              const compiled = await compileClientPluginSource({
                pluginId: pluginBootId,
                sourceCode: String(body.sourceCode),
                loader: 'tsx',
              })
              compiledFields = {
                sourceCode: String(body.sourceCode),
                compiledJs: compiled.compiledJs,
                compiledRev: compiled.rev,
                externalDeps: compiled.externalDeps,
                injectServices: compiled.injectServices,
              }
              compiledBytes = compiled.bytes
            }

            const updated = await store.updateUserClientPlugin(pluginId, user.id, user.role === 'admin', {
              ...(body.name !== undefined ? { name: String(body.name) } : {}),
              ...(body.description !== undefined ? { description: String(body.description) } : {}),
              ...(Array.isArray(body.targetSlots) ? { targetSlots: body.targetSlots.map(String) } : {}),
              ...(body.isolationMode !== undefined ? { isolationMode: body.isolationMode } : {}),
              ...(body.config !== undefined && typeof body.config === 'object' && !Array.isArray(body.config)
                ? { config: body.config }
                : {}),
              ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
              ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
              ...(compiledFields ?? {}),
            })
            if (!updated) {
              sendJson(res, 404, { error: 'Plugin not found' })
              return
            }
            invalidateUserFrontendCache(existing.ownerUserId)
            await store.recordAudit({
              actorUserId: user.id,
              action: 'frontend_plugin.update',
              targetType: 'user_client_plugin',
              targetId: updated.id,
              details: { slug: updated.slug, rev: updated.compiledRev, enabled: updated.enabled },
            })
            sendJson(res, 200, { plugin: toPublicUserPlugin(updated), compiledBytes })
            return
          }

          if (method === 'DELETE') {
            const existing = await store.getUserClientPluginById(pluginId)
            const ok = await store.deleteUserClientPlugin(pluginId, user.id, user.role === 'admin')
            if (!ok) {
              sendJson(res, 404, { error: 'Plugin not found' })
              return
            }
            if (existing) invalidateUserFrontendCache(existing.ownerUserId)
            await store.recordAudit({
              actorUserId: user.id,
              action: 'frontend_plugin.delete',
              targetType: 'user_client_plugin',
              targetId: pluginId,
            })
            sendJson(res, 200, { ok: true })
            return
          }
        }

        sendJson(res, 404, { error: 'Unknown frontend plugins endpoint' })
      } catch (err) {
        if (err instanceof PluginCompileError) {
          sendJson(res, 400, { error: err.message, code: err.code })
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('duplicate key')) {
          sendJson(res, 409, { error: '插件标识 (slug) 已存在，请更换或直接编辑已有插件' })
          return
        }
        const status = msg.includes('Access denied') || msg.includes('Only administrators') ? 403 : 400
        sendJson(res, status, { error: msg })
      }
    },
  })

  addRoute({
    kind: 'prefix',
    path: '/api/dsh-server/u-plugins',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const { user } = resolved.auth
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/dsh-server\/u-plugins\/([^/]+)\/client\.js$/.exec(url.pathname)
      if (!match) {
        sendJson(res, 404, { error: 'Not found' })
        return
      }
      const pluginId = decodeURIComponent(match[1]!)
      const plugin = await store.getUserClientPluginById(pluginId)
      if (!plugin) {
        sendJson(res, 404, { error: 'Plugin not found' })
        return
      }
      if (plugin.ownerUserId !== user.id && plugin.visibility !== 'published' && user.role !== 'admin') {
        sendJson(res, 403, { error: 'Forbidden: plugin is private to another user' })
        return
      }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=31536000, immutable',
      })
      res.end(plugin.compiledJs)
    },
  })

  addRoute({
    kind: 'prefix',
    path: '/api/dsh-server/features',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/dsh-server\/features\/(user-theme|openui)\/client\.js$/.exec(url.pathname)
      if (!match) {
        sendJson(res, 404, { error: 'Feature bundle not found' })
        return
      }
      const bundle = featureBundles.get(match[1] as 'user-theme' | 'openui')
      if (!bundle) {
        sendJson(res, 404, { error: 'Feature bundle not built' })
        return
      }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=3600',
      })
      res.end(bundle.code)
    },
  })

  // ── Admin Console & Admin REST APIs ─────────────────────────────────────────

  const requireAdmin = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<VerifiedAuthSession | undefined> => {
    const resolved = await resolveRequestAuth(req)
    if (!resolved) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return undefined
    }
    if (resolved.auth.user.role !== 'admin') {
      await store.recordAudit({
        actorUserId: resolved.auth.user.id,
        action: 'admin.denied',
        targetType: 'route',
        targetId: req.url ?? '',
      })
      sendJson(res, 403, { error: 'Administrator privileges required' })
      return undefined
    }
    return resolved.auth
  }

  addRoute({
    kind: 'exact',
    path: '/admin',
    auth: 'anonymous',
    async handler(req, res) {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        sendRedirect(res, '/login')
        return
      }
      if (resolved.auth.user.role !== 'admin') {
        sendHtml(res, 403, '<h1>403 Forbidden</h1><p>仅管理员可访问管理后台。<a href="/">返回工作台</a></p>')
        return
      }
      sendHtml(res, 200, renderAdminPage())
    },
  })

  addRoute({
    kind: 'prefix',
    path: '/api/dsh-server/admin',
    auth: 'anonymous',
    async handler(req, res) {
      const admin = await requireAdmin(req, res)
      if (!admin) return

      const url = new URL(req.url ?? '/', 'http://localhost')
      const sub = url.pathname.replace(/^\/api\/dsh-server\/admin\/?/, '')
      const method = req.method ?? 'GET'

      try {
        if (sub === 'overview' && method === 'GET') {
          const stats = await store.getOverviewStats()
          sendJson(res, 200, {
            stats,
            live: quota.getLiveSnapshot(),
            sandboxQueue: sandboxQueue.getSnapshot(),
            allowOpenSignup,
            bwrapAvailable: isBwrapAvailable(),
          })
          return
        }

        if (sub === 'live' && method === 'GET') {
          const allUsers = await store.listUsers()
          const nameById = new Map(allUsers.map((u) => [u.id, u.username]))
          const sessions = quota.listActiveSessions().map((s) => ({
            ...s,
            username: nameById.get(s.userId) ?? s.userId,
          }))
          const wsConnectionsByUser = Object.fromEntries(
            [...socketsByUserId.entries()].map(([uid, set]) => [uid, set.size]),
          )
          sendJson(res, 200, {
            sessions,
            sandboxQueue: sandboxQueue.getSnapshot(),
            wsConnectionsByUser,
          })
          return
        }

        if (sub === 'metrics' && method === 'GET') {
          const range = parseMetricsRange(url.searchParams.get('range'))
          const report = await metricsCollector.getReport(range)
          sendJson(res, 200, report)
          return
        }

        if (sub === 'metrics/sample' && method === 'POST') {
          const point = await metricsCollector.sampleAndPersist()
          sendJson(res, 200, { ok: true, sample: point })
          return
        }

        const termMatch = /^sessions\/([^/]+)\/terminate$/.exec(sub)
        if (termMatch && method === 'POST') {
          const sessionId = decodeURIComponent(termMatch[1]!)
          try {
            const sessSvc = (ctx as unknown as { get?: (k: string) => unknown }).get?.('sessions') as
              | { cancel?: (id: string) => Promise<unknown> | unknown }
              | undefined
            await sessSvc?.cancel?.(sessionId)
          } catch {
            // best effort
          }
          const released = quota.forceReleaseSession(sessionId)
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'session.terminate',
            targetType: 'session',
            targetId: sessionId,
            details: { released },
          })
          sendJson(res, 200, { ok: true, sessionId, released })
          return
        }

        if (sub === 'users' && method === 'GET') {
          const users = await store.listUsers()
          const enriched = users.map((u) => ({
            ...u,
            liveActive: quota.getUserActiveCounts(u.id),
          }))
          sendJson(res, 200, { users: enriched })
          return
        }

        if (sub === 'users' && method === 'POST') {
          const body = await readJsonBody<{
            username?: string
            email?: string
            displayName?: string
            password?: string
            role?: UserRole
          }>(req)
          const created = await store.createUser({
            username: String(body.username ?? ''),
            email: body.email,
            displayName: body.displayName,
            password: String(body.password ?? ''),
            role: body.role === 'admin' ? 'admin' : 'user',
          })
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'user.create',
            targetType: 'user',
            targetId: created.id,
            details: { username: created.username, role: created.role },
          })
          sendJson(res, 201, { user: created })
          return
        }

        const userReleaseMatch = /^users\/([^/]+)\/release-sessions$/.exec(sub)
        if (userReleaseMatch && method === 'POST') {
          const targetId = decodeURIComponent(userReleaseMatch[1]!)
          const released = quota.releaseAllUserSessions(targetId)
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'user.release_sessions',
            targetType: 'user',
            targetId,
            details: { released },
          })
          sendJson(res, 200, { ok: true, released })
          return
        }

        const userQuotaMatch = /^users\/([^/]+)\/quota$/.exec(sub)
        if (userQuotaMatch && method === 'PATCH') {
          const targetId = decodeURIComponent(userQuotaMatch[1]!)
          const body = await readJsonBody<Record<string, unknown>>(req)
          const updated = await store.updateQuota(targetId, {
            maxActiveSessions: body.maxActiveSessions != null ? Number(body.maxActiveSessions) : undefined,
            maxSubagentsPerTree: body.maxSubagentsPerTree != null ? Number(body.maxSubagentsPerTree) : undefined,
            maxTotalActiveAgents: body.maxTotalActiveAgents != null ? Number(body.maxTotalActiveAgents) : undefined,
            dailyRequestLimit: body.dailyRequestLimit != null ? Number(body.dailyRequestLimit) : undefined,
            dailyTokenLimit: body.dailyTokenLimit != null ? Number(body.dailyTokenLimit) : undefined,
            workspaceQuotaMb: body.workspaceQuotaMb != null ? Number(body.workspaceQuotaMb) : undefined,
            allowSandboxAuto: body.allowSandboxAuto != null ? Boolean(body.allowSandboxAuto) : undefined,
            allowSandboxNetwork: body.allowSandboxNetwork != null ? Boolean(body.allowSandboxNetwork) : undefined,
            allowByok: body.allowByok != null ? Boolean(body.allowByok) : undefined,
            allowPlatformKeys: body.allowPlatformKeys != null ? Boolean(body.allowPlatformKeys) : undefined,
          })
          if (!updated) {
            sendJson(res, 404, { error: 'User not found' })
            return
          }
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'quota.update',
            targetType: 'user',
            targetId,
            details: body,
          })
          sendJson(res, 200, { quota: updated })
          return
        }

        const userKickMatch = /^users\/([^/]+)\/kick$/.exec(sub)
        if (userKickMatch && method === 'POST') {
          const targetId = decodeURIComponent(userKickMatch[1]!)
          if (targetId === admin.user.id) {
            sendJson(res, 400, { error: 'Cannot kick your own admin account' })
            return
          }
          await store.revokeAllAuthSessionsForUser(targetId)
          for (const [tok, entry] of peerByToken) {
            if (entry.auth.user.id === targetId) evictTokenPeer(tok)
          }
          const closedSockets = closeUserSockets(targetId)
          quota.forceReleaseUser(targetId)
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'user.kick',
            targetType: 'user',
            targetId,
            details: { closedSockets },
          })
          sendJson(res, 200, { ok: true, closedSockets })
          return
        }

        const userMatch = /^users\/([^/]+)$/.exec(sub)
        if (userMatch && method === 'PATCH') {
          const targetId = decodeURIComponent(userMatch[1]!)
          const body = await readJsonBody<{
            role?: UserRole
            status?: 'active' | 'disabled'
            displayName?: string
            password?: string
          }>(req)
          if (targetId === admin.user.id && body.status === 'disabled') {
            sendJson(res, 400, { error: 'Cannot disable your own admin account' })
            return
          }
          const updated = await store.updateUser(targetId, body)
          if (!updated) {
            sendJson(res, 404, { error: 'User not found' })
            return
          }
          if (body.status === 'disabled' || body.password) {
            for (const [tok, entry] of peerByToken) {
              if (entry.auth.user.id === targetId) evictTokenPeer(tok)
            }
            if (body.status === 'disabled') {
              closeUserSockets(targetId)
              quota.forceReleaseUser(targetId)
            }
          }
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'user.update',
            targetType: 'user',
            targetId,
            details: { role: body.role, status: body.status, passwordChanged: Boolean(body.password) },
          })
          sendJson(res, 200, { user: updated })
          return
        }

        if (userMatch && method === 'DELETE') {
          const targetId = decodeURIComponent(userMatch[1]!)
          if (targetId === admin.user.id) {
            sendJson(res, 400, { error: 'Cannot delete your own admin account' })
            return
          }
          const wsActionRaw = url.searchParams.get('workspaceAction') ?? 'keep'
          const wsAction: 'keep' | 'archive' | 'purge' =
            wsActionRaw === 'archive' || wsActionRaw === 'purge' ? wsActionRaw : 'keep'
          const ok = await store.deleteUser(targetId)
          for (const [tok, entry] of peerByToken) {
            if (entry.auth.user.id === targetId) evictTokenPeer(tok)
          }
          const closedSockets = closeUserSockets(targetId)
          quota.forceReleaseUser(targetId)
          const workspace = ok
            ? await store.handleDeletedUserWorkspace(targetId, dshHome, wsAction)
            : { action: wsAction }
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'user.delete',
            targetType: 'user',
            targetId,
            details: { workspace, closedSockets },
          })
          sendJson(res, ok ? 200 : 404, ok ? { ok: true, workspace, closedSockets } : { error: 'User not found' })
          return
        }

        if (sub === 'invites' && method === 'GET') {
          sendJson(res, 200, { invites: await store.listInvites() })
          return
        }

        if (sub === 'invites' && method === 'POST') {
          const body = await readJsonBody<{
            role?: UserRole
            maxUses?: number
            expiresHours?: number
            note?: string
            quotaPreset?: Record<string, unknown>
          }>(req)
          const expiresAt =
            body.expiresHours && Number(body.expiresHours) > 0
              ? new Date(Date.now() + Number(body.expiresHours) * 3600_000)
              : null
          const invite = await store.createInvite({
            role: body.role === 'admin' ? 'admin' : 'user',
            maxUses: Number(body.maxUses ?? 1),
            expiresAt,
            note: body.note,
            quotaPreset: body.quotaPreset,
            createdBy: admin.user.id,
          })
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'invite.create',
            targetType: 'invite',
            targetId: invite.code,
            details: { role: invite.role, maxUses: invite.maxUses },
          })
          sendJson(res, 201, { invite })
          return
        }

        const invMatch = /^invites\/([^/]+)$/.exec(sub)
        if (invMatch && method === 'DELETE') {
          const code = decodeURIComponent(invMatch[1]!)
          const ok = await store.deleteInvite(code)
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'invite.delete',
            targetType: 'invite',
            targetId: code,
          })
          sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Invite not found' })
          return
        }

        if (sub === 'limits' && method === 'PATCH') {
          const body = await readJsonBody<{
            maxActiveAgents?: number
            maxWsConnections?: number
            maxWsPerUser?: number
            allowOpenSignup?: boolean
          }>(req)
          const next = quota.updateGlobalLimits(body)
          await store.setSetting('global_limits', next, admin.user.id)
          if (typeof body.allowOpenSignup === 'boolean') {
            allowOpenSignup = body.allowOpenSignup
            await store.setSetting('allow_open_signup', allowOpenSignup, admin.user.id)
          }
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'limits.update',
            targetType: 'server',
            targetId: 'global',
            details: { ...next, allowOpenSignup },
          })
          sendJson(res, 200, { globalLimits: next, allowOpenSignup })
          return
        }

        if (sub === 'platform-keys' && method === 'GET') {
          sendJson(res, 200, {
            keys: await store.listPlatformProviderKeys(),
            supportedProviders: SUPPORTED_LLM_PROVIDERS,
          })
          return
        }

        if (sub === 'platform-keys/test' && method === 'POST') {
          const body = await readJsonBody<{
            keyId?: string
            provider?: string
            apiKey?: string
            baseUrl?: string
          }>(req)
          let provider
          let apiKey = String(body.apiKey ?? '').trim()
          let baseUrl = body.baseUrl
          if (body.keyId) {
            const saved = await store.getDecryptedProviderKeyById(String(body.keyId), admin.user.id, true)
            if (!saved) {
              sendJson(res, 404, { error: 'Platform key not found' })
              return
            }
            provider = saved.provider
            apiKey = saved.apiKey
            baseUrl = saved.baseUrl
          } else {
            provider = assertValidProvider(String(body.provider ?? ''))
          }
          const result = await testProviderKeyConnectivity({ provider, apiKey, baseUrl })
          sendJson(res, 200, result)
          return
        }

        if (sub === 'platform-keys' && method === 'POST') {
          const body = await readJsonBody<{
            provider?: string
            label?: string
            apiKey?: string
            baseUrl?: string
            defaultModel?: string
            allowedModels?: string[]
            isDefault?: boolean
          }>(req)
          const created = await store.createProviderKey({
            scope: 'platform',
            userId: null,
            provider: String(body.provider ?? ''),
            label: String(body.label ?? ''),
            apiKey: String(body.apiKey ?? ''),
            baseUrl: body.baseUrl,
            defaultModel: body.defaultModel,
            allowedModels: body.allowedModels,
            isDefault: Boolean(body.isDefault ?? true),
          })
          await store.recordAudit({
            actorUserId: admin.user.id,
            action: 'platform_key.create',
            targetType: 'provider_key',
            targetId: created.id,
            details: {
              provider: created.provider,
              label: created.label,
              hint: created.keyHint,
              allowedModels: created.allowedModels,
            },
          })
          sendJson(res, 201, { key: created })
          return
        }

        const pkeyMatch = /^platform-keys\/([^/]+)$/.exec(sub)
        if (pkeyMatch) {
          const keyId = decodeURIComponent(pkeyMatch[1]!)
          if (method === 'PATCH') {
            const body = await readJsonBody<{
              label?: string
              apiKey?: string
              baseUrl?: string
              defaultModel?: string
              allowedModels?: string[]
              isDefault?: boolean
              enabled?: boolean
            }>(req)
            const updated = await store.updateProviderKey(keyId, admin.user.id, true, body)
            if (!updated) {
              sendJson(res, 404, { error: 'Platform key not found' })
              return
            }
            sendJson(res, 200, { key: updated })
            return
          }
          if (method === 'DELETE') {
            const ok = await store.deleteProviderKey(keyId, admin.user.id, true)
            await store.recordAudit({
              actorUserId: admin.user.id,
              action: 'platform_key.delete',
              targetType: 'provider_key',
              targetId: keyId,
            })
            sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Platform key not found' })
            return
          }
        }

        if (sub === 'audit' && method === 'GET') {
          const limit = Number(url.searchParams.get('limit') ?? 100)
          sendJson(res, 200, { logs: await store.listAuditLogs(limit) })
          return
        }

        sendJson(res, 404, { error: 'Unknown admin endpoint' })
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  // ── 1. Page Gate (`webserver/request`) ──────────────────────────────────────
  // Ensures unauthenticated browser navigations are redirected to `/setup` or `/login`
  // and pre-hydrates the Peer cache for authenticated browsers before DSH runs route dispatch.
  const PUBLIC_EXACT = new Set([
    '/login',
    '/register',
    '/setup',
    '/logout',
    '/dsh-server/overlay.js',
    '/api/dsh-server/health',
  ])

  on.call(ctx, 'webserver/request', async (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname

    if (
      PUBLIC_EXACT.has(pathname) ||
      pathname.startsWith('/api/dsh-server/') ||
      pathname === '/admin' ||
      pathname === '/keys' ||
      pathname === '/account' ||
      pathname === '/studio'
    ) {
      await next()
      return
    }

    // Hydrate auth & Peer cache for every authenticated request
    const resolved = await resolveRequestAuth(req)
    if (resolved) {
      const accept = readHeader(req.headers, 'accept') ?? ''
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || accept.includes('text/html'))) {
        const safeFlag = url.searchParams.get('safe_mode')
        const safeMode = safeFlag === '1' || safeFlag === 'true'
        const peer = lookupCachedPeer(req.headers, req.url)
        if (peer) safeModeByPeerId.set(peer.id, safeMode)
        await ensurePersonalDefaultWorkspace(resolved.auth.user)
        await preloadUserFrontendState(resolved.auth.user.id)
        await requestBootContextStorage.run({ safeMode }, () => next())
        return
      }
      await next()
      return
    }

    // Static assets (JS/CSS/fonts/images) should only load for pages or pass when unauthenticated
    // ONLY redirect top-level HTML page navigations; return 401 for unauthenticated `/api/*` calls
    if (pathname.startsWith('/api/')) {
      sendJson(res, 401, { error: 'Authentication required', code: 'unauthenticated' })
      return
    }

    const accept = readHeader(req.headers, 'accept') ?? ''
    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || accept.includes('text/html'))) {
      const count = await store.countUsers()
      sendRedirect(res, count === 0 ? '/setup' : '/login')
      return
    }

    await next()
  })

  // ── 2. Index Inject (`webserver/index-inject` + Per-User Boot Composer) ─────
  // Injects user capabilities, early cookie-blocked iframe fallback shim, and Admin/Studio/Account/Keys overlay.
  on.call(ctx, 'webserver/index-inject', (table: IndexInjection[], peer: PeerScopeLike) => {
    const auth = authByPeerId.get(peer.id)
    if (!auth) return
    const safeMode = requestBootContextStorage.getStore()?.safeMode ?? Boolean(safeModeByPeerId.get(peer.id))
    table.push({
      kind: 'global',
      name: '__DSH_SERVER__',
      value: {
        ...deriveUserCapabilities(auth.user, auth.quota),
        safeMode,
      },
    })
    table.push({
      kind: 'script',
      placement: 'head',
      text:
        renderAuthFallbackHeadScript() +
        "\n;(function(){try{var u=window.__DSH_SERVER__&&window.__DSH_SERVER__.user;if(!u||!u.id)return;var p=localStorage.getItem('dsh_server_uid');if(p&&p!==u.id){var rm=[];for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf('dsh.')===0)rm.push(k);}for(var j=0;j<rm.length;j++)localStorage.removeItem(rm[j]);}localStorage.setItem('dsh_server_uid',u.id);}catch(_){}})();",
    })
    table.push({
      kind: 'script-src',
      placement: 'body',
      src: '/dsh-server/overlay.js',
    })
  })

  // Wrap canonical underlying `webServer.collectIndexInjections` so `composeUserBootInjections` ALWAYS runs
  // AFTER `@deepseek-ai/dsh-client-modules` pushes `__DSH_BOOT__` regardless of activation order.
  const wsWithCollect = unwrapCordisService(webServer) as unknown as {
    collectIndexInjections?: (peer: PeerScopeLike) => IndexInjection[]
  }
  if (typeof wsWithCollect.collectIndexInjections === 'function') {
    const origCollect = wsWithCollect.collectIndexInjections.bind(wsWithCollect)
    wsWithCollect.collectIndexInjections = (peer: PeerScopeLike): IndexInjection[] => {
      const table = origCollect(peer)
      const auth = authByPeerId.get(peer.id)
      if (auth) {
        const state = frontendStateByUserId.get(auth.user.id) ?? {
          profile: DEFAULT_USER_FRONTEND_PROFILE,
          enabledPlugins: [],
        }
        const safeMode =
          requestBootContextStorage.getStore()?.safeMode ?? Boolean(safeModeByPeerId.get(peer.id))
        composeUserBootInjections(table, {
          role: auth.user.role,
          profile: state.profile,
          userPlugins: state.enabledPlugins,
          featuresCatalog,
          safeMode,
        })
      }
      return table
    }
    ctx.effect(() => () => {
      wsWithCollect.collectIndexInjections = origCollect
    })
  }

  // ── 3. WebSocket Upgrade Guard (`webserver/upgrade`) ────────────────────────
  // Validates live session token, enforces global + per-user WebSocket concurrency limits,
  // and registers live TCP sockets per user so admin kick/delete drops streams immediately.
  on.call(
    ctx,
    'webserver/upgrade',
    async (
      req: IncomingMessage,
      socket: Duplex,
      _head: Buffer,
      _peer: PeerScopeLike | undefined,
      next: () => Promise<void>,
    ) => {
      const resolved = await resolveRequestAuth(req)
      if (!resolved) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const userId = resolved.auth.user.id
      const wsAdmit = quota.admitWebSocket(userId, resolved.auth.user.role === 'admin')
      if (!wsAdmit.allowed) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      let userSockets = socketsByUserId.get(userId)
      if (!userSockets) {
        userSockets = new Set()
        socketsByUserId.set(userId, userSockets)
      }
      userSockets.add(socket)
      const release = 'release' in wsAdmit ? wsAdmit.release : () => {}
      const cleanup = () => {
        release()
        const set = socketsByUserId.get(userId)
        if (set) {
          set.delete(socket)
          if (set.size === 0) socketsByUserId.delete(userId)
        }
      }
      socket.once('close', cleanup)
      socket.once('error', cleanup)
      await next()
    },
  )

  // ── 4. API Bridge RBAC, Ownership & Quota Wall (`connection/request`) ───────
  on.call(ctx, 'connection/request', async (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => {
    const resolved = await resolveRequestAuth(req)
    if (!resolved) {
      sendJson(res, 401, { error: 'Authentication required', code: 'unauthenticated' })
      return
    }

    const { user, quota: userQuota } = resolved.auth
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname
    const endpoint = normalizeEndpointMethod(pathname)

    const denyBridge = (reason: string, rpcId?: unknown, status = 403): void => {
      const dedupKey = `${user.id}:${endpoint}`
      const nowMs = Date.now()
      const lastLogged = recentDeniedAudit.get(dedupKey) ?? 0
      if (nowMs - lastLogged >= 60_000) {
        recentDeniedAudit.set(dedupKey, nowMs)
        if (recentDeniedAudit.size > 1024) {
          const oldest = recentDeniedAudit.keys().next().value
          if (oldest) recentDeniedAudit.delete(oldest)
        }
        void store.recordAudit({
          actorUserId: user.id,
          action: 'rbac.denied',
          targetType: 'rpc',
          targetId: endpoint,
          details: { reason },
        })
      }
      if (quietDenials && rpcId !== undefined) {
        sendJson(res, 200, {
          type: 'server-response',
          rpcId: String(rpcId),
          result: { ok: false, error: { code: 'forbidden', message: reason, details: {} } },
        })
        return
      }
      sendJson(res, status, { ok: false, error: { code: 'forbidden', message: reason, details: {} } })
    }

    const checkUploadQuota = async (incomingBytes: number, rpcId?: unknown): Promise<boolean> => {
      if (user.role === 'admin' || !userQuota.workspaceQuotaMb || userQuota.workspaceQuotaMb <= 0) {
        return true
      }
      const currentBytes = await calculateDirectorySizeBytes(user.sandboxRoot)
      const maxBytes = userQuota.workspaceQuotaMb * 1024 * 1024
      if (currentBytes + Math.max(0, incomingBytes) > maxBytes) {
        denyBridge(
          `Workspace disk quota exceeded (${((currentBytes + incomingBytes) / (1024 * 1024)).toFixed(2)} MB / ${userQuota.workspaceQuotaMb} MB)`,
          rpcId,
          413,
        )
        return false
      }
      return true
    }

    // Raw GET routes (e.g. /api/file, /api/session.export)
    if (user.role !== 'admin' && req.method !== 'POST') {
      const qSessionId = url.searchParams.get('sessionId')
      const qPath = url.searchParams.get('path')
      if (qSessionId) {
        const owns = await store.isResourceOwner('session', qSessionId, user.id)
        if (!owns) {
          denyBridge(`Session "${qSessionId}" does not belong to current user`)
          return
        }
      }
      if (qPath) {
        try {
          assertPathInsideRoot(qPath, user.sandboxRoot)
        } catch (err) {
          denyBridge(err instanceof SandboxContainmentError ? err.message : 'Path outside user sandbox')
          return
        }
      }
      await runWithUserContext({ user, quota: userQuota }, () => next())
      return
    }

    const contentType = readHeader(req.headers, 'content-type') ?? ''

    // Raw binary/multipart uploads (e.g. /api/uploadFileBinary): enforce workspace disk quota
    if (req.method === 'POST' && !contentType.includes('application/json') && user.role !== 'admin') {
      const incomingBytes = Number(readHeader(req.headers, 'content-length') ?? 0)
      if (!(await checkUploadQuota(Number.isFinite(incomingBytes) ? incomingBytes : 0))) {
        return
      }
    }

    // Buffer POST JSON payload for policy & ownership inspection (small RPC envelopes)
    if (req.method === 'POST' && contentType.includes('application/json')) {
      const rawBody = await readBodyBuffer(req, 32 * 1024 * 1024)
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = rawBody.length > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {}
      } catch {
        parsed = undefined
      }

      const rpcId = parsed?.rpcId ?? parsed?.id
      const policy = evaluateMethodPolicy(user, userQuota, endpoint, parsed)
      if (!policy.allowed) {
        denyBridge(policy.reason ?? 'Forbidden', rpcId)
        return
      }

      const ids = extractResourceIds(parsed)

      if (user.role !== 'admin') {
        if (endpoint === 'fileUploads.upload') {
          if (!(await checkUploadQuota(rawBody.length, rpcId))) {
            return
          }
        }

        // Ownership check on session-scoped methods (including `session.attachment`!)
        if (SESSION_SCOPED_METHODS.has(endpoint)) {
          for (const sid of ids.sessionIds) {
            const owns = await store.isResourceOwner('session', sid, user.id)
            if (!owns) {
              denyBridge(`Session "${sid}" is owned by another user`, rpcId)
              return
            }
          }
          // Extra closure for DSH 0.4.0's documented global attachment read leak
          if (endpoint === 'session.attachment' && ids.attachmentIds.length > 0) {
            for (const aid of ids.attachmentIds) {
              const owner = await store.getResourceOwner('attachment', aid)
              if (owner && owner !== user.id) {
                denyBridge(`Attachment "${aid}" belongs to another user`, rpcId)
                return
              }
            }
          }
        }

        // Ownership check on workspace-scoped methods
        if (WORKSPACE_SCOPED_METHODS.has(endpoint)) {
          for (const wid of ids.workspaceIds) {
            const owns = await store.isResourceOwner('workspace', wid, user.id)
            if (!owns) {
              denyBridge(`Workspace "${wid}" is owned by another user`, rpcId)
              return
            }
          }
        }

        // Concurrency admission ONLY on active prompt turns (NEVER on empty `session.create`,
        // which previously leaked unreleasable `pending_*` slots and wedged users at 2/2!).
        if (endpoint === 'session.prompt') {
          const targetSession = ids.sessionIds[0]
          if (targetSession) {
            const admitted = await quota.admitRootSession(user, userQuota, targetSession)
            if (!admitted.allowed) {
              denyBridge(admitted.message ?? 'Quota exceeded', rpcId, 429)
              return
            }
          }
          void store.recordUsage({ userId: user.id, sessionId: targetSession, action: 'prompt' })
          quota.bumpCachedUsage(user.id, 1, 0)
        }

        if (endpoint === 'session.cancel' && ids.sessionIds[0]) {
          quota.releaseRootSession(user.id, ids.sessionIds[0])
        }

        // Clamp workspace / session `cwd` & `path` strictly inside user's sandbox root (recursively
        // covering DSH 0.4.0's `payload.args.request` nesting), and auto-remap stale/foreign
        // `workspaceId` on `session.create` to the user's own personal default workspace.
        if (endpoint === 'session.create' || endpoint === 'workspace.create') {
          await store.ensureUserSandboxDir(user.sandboxRoot)
          let fallbackWorkspaceId: string | undefined
          let ownedSet: Set<string> | undefined
          if (endpoint === 'session.create') {
            ownedSet = await store.listOwnedResourceIds('workspace', user.id)
            const firstOwned = ownedSet.values().next().value
            if (firstOwned) {
              fallbackWorkspaceId = firstOwned
            } else {
              const provisioned = await ensurePersonalDefaultWorkspace(user)
              if (provisioned?.workspaceId) {
                fallbackWorkspaceId = provisioned.workspaceId
                ownedSet.add(provisioned.workspaceId)
              }
            }
          }

          const clampRecursive = (node: unknown, depth = 0): void => {
            if (!node || typeof node !== 'object' || depth > 6) return
            if (Array.isArray(node)) {
              for (const item of node) clampRecursive(item, depth + 1)
              return
            }
            const rec = node as Record<string, unknown>
            if (typeof rec.cwd === 'string') {
              try {
                rec.cwd = assertPathInsideRoot(rec.cwd, user.sandboxRoot)
              } catch {
                rec.cwd = user.sandboxRoot
              }
            }
            if (typeof rec.path === 'string') {
              try {
                rec.path = assertPathInsideRoot(rec.path, user.sandboxRoot)
              } catch {
                rec.path = user.sandboxRoot
              }
            }
            if (
              endpoint === 'session.create' &&
              typeof rec.workspaceId === 'string' &&
              ownedSet &&
              !ownedSet.has(rec.workspaceId) &&
              fallbackWorkspaceId
            ) {
              rec.workspaceId = fallbackWorkspaceId
            }
            for (const v of Object.values(rec)) {
              if (v && typeof v === 'object') clampRecursive(v, depth + 1)
            }
          }
          if (parsed) clampRecursive(parsed)
        }
      }

      // Replay buffered body to downstream DSH API bridge
      const replayBuf = Buffer.from(parsed ? JSON.stringify(parsed) : rawBody)
      let pushed = false
      const origOn = req.on.bind(req)
      ;(req as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<Buffer> })[Symbol.asyncIterator] =
        async function* () {
          if (!pushed) {
            pushed = true
            yield replayBuf
          }
        }
      req.on = ((event: string, listener: (...args: any[]) => void) => {
        if (event === 'data' && !pushed) {
          pushed = true
          queueMicrotask(() => {
            listener(replayBuf)
            req.emit('end')
          })
          return req
        }
        return origOn(event, listener)
      }) as typeof req.on

      // Intercept response for ownership recording & list filtering
      const shouldRecord = OWNERSHIP_RECORD_METHODS.has(endpoint)
      const shouldFilter = user.role !== 'admin' && OWNERSHIP_FILTER_METHODS.has(endpoint)

      if (shouldRecord || shouldFilter) {
        const toChunkBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
          if (Buffer.isBuffer(chunk)) return chunk
          if (chunk instanceof Uint8Array) {
            return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          }
          if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8')
          return Buffer.from(String(chunk), 'utf8')
        }

        const chunks: Buffer[] = []
        let pendingStatus: number | undefined
        let pendingStatusMessage: string | undefined
        let pendingHeaders: Record<string, string | number | string[]> | undefined
        const origWriteHead = res.writeHead.bind(res)
        const origWrite = res.write.bind(res)
        const origEnd = res.end.bind(res)

        res.writeHead = ((
          statusCode: number,
          statusMessageOrHeaders?: unknown,
          maybeHeaders?: unknown,
        ) => {
          pendingStatus = statusCode
          let hdrs: unknown = maybeHeaders
          if (typeof statusMessageOrHeaders === 'string') {
            pendingStatusMessage = statusMessageOrHeaders
          } else {
            hdrs = statusMessageOrHeaders
          }
          if (hdrs && typeof hdrs === 'object' && !Array.isArray(hdrs)) {
            const copy: Record<string, string | number | string[]> = {}
            for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
              if (Array.isArray(v)) copy[k] = v.map(String)
              else if (typeof v === 'string' || typeof v === 'number') copy[k] = v
            }
            pendingHeaders = copy
          }
          return res
        }) as typeof res.writeHead

        res.write = ((chunk: unknown, encoding?: unknown) => {
          if (chunk != null) {
            chunks.push(toChunkBuffer(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined))
          }
          return true
        }) as typeof res.write

        res.end = ((chunk?: unknown, encodingOrCb?: unknown, maybeCb?: unknown) => {
          if (chunk != null && typeof chunk !== 'function') {
            chunks.push(
              toChunkBuffer(
                chunk,
                typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined,
              ),
            )
          }
          const cb =
            typeof chunk === 'function'
              ? (chunk as () => void)
              : typeof encodingOrCb === 'function'
                ? (encodingOrCb as () => void)
                : typeof maybeCb === 'function'
                  ? (maybeCb as () => void)
                  : undefined
          const full = Buffer.concat(chunks)

          const flush = (body: Buffer): void => {
            if (pendingStatus !== undefined) {
              if (pendingHeaders) {
                const nextHeaders: Record<string, string | number | string[]> = {}
                for (const [k, v] of Object.entries(pendingHeaders)) {
                  if (k.toLowerCase() === 'content-length') continue
                  nextHeaders[k] = v
                }
                nextHeaders['content-length'] = body.length
                if (pendingStatusMessage !== undefined) {
                  origWriteHead(pendingStatus, pendingStatusMessage, nextHeaders)
                } else {
                  origWriteHead(pendingStatus, nextHeaders)
                }
              } else {
                res.setHeader('content-length', body.length)
                if (pendingStatusMessage !== undefined) {
                  origWriteHead(pendingStatus, pendingStatusMessage)
                } else {
                  origWriteHead(pendingStatus)
                }
              }
            } else if (!res.headersSent) {
              res.setHeader('content-length', body.length)
            }
            if (cb) {
              origEnd(body, cb)
            } else {
              origEnd(body)
            }
          }

          void (async () => {
            try {
              const json = JSON.parse(full.toString('utf8')) as unknown
              if (shouldRecord) {
                const createdId = extractCreatedId(json)
                if (createdId) {
                  const kind = endpoint.startsWith('workspace.') ? 'workspace' : 'session'
                  await store.claimResource(kind, createdId, user.id)
                }
              }
              if (shouldFilter) {
                const kind = endpoint === 'workspace.list' ? 'workspace' : 'session'
                const owned = await store.listOwnedResourceIds(kind, user.id)
                const filtered = Buffer.from(JSON.stringify(filterListPayload(endpoint, json, owned)), 'utf8')
                flush(filtered)
                return
              }
            } catch {
              // Non-JSON or streaming payload: pass through untouched
            }
            flush(full)
          })()
          return res
        }) as typeof res.end
        void origWrite
      }
    }

    await runWithUserContext({ user, quota: userQuota }, () => next())
  })

  ctx.effect(() => () => {
    metricsCollector.stop()
    clearAllPeers()
    void pool.end()
  })
}

export default { name, inject, apply }
export { deriveUserCapabilities, evaluateMethodPolicy, ADMIN_ONLY_NAMESPACES, USER_ALLOWED_METHODS } from './rbac.js'
export {
  renderAdminPage,
  renderAuthFallbackHeadScript,
  renderLoginPage,
  renderSetupPage,
  renderUserAccountPage,
  renderUserKeysPage,
  renderUserOverlayScript,
  renderUserStudioPage,
} from './web-ui.js'
export { assertPublicFetchUrl, isPrivateOrReservedIp, SsrfBlockedError, installSsrfGuard } from './ssrf-guard.js'
export {
  applyUiRoleGate,
  ADMIN_ONLY_CLIENT_PLUGINS,
  SIDEBAR_BROWSER_CLIENT_PLUGIN_ID,
  buildUserClientPluginBootId,
  composeUserBootInjections,
  type FeatureClientBundleDescriptor,
  type UserBootComposeOptions,
  type UserBootComposeResult,
} from './ui-role-gate.js'
export { filterStreamFrameForUser, installStreamIsolationGuard } from './stream-guard.js'
export {
  ServerMetricsCollector,
  parseMetricsRange,
  type MetricsTimeRange,
  type ServerMetricsPoint,
  type ServerMetricsReport,
  type TelemetryAlert,
} from './system-metrics.js'
export {
  installLlmByokBridge,
  testProviderKeyConnectivity,
  normalizeProviderFromHint,
  mapCredentialRefToProvider,
  mapCredentialKeyToProvider,
} from './llm-byok-bridge.js'
export {
  StrictUserSandboxedFileSystem,
  calculateDirectorySizeBytes,
  type StrictFsConfig,
} from './strict-fs-plugin.js'
export {
  userContextStorage,
  getCurrentUserContext,
  runWithUserContext,
  unwrapCordisService,
  type UserRequestContext,
} from './user-context.js'
