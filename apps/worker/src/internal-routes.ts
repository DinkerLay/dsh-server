import type { IncomingMessage, ServerResponse } from 'node:http'
import { logWarn, verifyServiceAuthHeaders, type ClusterNodeReporter } from '@dsh-server/cluster-core'
import type { ClusterNodeStatus } from '@dsh-server/storage-pg'
import { sendJson } from './http-helpers.js'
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
      .drainAll(60_000)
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
