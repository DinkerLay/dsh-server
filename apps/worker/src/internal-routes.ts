import type { IncomingMessage, ServerResponse } from 'node:http'
import { logWarn, verifyServiceAuthHeaders, type ClusterNodeReporter } from '@dsh-server/cluster-core'
import type { ClusterNodeStatus } from '@dsh-server/storage-pg'
import { readJsonBody, sendJson } from './http-helpers.js'
import type { UserHostManager } from './user-host-manager.js'

export interface InternalRoutesDeps {
  nodeId: string
  tenancyMode: 'multi' | 'single'
  tier: 'shared' | 'vip'
  userHostManager: UserHostManager
  getNodeStatus: () => ClusterNodeStatus
  setNodeStatus: (status: ClusterNodeStatus) => void
  getReporter: () => ClusterNodeReporter | null
}

/**
 * Handles Worker health and service-authenticated cluster orchestration endpoints:
 * - `GET /health`
 * - `GET /internal/status`
 * - `POST /internal/drain`
 * - `POST /internal/resume`
 * - `POST /internal/boot-limit`
 * - `POST /internal/rebalance-idle`
 * - `POST /internal/users/:uid/evict`
 */
export async function handleInternalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InternalRoutesDeps,
): Promise<boolean> {
  const pathname = url.pathname
  const method = req.method ?? 'GET'

  if (pathname === '/health' && method === 'GET') {
    const stats = deps.userHostManager.getStats()
    sendJson(res, 200, {
      ok: true,
      nodeId: deps.nodeId,
      nodeRole: 'worker',
      tenancyMode: deps.tenancyMode,
      tier: deps.tier,
      status: deps.getNodeStatus(),
      database: 'postgresql',
      dshVersion: '0.4.0-rc.2',
      activeUsers: stats.activeUsers,
      activeWs: stats.activeWs,
      activeAgents: stats.activeAgents,
      maxConcurrentBoots: stats.maxConcurrentBoots,
      uptimeSec: Math.round(process.uptime()),
    })
    return true
  }

  if (!pathname.startsWith('/internal/')) {
    return false
  }

  if (!verifyServiceAuthHeaders(req.headers)) {
    sendJson(res, 401, { error: 'Unauthorized internal call' })
    return true
  }

  if (pathname === '/internal/status' && method === 'GET') {
    sendJson(res, 200, {
      nodeId: deps.nodeId,
      status: deps.getNodeStatus(),
      ...deps.userHostManager.getStats(),
      memoryMb: {
        rss: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
        heapUsed: Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 10) / 10,
      },
    })
    return true
  }

  if (pathname === '/internal/drain' && method === 'POST') {
    deps.setNodeStatus('draining')
    void deps
      .getReporter()
      ?.pushHeartbeat()
      .catch((err) => logWarn('worker', 'pushHeartbeat failed during /internal/drain', err))
    void deps.userHostManager
      .drainAll(60_000, false)
      .catch((err) => logWarn('worker', 'drainAll failed during /internal/drain', err))
    sendJson(res, 200, { ok: true, nodeId: deps.nodeId, status: deps.getNodeStatus() })
    return true
  }

  if (pathname === '/internal/resume' && method === 'POST') {
    deps.setNodeStatus('online')
    deps.userHostManager.resume()
    void deps
      .getReporter()
      ?.pushHeartbeat()
      .catch((err) => logWarn('worker', 'pushHeartbeat failed during /internal/resume', err))
    sendJson(res, 200, { ok: true, nodeId: deps.nodeId, status: deps.getNodeStatus() })
    return true
  }

  if (pathname === '/internal/boot-limit' && method === 'POST') {
    const body = await readJsonBody<{ maxConcurrentBoots?: unknown }>(req)
    const rawLimit = Number(body.maxConcurrentBoots)
    if (
      body.maxConcurrentBoots === undefined ||
      body.maxConcurrentBoots === null ||
      body.maxConcurrentBoots === '' ||
      !Number.isInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > 8
    ) {
      sendJson(res, 400, { error: 'maxConcurrentBoots must be an integer between 1 and 8' })
      return true
    }
    const updated = deps.userHostManager.setMaxConcurrentBoots(rawLimit)
    void deps
      .getReporter()
      ?.pushHeartbeat()
      .catch((err) => logWarn('worker', 'pushHeartbeat failed during /internal/boot-limit', err))
    sendJson(res, 200, { ok: true, nodeId: deps.nodeId, maxConcurrentBoots: updated })
    return true
  }

  if (pathname === '/internal/rebalance-idle' && method === 'POST') {
    const body = await readJsonBody<{ maxUsers?: unknown; reason?: string }>(req)
    const rawMax = body.maxUsers === undefined ? 2 : Number(body.maxUsers)
    if (
      body.maxUsers === null ||
      body.maxUsers === '' ||
      !Number.isFinite(rawMax) ||
      rawMax < 0 ||
      rawMax > 50
    ) {
      sendJson(res, 400, { error: 'maxUsers must be a finite number between 0 and 50' })
      return true
    }
    const maxUsers = Math.floor(rawMax)
    const evictedUserIds = await deps.userHostManager.softRebalanceIdle(maxUsers, body.reason ?? 'internal_http')
    void deps
      .getReporter()
      ?.pushHeartbeat()
      .catch((err) => logWarn('worker', 'pushHeartbeat failed during /internal/rebalance-idle', err))
    sendJson(res, 200, { ok: true, nodeId: deps.nodeId, evictedUserIds })
    return true
  }

  const evictMatch = /^\/internal\/users\/([^/]+)\/evict$/.exec(pathname)
  if (evictMatch && method === 'POST') {
    const uid = decodeURIComponent(evictMatch[1]!)
    const evicted = await deps.userHostManager.evict(uid, true)
    sendJson(res, 200, { ok: true, userId: uid, evicted })
    return true
  }

  sendJson(res, 404, { error: 'Not found' })
  return true
}
