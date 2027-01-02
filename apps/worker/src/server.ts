#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks'
import fsp from 'node:fs/promises'
import http, { type IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import {
  ClusterNodeReporter,
  getInternalSecret,
  logWarn,
  RedisClusterBus,
  verifyInternalUserHeaders,
} from '@dsh-server/cluster-core'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  composeUserBootInjections,
  deriveUserCapabilities,
  renderAuthFallbackHeadScript,
  type FeatureClientBundleDescriptor,
} from '@dsh-server/server-plugin'
import {
  createPgPool,
  DshServerStore,
  getMasterKeySecret,
  PgAttachmentRepository,
  PgStorageRepository,
  runMigrations,
  sha256Hex,
  type ClusterNodeStatus,
  type UserClientPluginRecord,
  type UserFrontendProfile,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import {
  COOKIE_NAME,
  isStaticAssetPath,
  parseCookies,
  sendJson,
  type ResolvedWorkerAuth,
} from './http-helpers.js'
import { handleInternalRoutes } from './internal-routes.js'
import { handleSelfServiceRoutes } from './self-service-routes.js'
import {
  bootSharedShell,
  prepareDshRuntimeOnce,
  UserHostManager,
  WorkerMemoryPressureError,
} from './user-host-manager.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const MIGRATIONS_DIR = path.resolve(REPO_ROOT, 'sql/migrations')
const FEATURES_ROOT = path.resolve(REPO_ROOT, 'plugins/features')

interface IndexBootRequestContext {
  user: UserRecord
  quota: UserQuota
  profile: UserFrontendProfile
  userPlugins: UserClientPluginRecord[]
  safeMode: boolean
}

export interface WorkerServerOptions {
  nodeId: string
  host: string
  port: number
  advertiseUrl: string
  databaseUrl: string
  redisUrl?: string
  sandboxPoolUrl?: string
  dshHome: string
  usersRoot: string
  trustedHosts: string[]
  poolMax?: number
  tenancyMode?: 'multi' | 'single'
  tier?: 'shared' | 'vip'
  idleTtlMs?: number
}

async function loadFeatureBundles(): Promise<
  Map<'user-theme' | 'openui', { code: string; descriptor: FeatureClientBundleDescriptor }>
> {
  const bundles = new Map<'user-theme' | 'openui', { code: string; descriptor: FeatureClientBundleDescriptor }>()
  for (const featureKey of ['user-theme', 'openui'] as const) {
    try {
      const dir = path.join(FEATURES_ROOT, featureKey, 'dist')
      const [code, manifestRaw] = await Promise.all([
        fsp.readFile(path.join(dir, 'client.js'), 'utf8'),
        fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'),
      ])
      const manifest = JSON.parse(manifestRaw) as {
        id: string
        rev: string
        externalDeps?: string[]
        injectServices?: string[]
      }
      if (manifest.id && manifest.rev && code) {
        bundles.set(featureKey, {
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
    } catch (err) {
      logWarn('worker', `Optional feature bundle ${featureKey} not loaded`, err)
    }
  }
  return bundles
}

/**
 * Slim 3-Branch Worker Node Orchestrator:
 * - Branch 1 (fast-path): `/assets/*`, `/plugins/*` -> SharedShell (0 UserHost wakeups)
 * - Branch 2 (index HTML): `GET /` -> SharedShell + Per-User BootComposer (0 UserHost wakeups)
 * - Branch 3 (dynamic): `/api/*`, `/api/remote.mux` -> lazy Per-User Cordis `UserHost`
 */
export async function startWorkerServer(opts: WorkerServerOptions) {
  // Each active Per-User Cordis UserHost registers 1 `exit` cleanup listener via `@deepseek-ai/dsh-subprocess-local`
  // and cleanly unregisters it on `dispose()`; raise default Node threshold (10) to avoid false leak warnings (INV-H6).
  if (typeof process.setMaxListeners === 'function') {
    process.setMaxListeners(Math.max(process.getMaxListeners(), 256))
  }
  getInternalSecret()
  getMasterKeySecret()
  await fsp.mkdir(opts.dshHome, { recursive: true, mode: 0o750 })
  await fsp.mkdir(opts.usersRoot, { recursive: true, mode: 0o750 })

  const pool = createPgPool({ connectionString: opts.databaseUrl, max: opts.poolMax ?? 25 })
  await runMigrations(pool, MIGRATIONS_DIR)

  const store = new DshServerStore(pool, opts.usersRoot)
  const storageRepo = new PgStorageRepository(pool)
  const attachmentRepo = new PgAttachmentRepository(pool)
  const quotaManager = new QuotaConcurrencyManager(store, {
    maxActiveAgents: Number(process.env.DSH_GLOBAL_MAX_ACTIVE_AGENTS ?? 48),
    maxWsConnections: Number(process.env.DSH_GLOBAL_MAX_WS_CONNECTIONS ?? 300),
    maxWsPerUser: Number(process.env.DSH_MAX_WS_PER_USER ?? 10),
  })
  const bus = opts.redisUrl ? new RedisClusterBus(opts.redisUrl) : null

  const featureBundles = await loadFeatureBundles()
  const featuresCatalog = {
    userTheme: featureBundles.get('user-theme')?.descriptor,
    openui: featureBundles.get('openui')?.descriptor,
  }

  // 1. Resolve DSH web profile ONCE and boot the single Process-Shared Shell
  const runtime = await prepareDshRuntimeOnce({
    dshHome: opts.dshHome,
    trustedHosts: opts.trustedHosts,
  })
  const sharedShell = await bootSharedShell({
    runtime,
    port: opts.port,
    trustedHosts: opts.trustedHosts,
  })

  // Wrap sharedShell.webServer.collectIndexInjections natively so Branch 2 HTML composes
  // per-user theme/OpenUI/Studio plugins into `window.__DSH_BOOT__` without hijacking res.write.
  const indexBootStorage = new AsyncLocalStorage<IndexBootRequestContext>()
  const origCollectInjections = sharedShell.webServer.collectIndexInjections.bind(sharedShell.webServer)
  sharedShell.webServer.collectIndexInjections = function wrappedCollectIndexInjections(peer) {
    const table = [...origCollectInjections(peer)] as IndexInjection[]
    const bootCtx = indexBootStorage.getStore()
    if (bootCtx) {
      composeUserBootInjections(table, {
        role: bootCtx.user.role,
        profile: bootCtx.profile,
        userPlugins: bootCtx.userPlugins,
        featuresCatalog,
        safeMode: bootCtx.safeMode,
      })
      table.push({ kind: 'script', placement: 'head', text: renderAuthFallbackHeadScript() })
      table.push({ kind: 'global', name: '__DSH_SERVER__', value: deriveUserCapabilities(bootCtx.user, bootCtx.quota) })
      table.push({ kind: 'script-src', placement: 'body', src: '/dsh-server/overlay.js' })
    }
    return table
  }

  // 2. Initialize Per-User Cordis UserHost pool
  const userHostManager = new UserHostManager({
    nodeId: opts.nodeId,
    port: opts.port,
    trustedHosts: opts.trustedHosts,
    usersRoot: opts.usersRoot,
    sandboxPoolUrl: opts.sandboxPoolUrl,
    runtime,
    pool,
    store,
    storageRepo,
    attachmentRepo,
    quotaManager,
    bus,
    idleTtlMs: opts.idleTtlMs,
  })

  let nodeStatus: ClusterNodeStatus = 'online'
  let reporter: ClusterNodeReporter | null = null
  let lastMemPressureHeartbeatAt = 0
  const notifyMemoryPressureHeartbeat = () => {
    const now = Date.now()
    if (now - lastMemPressureHeartbeatAt < 1_000) return
    lastMemPressureHeartbeatAt = now
    void reporter?.pushHeartbeat().catch((err) => logWarn('worker', 'memory-pressure pushHeartbeat failed', err))
  }

  const hasAnyAdmin = async (): Promise<boolean> => {
    const users = await store.listUsers()
    return users.some((u) => u.role === 'admin')
  }

  const resolveAuth = async (req: IncomingMessage): Promise<ResolvedWorkerAuth | null> => {
    const cookieToken = parseCookies(req.headers.cookie)[COOKIE_NAME]
    const trusted = verifyInternalUserHeaders(req.headers)
    if (trusted) {
      const found = await store.findUserById(trusted.userId)
      if (!found || found.status !== 'active') return null
      const tokenHash = trusted.sessionTokenHash ?? (cookieToken ? sha256Hex(cookieToken) : undefined)
      return { user: found, quota: found.quota, token: cookieToken, tokenHash }
    }
    if (!cookieToken) return null
    const verified = await store.verifyAuthToken(cookieToken)
    if (!verified || verified.user.status !== 'active') return null
    return {
      user: verified.user,
      quota: verified.quota,
      token: cookieToken,
      tokenHash: sha256Hex(cookieToken),
    }
  }

  const revokeAuthSession = async (auth: ResolvedWorkerAuth | null): Promise<void> => {
    if (!auth) return
    const hash = auth.tokenHash ?? (auth.token ? sha256Hex(auth.token) : undefined)
    if (!hash) return
    await store.revokeAuthTokenHash(hash)
    if (bus) {
      await bus
        .publishControl({ type: 'revoke_token', tokenHash: hash, userId: auth.user.id })
        .catch((err) => logWarn('worker', `Failed broadcasting revoke_token for user=${auth.user.id}`, err))
    }
  }

  const internalDeps = {
    nodeId: opts.nodeId,
    tenancyMode: opts.tenancyMode ?? ('multi' as const),
    tier: opts.tier ?? ('shared' as const),
    userHostManager,
    getNodeStatus: () => nodeStatus,
    setNodeStatus: (s: ClusterNodeStatus) => {
      nodeStatus = s
    },
    getReporter: () => reporter,
  }

  const selfServiceDeps = {
    nodeId: opts.nodeId,
    store,
    quotaManager,
    userHostManager,
    bus,
    featureBundles,
    hasAnyAdmin,
    revokeAuthSession,
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname

        // Branch 1 (fast-path): Shared static assets & combo plugin bundles — ZERO UserHost wakeup!
        if (isStaticAssetPath(pathname)) {
          await sharedShell.webServer.dispatchHttp(req, res, sharedShell.getShellPeer() ?? undefined)
          return
        }

        if (await handleInternalRoutes(req, res, url, internalDeps)) return

        const auth = await resolveAuth(req)
        if (await handleSelfServiceRoutes(req, res, url, auth, selfServiceDeps)) return

        if (!auth) {
          if (pathname.startsWith('/api/')) {
            sendJson(res, 401, { error: 'Authentication required' })
          } else {
            res.writeHead(302, { location: '/login' })
            res.end()
          }
          return
        }

        // Branch 2: Index HTML rendered natively by Process-Shared Shell + Per-User Boot Composer (ZERO UserHost wakeup!)
        const accept = String(req.headers.accept ?? '')
        if (req.method === 'GET' && pathname === '/' && auth.user.role === 'admin' && url.searchParams.get('workspace') !== '1') {
          res.writeHead(302, { location: '/ops' })
          res.end()
          return
        }
        if (req.method === 'GET' && (pathname === '/' || (!pathname.startsWith('/api/') && accept.includes('text/html')))) {
          const [profile, userPlugins] = await Promise.all([
            store.getUserFrontendProfile(auth.user.id),
            store.listEnabledUserClientPlugins(auth.user.id),
          ])
          const safeMode = url.searchParams.get('safe_mode') === '1'
          res.setHeader('x-dsh-worker-node', opts.nodeId)
          await indexBootStorage.run(
            { user: auth.user, quota: auth.quota, profile, userPlugins, safeMode },
            () => sharedShell.webServer.dispatchHttp(req, res, sharedShell.getShellPeer() ?? undefined),
          )
          return
        }

        // Branch 3: Dynamic User Traffic (`/api/*` DSH RPCs, workspace files, plugin routes) -> Per-User Cordis UserHost!
        if (nodeStatus === 'draining' && !userHostManager.getIfLoaded(auth.user.id)) {
          sendJson(
            res,
            503,
            { error: 'Worker node is draining; retry to failover to an online worker', code: 'WORKER_DRAINING' },
            { 'retry-after': '2', 'x-dsh-reject-before-exec': '1', 'x-dsh-reject-code': 'WORKER_DRAINING' },
          )
          return
        }
        const userHost = await userHostManager.acquire(auth.user, auth.quota)
        res.setHeader('x-dsh-worker-node', opts.nodeId)
        const releaseHttp = userHost.beginHttpRequest?.()
        try {
          await userHost.webServer.dispatchHttp(req, res, userHost.getUserPeer() ?? undefined)
        } finally {
          releaseHttp?.()
        }
      } catch (err) {
        if (err instanceof WorkerMemoryPressureError) {
          notifyMemoryPressureHeartbeat()
          if (!res.headersSent) {
            sendJson(
              res,
              503,
              { error: err.message, code: err.code },
              {
                'retry-after': String(err.retryAfterSec),
                'x-dsh-reject-before-exec': '1',
                'x-dsh-reject-code': err.code,
              },
            )
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy(err)
          }
          return
        }
        logWarn('worker', `Unhandled HTTP error on ${req.method ?? 'GET'} ${req.url ?? '/'}`, err)
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy(err instanceof Error ? err : undefined)
        }
      }
    })()
  })

  // Branch 3 WebSocket Upgrade (`/api/remote.mux`) -> Per-User Cordis UserHost ScopedWebServer!
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const auth = await resolveAuth(req)
        if (!auth) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nunauthorized')
          return
        }
        if (nodeStatus === 'draining' && !userHostManager.getIfLoaded(auth.user.id)) {
          socket.end(
            'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nX-DSH-Reject-Before-Exec: 1\r\nX-DSH-Reject-Code: WORKER_DRAINING\r\nConnection: close\r\n\r\nworker draining',
          )
          return
        }
        const userHost = await userHostManager.acquire(auth.user, auth.quota)
        const releaseUpgrade = userHost.beginHttpRequest?.()
        try {
          await userHost.webServer.dispatchUpgrade(req, socket, head, userHost.getUserPeer() ?? undefined)
        } finally {
          releaseUpgrade?.()
        }
      } catch (err) {
        if (err instanceof WorkerMemoryPressureError) {
          notifyMemoryPressureHeartbeat()
          if (!socket.destroyed) {
            socket.end(
              `HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${err.retryAfterSec}\r\nX-DSH-Reject-Before-Exec: 1\r\nX-DSH-Reject-Code: ${err.code}\r\nConnection: close\r\n\r\nworker memory pressure`,
            )
          }
          return
        }
        logWarn('worker', `Unhandled WS upgrade error on ${req.url ?? '/'}`, err)
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\ninternal error')
        }
      }
    })()
  })

  reporter = new ClusterNodeReporter({
    nodeId: opts.nodeId,
    nodeRole: 'worker',
    endpointUrl: opts.advertiseUrl,
    tenancyMode: opts.tenancyMode ?? 'multi',
    tier: opts.tier ?? 'shared',
    dataDir: opts.dshHome,
    bus,
    pool,
    getStatus: () => nodeStatus,
    getLiveCounts: () => {
      const s = userHostManager.getStats()
      return {
        activeUsers: s.activeUsers,
        activeWs: s.activeWs,
        activeAgents: s.activeAgents,
        metadata: {
          architecture: 'per-user-cordis-v2',
          sandboxPoolUrl: opts.sandboxPoolUrl ?? 'redis-auto',
          maxConcurrentBoots: s.maxConcurrentBoots,
          loadedUsers: s.users.map((u) => u.username),
          userDetails: s.users.slice(0, 100).map((u) => ({
            userId: u.userId,
            username: u.username,
            wsCount: u.wsCount,
            activeTurns: u.activeTurns,
            idleSec: u.idleSec,
          })),
        },
      }
    },
  })

  if (bus) {
    bus.onControl((ev) => {
      if (ev.type === 'drain_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'draining'
        void reporter?.pushHeartbeat().catch((err) => logWarn('worker', 'drain pushHeartbeat failed', err))
        void userHostManager.drainAll(60_000, false).catch((err) => logWarn('worker', 'drainAll failed', err))
      } else if (ev.type === 'resume_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'online'
        userHostManager.resume()
        void reporter?.pushHeartbeat().catch((err) => logWarn('worker', 'resume pushHeartbeat failed', err))
      } else if (ev.type === 'kick_user' || ev.type === 'reroute_user') {
        if (ev.type === 'kick_user') {
          store.invalidateUserCache(ev.userId)
        }
        quotaManager.invalidateDailyUsage(ev.userId)
        userHostManager.invalidateUser(ev.userId, true)
        void userHostManager
          .evict(ev.userId, false)
          .catch((err) => logWarn('worker', `evict failed for user=${ev.userId}`, err))
      } else if (ev.type === 'revoke_token') {
        if (ev.tokenHash) {
          store.invalidateAuthTokenHash(ev.tokenHash)
        } else if (ev.userId) {
          store.invalidateUserCache(ev.userId)
        } else {
          store.invalidateAuthCache()
        }
      } else if (ev.type === 'invalidate_user') {
        store.invalidateUserCache(ev.userId)
        quotaManager.invalidateDailyUsage(ev.userId)
        userHostManager.invalidateUser(ev.userId)
        const loaded = userHostManager.getIfLoaded(ev.userId)
        if (loaded) {
          void store
            .findUserById(ev.userId, { bypassCache: true })
            .then((fresh) => {
              if (!fresh || fresh.status !== 'active' || fresh.role !== loaded.role) {
                return userHostManager.evict(ev.userId, false)
              }
              loaded.updateQuota(fresh.quota)
              return undefined
            })
            .catch((err) => logWarn('worker', `Failed refreshing live UserHost quota for user=${ev.userId}`, err))
        }
      } else if (ev.type === 'invalidate_provider_key') {
        store.invalidateProviderKeyCache(ev.scope === 'user' ? ev.userId : undefined)
      } else if (ev.type === 'set_worker_boot_limit' && (!ev.nodeId || ev.nodeId === opts.nodeId)) {
        const updated = userHostManager.setMaxConcurrentBoots(ev.maxConcurrentBoots)
        console.log(
          `[dsh-worker] ${opts.nodeId} updated maxConcurrentBoots=${updated} (reason=${ev.reason ?? 'unspecified'})`,
        )
        void reporter?.pushHeartbeat().catch((err) => logWarn('worker', 'boot-limit pushHeartbeat failed', err))
      } else if (ev.type === 'soft_rebalance_idle' && ev.sourceNodeId === opts.nodeId) {
        void userHostManager
          .softRebalanceIdle(ev.maxUsers, ev.reason)
          .then(() => reporter?.pushHeartbeat())
          .catch((err) => logWarn('worker', `softRebalanceIdle failed on ${opts.nodeId}`, err))
      }
    })
  }

  // Exceeds Gateway upstreamAgent idle eviction (25s) to eliminate 5s Node default Keep-Alive FIN-in-flight races (P1-1).
  // `server.timeout = 0` keeps long-horizon 100-200 turn SSE/WS responses open indefinitely while preserving
  // Node.js's `keepAliveTimeout < headersTimeout <= requestTimeout` invariant (65s < 66s <= 120s) for bounded Slowloris protection.
  server.timeout = 0
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000
  server.requestTimeout = 120_000

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })
  await reporter.start()

  const close = async () => {
    nodeStatus = 'draining'
    await reporter?.pushHeartbeat().catch((err) => logWarn('worker', 'shutdown pushHeartbeat failed', err))
    await userHostManager.close()
    await reporter?.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await sharedShell.dispose()
    await store.flushPendingWrites()
    await bus?.close()
    await pool.end()
  }

  return { server, close, userHostManager, sharedShell, store, pool, bus }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 3081)
  const host = process.env.WORKER_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `worker-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${os.hostname()}:${port}`
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
  const dshHome = process.env.DSH_HOME ?? '/var/lib/dsh-server'
  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users')
  const trustedHosts = (process.env.DSH_SERVER_TRUSTED_HOSTS ?? 'localhost,127.0.0.1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const parsedPoolMax = Number(process.env.PG_POOL_MAX ?? 20)
  const poolMax = Number.isFinite(parsedPoolMax) && parsedPoolMax >= 2 ? Math.floor(parsedPoolMax) : 20

  const inst = await startWorkerServer({
    nodeId,
    host,
    port,
    advertiseUrl,
    databaseUrl,
    redisUrl: process.env.REDIS_URL,
    sandboxPoolUrl: process.env.DSH_SANDBOX_POOL_URL,
    dshHome,
    usersRoot,
    trustedHosts,
    poolMax,
    tenancyMode: process.env.TENANCY_MODE === 'single' ? 'single' : 'multi',
    tier: process.env.DSH_NODE_TIER === 'vip' ? 'vip' : 'shared',
  })
  console.log(`[dsh-worker] ${nodeId} listening on ${host}:${port} (advertise=${advertiseUrl}, mode=Per-User Cordis)`)

  const shutdown = async () => {
    console.log(`[dsh-worker] ${nodeId} draining and shutting down...`)
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
