#!/usr/bin/env node
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  buildInternalUserHeaders,
  ClusterNodeReporter,
  getInternalSecret,
  logWarn,
  RedisClusterBus,
  stripClientInternalHeaders,
  verifyServiceAuthHeaders,
} from '@dsh-server/cluster-core'
import { createPgPool, DshServerStore, sha256Hex, type ClusterNodeStatus, type UserRecord } from '@dsh-server/storage-pg'

const COOKIE_NAME = 'dsh_session'

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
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

function extractSessionToken(req: IncomingMessage, url: URL): string | undefined {
  const cookies = parseCookies(req.headers.cookie)
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME]
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const tok = auth.slice(7).trim()
    if (tok) return tok
  }
  const q = url.searchParams.get(COOKIE_NAME)
  return q || undefined
}

export interface GatewayServerOptions {
  nodeId: string
  host: string
  port: number
  advertiseUrl: string
  databaseUrl: string
  redisUrl: string
  controlPlaneUrl?: string
  fallbackWorkers?: string[]
  maxWsConnections?: number
  maxWsPerUser?: number
}

/**
 * Stateless Layer-1 Access & Dynamic Sticky Routing Gateway.
 *
 * Responsibilities:
 * 1. Unified Cookie/Bearer authentication against PostgreSQL + HMAC internal trust headers
 * 2. Redis dynamic sticky routing (`userId -> Worker Node`) with atomic CAS failover
 * 3. Least-loaded scheduling for new users and static/public traffic
 * 4. Zero-overhead raw TCP Upgrade tunneling for `/api/remote.mux` WebSockets
 * 5. Global WS connection governance & instant cross-node kick/reroute via Redis Pub/Sub
 */
export async function startGatewayServer(opts: GatewayServerOptions) {
  // Fail fast in production if internal HMAC secret is unconfigured
  getInternalSecret()

  const pool = createPgPool({ connectionString: opts.databaseUrl, max: 16 })
  const store = new DshServerStore(pool, process.env.DSH_USERS_ROOT ?? '/var/lib/dsh-server/users')
  const bus = new RedisClusterBus(opts.redisUrl)

  const maxWsConnections = opts.maxWsConnections ?? Number(process.env.DSH_GLOBAL_MAX_WS_CONNECTIONS ?? 300)
  const maxWsPerUser = opts.maxWsPerUser ?? Number(process.env.DSH_MAX_WS_PER_USER ?? 10)
  let nodeStatus: ClusterNodeStatus = 'online'
  let totalRequests = 0
  let totalFailovers = 0

  const socketsByUser = new Map<string, Set<Duplex>>()
  const allSockets = new Set<Duplex>()

  const trackSocket = (userId: string, sock: Duplex): void => {
    allSockets.add(sock)
    let set = socketsByUser.get(userId)
    if (!set) {
      set = new Set()
      socketsByUser.set(userId, set)
    }
    set.add(sock)
    sock.once('close', () => {
      allSockets.delete(sock)
      const cur = socketsByUser.get(userId)
      if (cur) {
        cur.delete(sock)
        if (cur.size === 0) socketsByUser.delete(userId)
      }
    })
  }

  const closeUserSockets = (userId: string): number => {
    const set = socketsByUser.get(userId)
    if (!set) return 0
    let count = 0
    for (const sock of [...set]) {
      try {
        sock.destroy()
        count++
      } catch (err) {
        logWarn('gateway', `Failed destroying socket for user=${userId}`, err)
      }
    }
    return count
  }

  const pickAnyHealthyWorker = async (excludeNodeId?: string): Promise<{ nodeId: string; endpointUrl: string } | null> => {
    const live = await bus.listLiveNodes('worker')
    const chosen = bus.pickLeastLoadedNode(live, excludeNodeId)
    if (chosen) return { nodeId: chosen.nodeId, endpointUrl: chosen.endpointUrl }
    if (opts.fallbackWorkers && opts.fallbackWorkers.length > 0) {
      const url = opts.fallbackWorkers[0]!
      return { nodeId: 'worker-fallback', endpointUrl: url }
    }
    return null
  }

  const resolveWorkerForRequest = async (
    user: UserRecord | null,
    excludeNodeId?: string,
  ): Promise<{ nodeId: string; endpointUrl: string; failoverFrom?: string } | null> => {
    if (!user) {
      const w = await pickAnyHealthyWorker(excludeNodeId)
      return w ? { ...w } : null
    }
    const resolved = await bus.resolveOrAssignWorker(user.id, {
      username: user.username,
      excludeNodeId,
    })
    if (resolved) {
      if (resolved.failoverFrom) totalFailovers++
      return {
        nodeId: resolved.route.nodeId,
        endpointUrl: resolved.route.endpointUrl,
        failoverFrom: resolved.failoverFrom,
      }
    }
    return pickAnyHealthyWorker(excludeNodeId)
  }

  const proxyHttpOnce = (
    req: IncomingMessage,
    res: ServerResponse,
    targetBase: string,
    extraHeaders: Record<string, string>,
    bodyBuf: Buffer,
    metaHeaders: Record<string, string>,
  ): Promise<{ ok: boolean; networkError?: boolean; statusCode?: number }> => {
    return new Promise((resolve) => {
      const target = new URL(req.url ?? '/', targetBase)
      // CRITICAL: Strip ALL client-supplied `x-dsh-*` headers before attaching Gateway-signed headers!
      const headers: http.OutgoingHttpHeaders = {
        ...stripClientInternalHeaders(req.headers),
        ...extraHeaders,
      }
      // Preserve external Host header so DSH's trustedHosts validation sees the public domain
      if (req.headers.host) headers['x-forwarded-host'] = req.headers.host
      if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https'
      if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length)

      const proxyReq = http.request(
        {
          hostname: target.hostname,
          port: target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80,
          path: target.pathname + target.search,
          method: req.method,
          headers,
          timeout: 120_000,
        },
        (proxyRes) => {
          const status = proxyRes.statusCode ?? 502
          if (status === 502 || status === 503) {
            proxyRes.resume()
            resolve({ ok: false, networkError: true, statusCode: status })
            return
          }
          const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers, ...metaHeaders }
          res.writeHead(status, proxyRes.statusMessage, outHeaders)
          proxyRes.pipe(res)
          proxyRes.once('end', () => resolve({ ok: true, statusCode: status }))
        },
      )

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error('Upstream worker timeout'))
      })
      proxyReq.on('error', (err) => {
        logWarn('gateway', `Upstream HTTP proxy error (${targetBase}${target.pathname})`, err)
        resolve({ ok: false, networkError: true })
      })

      if (bodyBuf.length > 0) proxyReq.write(bodyBuf)
      proxyReq.end()
    })
  }

  const readRequestBody = (req: IncomingMessage): Promise<Buffer> => {
    if (req.method === 'GET' || req.method === 'HEAD') return Promise.resolve(Buffer.alloc(0))
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  const proxyUpgradeOnce = (
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    targetBase: string,
    extraHeaders: Record<string, string>,
  ): Promise<boolean> => {
    return new Promise((resolve) => {
      const target = new URL(req.url ?? '/', targetBase)
      const port = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80
      const upstream = net.connect({ host: target.hostname, port })

      let settled = false
      const fail = () => {
        if (settled) return
        settled = true
        upstream.destroy()
        resolve(false)
      }

      upstream.once('error', fail)
      upstream.setTimeout(10_000, fail)

      upstream.once('connect', () => {
        upstream.setTimeout(0)
        settled = true
        upstream.off('error', fail)

        // Rebuild exact HTTP/1.1 Upgrade request with stripped external `x-dsh-*` + Gateway-signed identity headers
        const mergedHeaders: Record<string, string | string[]> = {
          ...stripClientInternalHeaders(req.headers),
          ...extraHeaders,
        }
        let rawReq = `${req.method ?? 'GET'} ${target.pathname}${target.search} HTTP/1.1\r\n`
        for (const [k, v] of Object.entries(mergedHeaders)) {
          if (Array.isArray(v)) {
            for (const item of v) rawReq += `${k}: ${item}\r\n`
          } else {
            rawReq += `${k}: ${v}\r\n`
          }
        }
        rawReq += '\r\n'
        upstream.write(rawReq)
        if (head.length > 0) upstream.write(head)

        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)

        const teardown = () => {
          if (!upstream.destroyed) upstream.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        upstream.once('error', teardown)
        upstream.once('close', teardown)
        clientSocket.once('error', teardown)
        clientSocket.once('close', teardown)

        resolve(true)
      })
    })
  }

  const server = http.createServer((req, res) => {
    totalRequests++
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname

        if (pathname === '/health' || pathname === '/api/dsh-server/health') {
          const workers = await bus.listLiveNodes('worker')
          const sandboxes = await bus.listLiveNodes('sandbox')
          sendJson(res, 200, {
            ok: true,
            architecture: 'dsh-server-v2-distributed',
            nodeId: opts.nodeId,
            nodeRole: 'gateway',
            status: nodeStatus,
            activeWsConnections: allSockets.size,
            connectedUsers: socketsByUser.size,
            totalRequests,
            totalFailovers,
            onlineWorkers: workers.filter((w) => w.status === 'online').length,
            totalWorkers: workers.length,
            onlineSandboxes: sandboxes.filter((s) => s.status === 'online').length,
            uptimeSec: Math.round(process.uptime()),
          })
          return
        }

        if (pathname.startsWith('/internal/')) {
          if (!verifyServiceAuthHeaders(req.headers)) {
            sendJson(res, 401, { error: 'Unauthorized internal gateway call' })
            return
          }
          if (pathname === '/internal/status') {
            sendJson(res, 200, {
              nodeId: opts.nodeId,
              status: nodeStatus,
              activeWs: allSockets.size,
              connectedUsers: socketsByUser.size,
              totalRequests,
              totalFailovers,
            })
            return
          }
          sendJson(res, 404, { error: 'Not found' })
          return
        }

        // Optional direct pass-through to Control Plane if `/ops` or `/api/ops` hits Gateway
        if (opts.controlPlaneUrl && (pathname === '/ops' || pathname.startsWith('/ops/') || pathname.startsWith('/api/ops/'))) {
          const bodyBuf = await readRequestBody(req)
          const r = await proxyHttpOnce(req, res, opts.controlPlaneUrl, {}, bodyBuf, {
            'x-dsh-gateway-node': opts.nodeId,
          })
          if (!r.ok && !res.headersSent) {
            sendJson(res, 503, { error: 'Control Plane unavailable' })
          }
          return
        }

        if (pathname === '/admin' || pathname === '/admin/') {
          res.writeHead(302, { location: '/ops' })
          res.end()
          return
        }

        // Authenticate user cookie/token at Gateway boundary
        const token = extractSessionToken(req, url)
        let user: UserRecord | null = null
        let authSessionId: string | undefined
        let tokenHash: string | undefined
        if (token) {
          const verified = await store.verifyAuthToken(token)
          if (verified && verified.user.status === 'active') {
            user = verified.user
            authSessionId = verified.sessionId
            tokenHash = sha256Hex(token)
          }
        }

        const extraHeaders: Record<string, string> = user
          ? buildInternalUserHeaders({
              userId: user.id,
              username: user.username,
              role: user.role,
              sessionId: authSessionId,
              sessionTokenHash: tokenHash,
            })
          : {}

        const bodyBuf = await readRequestBody(req)
        let target = await resolveWorkerForRequest(user)
        if (!target) {
          sendJson(res, 503, { error: '当前没有可用的 Worker 节点，请在 /ops 控制面板检查集群状态' })
          return
        }

        let attempt = await proxyHttpOnce(req, res, target.endpointUrl, extraHeaders, bodyBuf, {
          'x-dsh-gateway-node': opts.nodeId,
          'x-dsh-routed-worker': target.nodeId,
          ...(target.failoverFrom ? { 'x-dsh-failover-from': target.failoverFrom } : {}),
        })

        // Automatic live failover: if the sticky Worker died mid-flight, CAS-switch to another healthy Worker!
        if (!attempt.ok && attempt.networkError && !res.headersSent) {
          const failedId = target.nodeId
          const retryTarget = await resolveWorkerForRequest(user, failedId)
          if (retryTarget && retryTarget.nodeId !== failedId) {
            totalFailovers++
            attempt = await proxyHttpOnce(req, res, retryTarget.endpointUrl, extraHeaders, bodyBuf, {
              'x-dsh-gateway-node': opts.nodeId,
              'x-dsh-routed-worker': retryTarget.nodeId,
              'x-dsh-failover-from': failedId,
            })
          }
        }

        // Immediately evict local Gateway authCache on logout or password change
        if (attempt.ok) {
          if (tokenHash && (pathname === '/logout' || pathname === '/api/dsh-server/auth/logout')) {
            store.invalidateAuthTokenHash(tokenHash)
          } else if (pathname === '/api/dsh-server/account/password') {
            store.invalidateAuthCache()
          }
        }

        if (!attempt.ok && !res.headersSent) {
          sendJson(res, 502, { error: 'Worker 节点暂时不可达，正在自动切换健康节点，请重试' })
        }
      } catch (err) {
        logWarn('gateway', 'Unhandled HTTP request error', err)
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
        }
      }
    })()
  })

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const token = extractSessionToken(req, url)
        if (!token) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nunauthorized')
          return
        }
        const verified = await store.verifyAuthToken(token)
        if (!verified || verified.user.status !== 'active') {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nunauthorized')
          return
        }
        const user = verified.user
        const tokenHash = sha256Hex(token)

        // Global & per-user WS admission guard
        if (allSockets.size >= maxWsConnections && user.role !== 'admin') {
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nglobal ws limit')
          return
        }
        const userSockCount = socketsByUser.get(user.id)?.size ?? 0
        if (userSockCount >= maxWsPerUser && user.role !== 'admin') {
          socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\nper-user ws limit')
          return
        }

        const extraHeaders = buildInternalUserHeaders({
          userId: user.id,
          username: user.username,
          role: user.role,
          sessionId: verified.sessionId,
          sessionTokenHash: tokenHash,
        })

        let target = await resolveWorkerForRequest(user)
        if (!target) {
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nno healthy worker')
          return
        }

        let connected = await proxyUpgradeOnce(req, socket, head, target.endpointUrl, extraHeaders)
        if (!connected && !socket.destroyed) {
          const failedId = target.nodeId
          const retryTarget = await resolveWorkerForRequest(user, failedId)
          if (retryTarget && retryTarget.nodeId !== failedId) {
            totalFailovers++
            connected = await proxyUpgradeOnce(req, socket, head, retryTarget.endpointUrl, extraHeaders)
          }
        }

        if (connected) {
          trackSocket(user.id, socket)
        } else if (!socket.destroyed) {
          socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nworker unreachable')
        }
      } catch (err) {
        logWarn('gateway', 'Unhandled WS upgrade error', err)
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\ninternal error')
        }
      }
    })()
  })

  bus.onControl((ev) => {
    if (ev.type === 'kick_user') {
      closeUserSockets(ev.userId)
      store.invalidateAuthCache()
      void bus
        .deleteUserRoute(ev.userId)
        .catch((err) => logWarn('gateway', `Failed deleting route on kick_user=${ev.userId}`, err))
    } else if (ev.type === 'reroute_user') {
      closeUserSockets(ev.userId)
      void bus
        .deleteUserRoute(ev.userId)
        .catch((err) => logWarn('gateway', `Failed deleting route on reroute_user=${ev.userId}`, err))
    } else if (ev.type === 'revoke_token') {
      if (ev.tokenHash) {
        store.invalidateAuthTokenHash(ev.tokenHash)
      } else {
        store.invalidateAuthCache()
      }
    } else if (ev.type === 'drain_node' && ev.nodeId === opts.nodeId) {
      nodeStatus = 'draining'
    } else if (ev.type === 'resume_node' && ev.nodeId === opts.nodeId) {
      nodeStatus = 'online'
    }
  })

  const reporter = new ClusterNodeReporter({
    nodeId: opts.nodeId,
    nodeRole: 'gateway',
    endpointUrl: opts.advertiseUrl,
    tenancyMode: 'multi',
    tier: 'shared',
    dataDir: process.env.DSH_HOME ?? '/tmp',
    bus,
    pool,
    getStatus: () => nodeStatus,
    getLiveCounts: () => ({
      activeUsers: socketsByUser.size,
      activeWs: allSockets.size,
      metadata: {
        totalRequests,
        totalFailovers,
        maxWsConnections,
        maxWsPerUser,
      },
    }),
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })
  await reporter.start()

  const close = async () => {
    nodeStatus = 'draining'
    for (const s of [...allSockets]) s.destroy()
    await reporter.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await bus.close()
    await pool.end()
  }

  return { server, close, bus, pool, closeUserSockets, getWsCount: () => allSockets.size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.GATEWAY_PORT ?? process.env.PORT ?? 3080)
  const host = process.env.GATEWAY_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `gateway-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${nodeId}:${port}`
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'

  const inst = await startGatewayServer({
    nodeId,
    host,
    port,
    advertiseUrl,
    databaseUrl,
    redisUrl,
    controlPlaneUrl: process.env.CONTROL_PLANE_URL,
  })
  console.log(`[dsh-gateway] ${nodeId} listening on ${host}:${port} (redis=${redisUrl})`)

  const shutdown = async () => {
    console.log(`[dsh-gateway] ${nodeId} shutting down...`)
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
