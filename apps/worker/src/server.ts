#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks'
import fsp from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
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
  verifyServiceAuthHeaders,
} from '@dsh-server/cluster-core'
import { compileClientPluginSource, USER_PLUGIN_TEMPLATES } from '@dsh-server/plugin-compiler'
import { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  assertPublicFetchUrl,
  buildUserClientPluginBootId,
  calculateDirectorySizeBytes,
  composeUserBootInjections,
  deriveUserCapabilities,
  renderAuthFallbackHeadScript,
  renderLoginPage,
  renderSetupPage,
  renderUserAccountPage,
  renderUserKeysPage,
  renderUserOverlayScript,
  renderUserStudioPage,
  testProviderKeyConnectivity,
  type FeatureClientBundleDescriptor,
} from '@dsh-server/server-plugin'
import {
  createPgPool,
  DshServerStore,
  PgAttachmentRepository,
  PgStorageRepository,
  runMigrations,
  sanitizePluginSlug,
  sha256Hex,
  SUPPORTED_LLM_PROVIDERS,
  type ClientPluginIsolationMode,
  type ClusterNodeStatus,
  type LlmProviderId,
  type UserClientPluginRecord,
  type UserFrontendProfile,
  type UserQuota,
  type UserRecord,
} from '@dsh-server/storage-pg'
import { bootSharedShell, prepareDshRuntimeOnce, UserHostManager } from './user-host-manager.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const MIGRATIONS_DIR = path.resolve(REPO_ROOT, 'sql/migrations')
const FEATURES_ROOT = path.resolve(REPO_ROOT, 'plugins/features')
const COOKIE_NAME = 'dsh_session'
const MAX_USER_PLUGINS_PER_ACCOUNT = 20

interface IndexBootRequestContext {
  user: UserRecord
  quota: UserQuota
  profile: UserFrontendProfile
  userPlugins: UserClientPluginRecord[]
  safeMode: boolean
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(html)
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
  }
  return out
}

function readJsonBody<T>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch {
        reject(new Error('Invalid JSON payload'))
      }
    })
    req.on('error', reject)
  })
}

function toPublicUserPlugin(p: UserClientPluginRecord) {
  return {
    id: p.id,
    ownerUserId: p.ownerUserId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    targetSlots: p.targetSlots,
    sourceCode: p.sourceCode,
    compiledRev: p.compiledRev,
    externalDeps: p.externalDeps,
    injectServices: p.injectServices,
    isolationMode: p.isolationMode,
    config: p.config,
    enabled: p.enabled,
    visibility: p.visibility,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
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

export async function startWorkerServer(opts: WorkerServerOptions) {
  getInternalSecret()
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

  const hasAnyAdmin = async (): Promise<boolean> => {
    const users = await store.listUsers()
    return users.some((u) => u.role === 'admin')
  }

  // Load first-party client feature bundles (`plugins/features/{user-theme,openui}/dist/`)
  const featureBundles = new Map<
    'user-theme' | 'openui',
    { code: string; descriptor: FeatureClientBundleDescriptor }
  >()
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
      // Optional feature bundle not built yet
    }
  }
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

  // Native Per-User Boot Composer via AsyncLocalStorage + ScopedWebServer.collectIndexInjections
  const indexBootStorage = new AsyncLocalStorage<IndexBootRequestContext>()
  const origCollectInjections = sharedShell.webServer.collectIndexInjections.bind(sharedShell.webServer)
  sharedShell.webServer.collectIndexInjections = (peer): IndexInjection[] => {
    const table = origCollectInjections(peer)
    const bootCtx = indexBootStorage.getStore()
    if (bootCtx) {
      composeUserBootInjections(table, {
        role: bootCtx.user.role,
        profile: bootCtx.profile,
        userPlugins: bootCtx.userPlugins,
        featuresCatalog,
        safeMode: bootCtx.safeMode,
      })
      table.push({
        kind: 'script',
        placement: 'head',
        text: renderAuthFallbackHeadScript(),
      })
      table.push({
        kind: 'global',
        name: '__DSH_SERVER__',
        value: deriveUserCapabilities(bootCtx.user, bootCtx.quota),
      })
      table.push({
        kind: 'script-src',
        placement: 'body',
        src: '/dsh-server/overlay.js',
      })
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

  type ResolvedWorkerAuth = { user: UserRecord; quota: UserQuota; token?: string; tokenHash?: string }

  // Resolve authenticated user from either Gateway HMAC trust headers OR session cookie.
  // Always preserves `tokenHash` (signed by Gateway or computed from cookie) so logout and
  // password-change session revocation work identically behind Gateway or direct access!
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

  // Static DSH frontend & plugin combo bundles ONLY — NEVER match `/api/*` or `/dsh-server/*`
  const isStaticAssetPath = (pathname: string): boolean => {
    if (pathname.startsWith('/api/') || pathname.startsWith('/dsh-server/') || pathname.startsWith('/internal/')) {
      return false
    }
    return (
      pathname.startsWith('/assets/') ||
      pathname.startsWith('/plugins/') ||
      pathname === '/favicon.ico' ||
      pathname === '/favicon.svg' ||
      pathname.endsWith('.woff2') ||
      pathname.endsWith('.png') ||
      pathname.endsWith('.svg') ||
      pathname.endsWith('.css') ||
      pathname.endsWith('.js') ||
      pathname.endsWith('.map')
    )
  }

  const handleSelfServiceRoutes = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth: ResolvedWorkerAuth | null,
  ): Promise<boolean> => {
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (pathname === '/health' && method === 'GET') {
      const stats = userHostManager.getStats()
      sendJson(res, 200, {
        ok: true,
        nodeId: opts.nodeId,
        nodeRole: 'worker',
        tenancyMode: opts.tenancyMode ?? 'multi',
        tier: opts.tier ?? 'shared',
        status: nodeStatus,
        database: 'postgresql',
        dshVersion: '0.4.0-rc.2',
        activeUsers: stats.activeUsers,
        activeWs: stats.activeWs,
        activeAgents: stats.activeAgents,
        uptimeSec: Math.round(process.uptime()),
      })
      return true
    }

    if (pathname === '/dsh-server/overlay.js' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(renderUserOverlayScript())
      return true
    }

    const featureMatch = /^\/api\/dsh-server\/features\/(user-theme|openui)\/client\.js$/.exec(pathname)
    if (featureMatch && method === 'GET') {
      const bundle = featureBundles.get(featureMatch[1] as 'user-theme' | 'openui')
      if (!bundle) {
        sendJson(res, 404, { error: 'Feature bundle not found' })
        return true
      }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      })
      res.end(bundle.code)
      return true
    }

    if (pathname.startsWith('/internal/')) {
      if (!verifyServiceAuthHeaders(req.headers)) {
        sendJson(res, 401, { error: 'Unauthorized internal call' })
        return true
      }
      if (pathname === '/internal/status' && method === 'GET') {
        sendJson(res, 200, {
          nodeId: opts.nodeId,
          status: nodeStatus,
          ...userHostManager.getStats(),
          memoryMb: {
            rss: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
            heapUsed: Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 10) / 10,
          },
        })
        return true
      }
      if (pathname === '/internal/drain' && method === 'POST') {
        nodeStatus = 'draining'
        void reporter.pushHeartbeat()
        void userHostManager.drainAll(60_000)
        sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
        return true
      }
      if (pathname === '/internal/resume' && method === 'POST') {
        nodeStatus = 'online'
        userHostManager.resume()
        void reporter.pushHeartbeat()
        sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
        return true
      }
      const evictMatch = /^\/internal\/users\/([^/]+)\/evict$/.exec(pathname)
      if (evictMatch && method === 'POST') {
        const uid = decodeURIComponent(evictMatch[1]!)
        const evicted = await userHostManager.evict(uid, true)
        sendJson(res, 200, { ok: true, userId: uid, evicted })
        return true
      }
      sendJson(res, 404, { error: 'Not found' })
      return true
    }

    // Redirect legacy /admin to standalone Control Plane (/ops)
    if (pathname === '/admin' || pathname === '/admin/') {
      res.writeHead(302, { location: '/ops' })
      res.end()
      return true
    }

    if (pathname === '/login' && method === 'GET') {
      if (!(await hasAnyAdmin())) {
        res.writeHead(302, { location: '/setup' })
        res.end()
        return true
      }
      if (url.searchParams.get('force') !== '1' && auth) {
        res.writeHead(302, { location: '/' })
        res.end()
        return true
      }
      const allowOpenSignup = await store.getSetting<boolean>(
        'allow_open_signup',
        process.env.DSH_SERVER_ALLOW_OPEN_SIGNUP === 'true',
      )
      sendHtml(res, 200, renderLoginPage({ allowOpenSignup, defaultTab: 'login' }))
      return true
    }

    if (pathname === '/register' && method === 'GET') {
      if (!(await hasAnyAdmin())) {
        res.writeHead(302, { location: '/setup' })
        res.end()
        return true
      }
      const allowOpenSignup = await store.getSetting<boolean>(
        'allow_open_signup',
        process.env.DSH_SERVER_ALLOW_OPEN_SIGNUP === 'true',
      )
      sendHtml(
        res,
        200,
        renderLoginPage({
          allowOpenSignup,
          defaultTab: 'register',
          inviteCode: url.searchParams.get('code') ?? '',
        }),
      )
      return true
    }

    if (pathname === '/setup' && method === 'GET') {
      if (await hasAnyAdmin()) {
        res.writeHead(302, { location: '/login' })
        res.end()
        return true
      }
      sendHtml(res, 200, renderSetupPage())
      return true
    }

    if (pathname === '/logout' && method === 'GET') {
      await revokeAuthSession(auth).catch((err) => logWarn('worker', 'GET /logout revoke failed', err))
      res.writeHead(302, {
        location: '/login',
        'set-cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      })
      res.end()
      return true
    }

    if ((pathname === '/api/dsh-server/me' || pathname === '/api/dsh-server/auth/me') && method === 'GET') {
      if (!auth) {
        sendJson(res, 401, { error: 'Not authenticated' })
        return true
      }
      const [daily, effective] = await Promise.all([
        quotaManager.getDailyUsageCached(auth.user.id),
        store.listEffectiveProvidersForUser(auth.user.id),
      ])
      const host = userHostManager.getIfLoaded(auth.user.id)
      const caps = deriveUserCapabilities(auth.user, auth.quota)
      sendJson(res, 200, {
        authenticated: true,
        workerNodeId: opts.nodeId,
        ...caps,
        capabilities: caps,
        dailyUsage: daily,
        activeCounts: {
          rootSessions: host?.activeTurns ?? 0,
          wsConnections: host?.getWsCount() ?? 0,
        },
        effectiveProviders: effective.map((e) => ({
          provider: e.provider,
          scope: e.scope,
          label: e.label,
          defaultModel: e.defaultModel,
          allowedModels: e.allowedModels,
        })),
      })
      return true
    }

    if (pathname === '/api/dsh-server/auth/login' && method === 'POST') {
      const body = await readJsonBody<{ username?: string; password?: string }>(req)
      const authed = await store.authenticate(String(body.username ?? ''), String(body.password ?? ''))
      if (!authed) {
        sendJson(res, 401, { error: '用户名或密码错误，或账号已被停用' })
        return true
      }
      const ttl = Number(process.env.DSH_SERVER_SESSION_TTL_SEC ?? 604800)
      const sess = await store.createAuthSession({
        userId: authed.id,
        ttlSec: ttl,
        ip: String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? ''),
        userAgent: String(req.headers['user-agent'] ?? ''),
      })
      await store.recordAudit({ actorUserId: authed.id, action: 'auth.login', targetType: 'user', targetId: authed.id })
      sendJson(
        res,
        200,
        { ok: true, sessionToken: sess.token, capabilities: deriveUserCapabilities(authed, authed.quota) },
        { 'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
      )
      return true
    }

    if (pathname === '/api/dsh-server/auth/register' && method === 'POST') {
      const body = await readJsonBody<{
        username?: string
        password?: string
        displayName?: string
        inviteCode?: string
      }>(req)
      const allowOpenSignup = await store.getSetting<boolean>(
        'allow_open_signup',
        process.env.DSH_SERVER_ALLOW_OPEN_SIGNUP === 'true',
      )
      const inviteCode = String(body.inviteCode ?? '').trim()
      if (!allowOpenSignup && !inviteCode) {
        sendJson(res, 403, { error: '当前未开放公开注册，需要管理员邀请码' })
        return true
      }
      const created = inviteCode
        ? await store.redeemInviteAndCreateUser({
            code: inviteCode,
            username: String(body.username ?? ''),
            password: String(body.password ?? ''),
            displayName: String(body.displayName ?? body.username ?? ''),
          })
        : await store.createUser({
            username: String(body.username ?? ''),
            password: String(body.password ?? ''),
            displayName: String(body.displayName ?? body.username ?? ''),
            role: 'user',
          })
      const ttl = Number(process.env.DSH_SERVER_SESSION_TTL_SEC ?? 604800)
      const sess = await store.createAuthSession({ userId: created.id, ttlSec: ttl })
      await store.recordAudit({ actorUserId: created.id, action: 'auth.register', targetType: 'user', targetId: created.id })
      sendJson(
        res,
        201,
        { ok: true, sessionToken: sess.token, capabilities: deriveUserCapabilities(created, created.quota) },
        { 'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
      )
      return true
    }

    if (pathname === '/api/dsh-server/auth/logout' && method === 'POST') {
      await revokeAuthSession(auth).catch((err) => logWarn('worker', 'POST /api/dsh-server/auth/logout revoke failed', err))
      sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` },
      )
      return true
    }

    if (pathname === '/api/dsh-server/auth/setup' && method === 'POST') {
      if (await hasAnyAdmin()) {
        sendJson(res, 409, { error: '管理员已初始化' })
        return true
      }
      const body = await readJsonBody<{ username?: string; password?: string; displayName?: string }>(req)
      const created = await store.createUser({
        username: String(body.username ?? 'admin'),
        password: String(body.password ?? ''),
        displayName: String(body.displayName ?? 'Administrator'),
        role: 'admin',
      })
      const ttl = Number(process.env.DSH_SERVER_SESSION_TTL_SEC ?? 604800)
      const sess = await store.createAuthSession({ userId: created.id, ttlSec: ttl })
      sendJson(
        res,
        201,
        { ok: true, sessionToken: sess.token, capabilities: deriveUserCapabilities(created, created.quota) },
        { 'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
      )
      return true
    }

    if (
      pathname === '/keys' ||
      pathname === '/account' ||
      pathname === '/studio' ||
      pathname.startsWith('/api/dsh-server/')
    ) {
      if (!auth) {
        if (pathname.startsWith('/api/')) sendJson(res, 401, { error: 'Authentication required' })
        else {
          res.writeHead(302, { location: '/login' })
          res.end()
        }
        return true
      }

      if (pathname === '/keys' && method === 'GET') {
        sendHtml(res, 200, renderUserKeysPage())
        return true
      }
      if (pathname === '/account' && method === 'GET') {
        sendHtml(res, 200, renderUserAccountPage())
        return true
      }
      if (pathname === '/studio' && method === 'GET') {
        sendHtml(res, 200, renderUserStudioPage())
        return true
      }

      if (pathname === '/api/dsh-server/account/usage' && method === 'GET') {
        const days = Number(url.searchParams.get('days') ?? 7)
        await store.ensureUserSandboxDir(auth.user.sandboxRoot)
        const [usage, workspaceBytes] = await Promise.all([
          store.getUserUsageSummary(auth.user.id, days),
          calculateDirectorySizeBytes(auth.user.sandboxRoot),
        ])
        sendJson(res, 200, {
          usage,
          workspaceBytes,
          workspaceQuotaMb: auth.quota.workspaceQuotaMb,
          quota: auth.quota,
        })
        return true
      }

      if (pathname === '/api/dsh-server/quota' && method === 'GET') {
        const usage = await store.getDailyUsage(auth.user.id)
        const host = userHostManager.getIfLoaded(auth.user.id)
        sendJson(res, 200, {
          quota: auth.quota,
          todayUsage: usage,
          live: {
            workerNodeId: opts.nodeId,
            activeRootSessions: host?.activeTurns ?? 0,
            activeWsConnections: host?.getWsCount() ?? 0,
          },
        })
        return true
      }

      if (pathname === '/api/dsh-server/keys' && method === 'GET') {
        const keys = await store.listUserProviderKeys(auth.user.id)
        const effective = await store.listEffectiveProvidersForUser(auth.user.id)
        sendJson(res, 200, {
          supportedProviders: SUPPORTED_LLM_PROVIDERS,
          allowByok: auth.quota.allowByok || auth.user.role === 'admin',
          allowPlatformKeys: auth.quota.allowPlatformKeys || auth.user.role === 'admin',
          keys,
          effective,
        })
        return true
      }

      if (pathname === '/api/dsh-server/keys' && method === 'POST') {
        if (!auth.quota.allowByok && auth.user.role !== 'admin') {
          sendJson(res, 403, { error: '管理员未开启当前账号的自带模型密钥 (BYOK) 权限' })
          return true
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
            return true
          }
        }
        const created = await store.createProviderKey({
          scope: 'user',
          userId: auth.user.id,
          provider: String(body.provider ?? ''),
          label: String(body.label ?? ''),
          apiKey: String(body.apiKey ?? ''),
          baseUrl: body.baseUrl,
          defaultModel: body.defaultModel,
          isDefault: Boolean(body.isDefault ?? true),
        })
        sendJson(res, 201, { key: created })
        return true
      }

      if (pathname === '/api/dsh-server/keys/test' && method === 'POST') {
        const body = await readJsonBody<{ keyId?: string; provider?: string; apiKey?: string; baseUrl?: string }>(req)
        let provider = String(body.provider ?? '') as LlmProviderId
        let apiKey = String(body.apiKey ?? '').trim()
        let baseUrl = body.baseUrl
        if (body.keyId && !apiKey) {
          const saved = await store.getDecryptedProviderKeyById(body.keyId, auth.user.id, auth.user.role === 'admin')
          if (!saved) {
            sendJson(res, 404, { error: '未找到对应的密钥' })
            return true
          }
          provider = saved.provider
          apiKey = saved.apiKey
          baseUrl = saved.baseUrl
        }
        const result = await testProviderKeyConnectivity({ provider, apiKey, baseUrl })
        sendJson(res, 200, result)
        return true
      }

      const keyMatch = /^\/api\/dsh-server\/keys\/([^/]+)$/.exec(pathname)
      if (keyMatch) {
        const keyId = decodeURIComponent(keyMatch[1]!)
        if (method === 'DELETE') {
          const deleted = await store.deleteProviderKey(keyId, auth.user.id, auth.user.role === 'admin')
          sendJson(res, deleted ? 200 : 404, { ok: deleted })
          return true
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<{
            label?: string
            apiKey?: string
            baseUrl?: string
            defaultModel?: string
            isDefault?: boolean
            enabled?: boolean
          }>(req)
          if (body.baseUrl && body.baseUrl.trim() && process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS !== 'true') {
            try {
              await assertPublicFetchUrl(body.baseUrl.trim())
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : '自定义 Base URL 禁止指向内网或保留地址' })
              return true
            }
          }
          const updated = await store.updateProviderKey(keyId, auth.user.id, auth.user.role === 'admin', body)
          sendJson(res, updated ? 200 : 404, updated ? { key: updated } : { error: 'Not found' })
          return true
        }
      }

      // ── Frontend Studio (`/studio`) + User-authored Cordis Plugins ─────────
      if (pathname === '/api/dsh-server/frontend/templates' && method === 'GET') {
        sendJson(res, 200, { templates: USER_PLUGIN_TEMPLATES })
        return true
      }

      if ((pathname === '/api/dsh-server/frontend/profile' || pathname === '/api/dsh-server/profile') && method === 'GET') {
        const profile = await store.getUserFrontendProfile(auth.user.id)
        sendJson(res, 200, { profile })
        return true
      }
      if (
        (pathname === '/api/dsh-server/frontend/profile' || pathname === '/api/dsh-server/profile') &&
        (method === 'PUT' || method === 'PATCH')
      ) {
        const body = await readJsonBody<Record<string, unknown>>(req)
        const profile = await store.upsertUserFrontendProfile(auth.user.id, body)
        sendJson(res, 200, { profile })
        return true
      }

      if ((pathname === '/api/dsh-server/frontend/plugins' || pathname === '/api/dsh-server/user-plugins') && method === 'GET') {
        const plugins = await store.listUserClientPlugins(auth.user.id)
        sendJson(res, 200, { plugins: plugins.map(toPublicUserPlugin) })
        return true
      }
      if ((pathname === '/api/dsh-server/frontend/plugins' || pathname === '/api/dsh-server/user-plugins') && method === 'POST') {
        if (auth.user.role !== 'admin') {
          const existingList = await store.listUserClientPlugins(auth.user.id)
          if (existingList.length >= MAX_USER_PLUGINS_PER_ACCOUNT) {
            sendJson(res, 400, { error: `每个用户最多创建 ${MAX_USER_PLUGINS_PER_ACCOUNT} 个前端插件` })
            return true
          }
        }
        const body = await readJsonBody<{
          slug?: string
          name?: string
          displayName?: string
          description?: string
          targetSlots?: string[]
          sourceCode?: string
          isolationMode?: ClientPluginIsolationMode
          config?: Record<string, unknown>
          enabled?: boolean
        }>(req)
        const src = String(body.sourceCode ?? '')
        if (Buffer.byteLength(src, 'utf8') > 256 * 1024) {
          sendJson(res, 400, { error: 'Plugin source exceeds 256 KB limit' })
          return true
        }
        const slug = sanitizePluginSlug(String(body.slug ?? 'custom-plugin'))
        const compiled = await compileClientPluginSource({
          pluginId: buildUserClientPluginBootId(auth.user.id, slug),
          sourceCode: src,
          loader: 'tsx',
        })
        const saved = await store.createUserClientPlugin({
          ownerUserId: auth.user.id,
          slug,
          name: String(body.name ?? body.displayName ?? slug),
          description: body.description,
          targetSlots: Array.isArray(body.targetSlots) ? body.targetSlots.map(String) : [],
          sourceCode: src,
          compiledJs: compiled.compiledJs,
          compiledRev: compiled.rev,
          externalDeps: compiled.externalDeps,
          injectServices: compiled.injectServices,
          isolationMode: body.isolationMode ?? 'scriptandstyle',
          config: body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {},
          enabled: body.enabled ?? true,
        })
        sendJson(res, 201, { plugin: toPublicUserPlugin(saved), compiledBytes: compiled.bytes })
        return true
      }

      const uPluginClientMatch =
        /^\/api\/dsh-server\/u-plugins\/([^/]+)\/client\.js$/.exec(pathname) ??
        /^\/api\/dsh-server\/user-plugins\/([^/]+)\/bundle\.js$/.exec(pathname)
      if (uPluginClientMatch && method === 'GET') {
        const plugin = await store.getUserClientPluginById(decodeURIComponent(uPluginClientMatch[1]!))
        if (!plugin || !plugin.enabled || (plugin.ownerUserId !== auth.user.id && auth.user.role !== 'admin')) {
          sendJson(res, 404, { error: 'Plugin bundle not found' })
          return true
        }
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'private, max-age=60',
        })
        res.end(plugin.compiledJs ?? '')
        return true
      }

      const fpIdMatch =
        /^\/api\/dsh-server\/frontend\/plugins\/([^/]+)$/.exec(pathname) ??
        /^\/api\/dsh-server\/user-plugins\/([^/]+)$/.exec(pathname)
      if (fpIdMatch) {
        const pid = decodeURIComponent(fpIdMatch[1]!)
        if (method === 'PATCH') {
          const existing = await store.getUserClientPluginById(pid)
          if (!existing) {
            sendJson(res, 404, { error: 'Plugin not found' })
            return true
          }
          if (existing.ownerUserId !== auth.user.id && auth.user.role !== 'admin') {
            sendJson(res, 403, { error: 'Access denied' })
            return true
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
          if (body.sourceCode !== undefined) {
            const compiled = await compileClientPluginSource({
              pluginId: buildUserClientPluginBootId(existing.ownerUserId, existing.slug),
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
          }
          const updated = await store.updateUserClientPlugin(pid, auth.user.id, auth.user.role === 'admin', {
            ...(body.name !== undefined ? { name: String(body.name) } : {}),
            ...(body.description !== undefined ? { description: String(body.description) } : {}),
            ...(Array.isArray(body.targetSlots) ? { targetSlots: body.targetSlots.map(String) } : {}),
            ...(body.isolationMode !== undefined ? { isolationMode: body.isolationMode } : {}),
            ...(body.config && typeof body.config === 'object' ? { config: body.config } : {}),
            ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
            ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
            ...(compiledFields ?? {}),
          })
          sendJson(res, updated ? 200 : 404, updated ? { plugin: toPublicUserPlugin(updated) } : { error: 'Not found' })
          return true
        }
        if (method === 'DELETE') {
          const ok = await store.deleteUserClientPlugin(pid, auth.user.id, auth.user.role === 'admin')
          sendJson(res, ok ? 200 : 404, { ok })
          return true
        }
      }

      if (pathname === '/api/dsh-server/account/password' && method === 'POST') {
        const body = await readJsonBody<{ currentPassword?: string; newPassword?: string }>(req)
        await store.changeOwnPassword(
          auth.user.id,
          String(body.currentPassword ?? ''),
          String(body.newPassword ?? ''),
          auth.token,
          auth.tokenHash,
        )
        if (bus) {
          await bus
            .publishControl({ type: 'revoke_token', userId: auth.user.id })
            .catch((err) => logWarn('worker', `Failed broadcasting password-change revoke_token for user=${auth.user.id}`, err))
        }
        sendJson(res, 200, { ok: true })
        return true
      }

      sendJson(res, 404, { error: 'Unknown dsh-server endpoint' })
      return true
    }

    return false
  }

  // Single real HTTP + WebSocket Upgrade Server implementing the 3-Branch Architecture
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

        const auth = await resolveAuth(req)
        if (await handleSelfServiceRoutes(req, res, url, auth)) {
          return
        }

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
        const userHost = await userHostManager.acquire(auth.user, auth.quota)
        res.setHeader('x-dsh-worker-node', opts.nodeId)
        await userHost.webServer.dispatchHttp(req, res, userHost.getUserPeer() ?? undefined)
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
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
        const userHost = await userHostManager.acquire(auth.user, auth.quota)
        await userHost.webServer.dispatchUpgrade(req, socket, head, userHost.getUserPeer() ?? undefined)
      } catch {
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\ninternal error')
        }
      }
    })()
  })

  const reporter = new ClusterNodeReporter({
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
          loadedUsers: s.users.map((u) => u.username),
        },
      }
    },
  })

  if (bus) {
    bus.onControl((ev) => {
      if (ev.type === 'drain_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'draining'
        void reporter.pushHeartbeat()
        void userHostManager.drainAll(60_000)
      } else if (ev.type === 'resume_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'online'
        userHostManager.resume()
        void reporter.pushHeartbeat()
      } else if (ev.type === 'kick_user' || ev.type === 'reroute_user') {
        void userHostManager.evict(ev.userId, false)
      }
    })
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })
  await reporter.start()

  const close = async () => {
    nodeStatus = 'draining'
    await reporter.pushHeartbeat().catch(() => {})
    await userHostManager.close()
    await reporter.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await sharedShell.dispose()
    await bus?.close()
    await pool.end()
  }

  return { server, close, userHostManager, sharedShell, store, pool, bus }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 3081)
  const host = process.env.WORKER_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `worker-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${nodeId}:${port}`
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
  const dshHome = process.env.DSH_HOME ?? '/var/lib/dsh-server'
  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users')
  const trustedHosts = (process.env.DSH_SERVER_TRUSTED_HOSTS ?? 'localhost,127.0.0.1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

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
