import type { IncomingMessage, ServerResponse } from 'node:http'
import { logWarn, type RedisClusterBus } from '@dsh-server/cluster-core'
import { compileClientPluginSource, USER_PLUGIN_TEMPLATES } from '@dsh-server/plugin-compiler'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
import {
  assertPublicFetchUrl,
  buildUserClientPluginBootId,
  calculateDirectorySizeBytes,
  deriveUserCapabilities,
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
  sanitizePluginSlug,
  SUPPORTED_LLM_PROVIDERS,
  type ClientPluginIsolationMode,
  type DshServerStore,
  type LlmProviderId,
} from '@dsh-server/storage-pg'
import {
  COOKIE_NAME,
  MAX_USER_PLUGINS_PER_ACCOUNT,
  readJsonBody,
  sendHtml,
  sendJson,
  toPublicUserPlugin,
  type ResolvedWorkerAuth,
} from './http-helpers.js'
import type { UserHostManager } from './user-host-manager.js'

export interface SelfServiceRoutesDeps {
  nodeId: string
  store: DshServerStore
  quotaManager: QuotaConcurrencyManager
  userHostManager: UserHostManager
  bus: RedisClusterBus | null
  featureBundles: Map<'user-theme' | 'openui', { code: string; descriptor: FeatureClientBundleDescriptor }>
  hasAnyAdmin: () => Promise<boolean>
  revokeAuthSession: (auth: ResolvedWorkerAuth | null) => Promise<void>
}

/**
 * Handles user authentication, self-service pages (`/login`, `/keys`, `/account`, `/studio`),
 * BYOK key CRUD + SSRF-guarded connectivity testing, Studio client plugin compilation,
 * and self-service password change.
 */
export async function handleSelfServiceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: ResolvedWorkerAuth | null,
  deps: SelfServiceRoutesDeps,
): Promise<boolean> {
  const { store, quotaManager, userHostManager, bus, featureBundles } = deps
  const pathname = url.pathname
  const method = req.method ?? 'GET'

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

  // Redirect legacy /admin to standalone Control Plane (/ops)
  if (pathname === '/admin' || pathname === '/admin/') {
    res.writeHead(302, { location: '/ops' })
    res.end()
    return true
  }

  if (pathname === '/login' && method === 'GET') {
    if (!(await deps.hasAnyAdmin())) {
      res.writeHead(302, { location: '/setup' })
      res.end()
      return true
    }
    if (url.searchParams.get('force') !== '1' && auth) {
      res.writeHead(302, { location: auth.user.role === 'admin' ? '/ops' : '/' })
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
    if (!(await deps.hasAnyAdmin())) {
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
    if (await deps.hasAnyAdmin()) {
      res.writeHead(302, { location: '/login' })
      res.end()
      return true
    }
    sendHtml(res, 200, renderSetupPage())
    return true
  }

  if (pathname === '/logout' && method === 'GET') {
    const requestedNext = url.searchParams.get('next')
    const logoutTarget = requestedNext === '/ops/login' ? '/ops/login' : '/login'
    await deps.revokeAuthSession(auth).catch((err) => logWarn('worker', 'GET /logout revoke failed', err))
    res.writeHead(302, {
      location: logoutTarget,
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
      workerNodeId: deps.nodeId,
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
      {
        ok: true,
        sessionToken: sess.token,
        redirectTo: authed.role === 'admin' ? '/ops' : '/',
        capabilities: deriveUserCapabilities(authed, authed.quota),
      },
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
      {
        ok: true,
        sessionToken: sess.token,
        redirectTo: created.role === 'admin' ? '/ops' : '/',
        capabilities: deriveUserCapabilities(created, created.quota),
      },
      { 'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
    )
    return true
  }

  if (pathname === '/api/dsh-server/auth/logout' && method === 'POST') {
    await deps.revokeAuthSession(auth).catch((err) => logWarn('worker', 'POST /api/dsh-server/auth/logout revoke failed', err))
    sendJson(
      res,
      200,
      { ok: true },
      { 'set-cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` },
    )
    return true
  }

  if (pathname === '/api/dsh-server/auth/setup' && method === 'POST') {
    if (await deps.hasAnyAdmin()) {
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
      {
        ok: true,
        sessionToken: sess.token,
        redirectTo: '/ops',
        capabilities: deriveUserCapabilities(created, created.quota),
      },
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
          workerNodeId: deps.nodeId,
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
      if (bus) {
        await bus
          .publishControl({
            type: 'invalidate_provider_key',
            scope: created.scope,
            userId: created.userId ?? undefined,
            provider: created.provider,
          })
          .catch((err) => logWarn('worker', `Failed broadcasting invalidate_provider_key (create user=${auth.user.id})`, err))
      }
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
        if (deleted && bus) {
          await bus
            .publishControl({
              type: 'invalidate_provider_key',
              scope: auth.user.role === 'admin' ? 'platform' : 'user',
              userId: auth.user.role === 'admin' ? undefined : auth.user.id,
            })
            .catch((err) => logWarn('worker', `Failed broadcasting invalidate_provider_key (delete user=${auth.user.id})`, err))
        }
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
        if (updated && bus) {
          await bus
            .publishControl({
              type: 'invalidate_provider_key',
              scope: updated.scope,
              userId: updated.userId ?? undefined,
              provider: updated.provider,
            })
            .catch((err) => logWarn('worker', `Failed broadcasting invalidate_provider_key (update user=${auth.user.id})`, err))
        }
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
      res.end(plugin.compiledJs)
      return true
    }

    const uPluginMatch =
      /^\/api\/dsh-server\/frontend\/plugins\/([^/]+)$/.exec(pathname) ??
      /^\/api\/dsh-server\/user-plugins\/([^/]+)$/.exec(pathname)
    if (uPluginMatch) {
      const pid = decodeURIComponent(uPluginMatch[1]!)
      if (method === 'PUT' || method === 'PATCH') {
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
          const src = String(body.sourceCode)
          if (Buffer.byteLength(src, 'utf8') > 256 * 1024) {
            sendJson(res, 400, { error: '插件源码大小不能超过 256 KB' })
            return true
          }
          const compiled = await compileClientPluginSource({
            pluginId: buildUserClientPluginBootId(existing.ownerUserId, existing.slug),
            sourceCode: src,
            loader: 'tsx',
          })
          compiledFields = {
            sourceCode: src,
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
