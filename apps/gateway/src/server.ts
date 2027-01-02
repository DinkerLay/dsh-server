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

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const rawVal = part.slice(idx + 1).trim()
    try {
      out[k] = decodeURIComponent(rawVal)
    } catch {
      out[k] = rawVal
    }
  }
  return out
}

/**
 * Strictly validate an HTTP/1.1 origin-form request target (`req.url`).
 * Rejects protocol-relative (`//host/path`), absolute-form (`http://...`),
 * backslashes (`/\host`), and CR/LF control characters so clients can NEVER
 * hijack upstream target host/port (SSRF / TCP tunnel / internal header leak).
 */
function parseOriginFormRequestTarget(rawUrl: string | undefined): { url: URL; originPath: string } | null {
  const raw = rawUrl ?? '/'
  if (!raw.startsWith('/') || raw.startsWith('//')) return null
  if (/[\r\n\0\\]/.test(raw)) return null
  try {
    const parsed = new URL(raw, 'http://dsh-gateway.internal')
    if (parsed.origin !== 'http://dsh-gateway.internal') return null
    return { url: parsed, originPath: `${parsed.pathname}${parsed.search}` }
  } catch {
    return null
  }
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
  maxBodyBytes?: number
  loginBurstLimit?: number
  loginGlobalBurstLimit?: number
  loginBurstWindowMs?: number
  overloadElP99Ms?: number
  overloadMemPct?: number
  overloadContainerMemPct?: number
  overloadCpuPct?: number
  upstreamIdleTimeoutMs?: number
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const SMALL_FAILOVER_BUFFER_BYTES = 1024 * 1024 // 1 MiB max buffer for pre-connect failover; larger bodies stream directly
const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'])
const LOAD_SHED_MUTATING_PATHS = new Set([
  '/api/session/create',
  '/api/session/prompt',
  '/api/session/sendMessage',
  '/api/subagents/prompt',
])
const LOGIN_RATE_LIMITED_PATHS = new Set(['/api/dsh-server/auth/login', '/api/dsh-server/auth/register'])

function parseFiniteBound(raw: unknown, fallback: number, min = 1): number {
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? n : fallback
}

function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname
}

function extractClientIp(req: IncomingMessage): string {
  const realIp = req.headers['x-real-ip']
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim()
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0]?.trim()
    if (first) return first
  }
  return req.socket.remoteAddress ?? 'unknown'
}

class PayloadTooLargeError extends Error {
  readonly code = 'PAYLOAD_TOO_LARGE'
  constructor(maxBytes: number) {
    super(`Request body exceeds Gateway limit (${maxBytes} bytes)`)
  }
}

/**
 * Stateless Layer-1 Access & Dynamic Sticky Routing Gateway.
 *
 * Responsibilities:
 * 1. Unified Cookie/Bearer authentication against PostgreSQL + HMAC internal trust headers
 * 2. Redis dynamic sticky routing (`userId -> Worker Node`) with atomic CAS failover
 * 3. Bounded body limits (`413`), O(1)-RAM request streaming, and strictly safe retry policy
 * 4. Per-IP + global login/register burst protection (`429 Retry-After: 2`) and global Worker overload load shedding (`503 Retry-After: 5`)
 * 5. Zero-overhead raw TCP Upgrade tunneling for `/api/remote.mux` WebSockets
 * 6. Global WS connection governance & instant cross-node kick/reroute/revoke via Redis Pub/Sub
 */
export async function startGatewayServer(opts: GatewayServerOptions) {
  // Fail fast in production if internal HMAC secret is unconfigured
  getInternalSecret()

  const pool = createPgPool({ connectionString: opts.databaseUrl, max: 16 })
  const store = new DshServerStore(pool, process.env.DSH_USERS_ROOT ?? '/var/lib/dsh-server/users')
  const bus = new RedisClusterBus(opts.redisUrl)
  const upstreamIdleTimeoutMs = Math.floor(parseFiniteBound(opts.upstreamIdleTimeoutMs, 25_000, 100))
  const upstreamAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    timeout: upstreamIdleTimeoutMs,
    maxSockets: 512,
    maxFreeSockets: 64,
    scheduling: 'lifo',
  })

  const maxWsConnections = Math.floor(
    parseFiniteBound(opts.maxWsConnections ?? process.env.DSH_GLOBAL_MAX_WS_CONNECTIONS, 1500, 1),
  )
  const maxWsPerUser = Math.floor(
    parseFiniteBound(opts.maxWsPerUser ?? process.env.DSH_MAX_WS_PER_USER, 20, 1),
  )
  const maxBodyBytes = Math.floor(
    parseFiniteBound(opts.maxBodyBytes ?? process.env.DSH_GATEWAY_MAX_BODY_BYTES, 32 * 1024 * 1024, 1024),
  )
  const loginBurstLimit = Math.floor(
    parseFiniteBound(opts.loginBurstLimit ?? process.env.DSH_GATEWAY_LOGIN_BURST_PER_5S, 10, 1),
  )
  const loginGlobalBurstLimit = Math.floor(
    parseFiniteBound(
      opts.loginGlobalBurstLimit ?? process.env.DSH_GATEWAY_LOGIN_GLOBAL_BURST_PER_5S,
      Math.max(loginBurstLimit * 4, 60),
      loginBurstLimit,
    ),
  )
  const loginBurstWindowMs = Math.floor(parseFiniteBound(opts.loginBurstWindowMs, 5_000, 1_000))
  const overloadElP99Ms = parseFiniteBound(opts.overloadElP99Ms ?? process.env.DSH_GATEWAY_OVERLOAD_EL_P99_MS, 250, 1)
  const overloadMemPct = parseFiniteBound(opts.overloadMemPct ?? process.env.DSH_GATEWAY_OVERLOAD_MEM_PCT, 92, 1)
  const overloadContainerMemPct = parseFiniteBound(
    opts.overloadContainerMemPct ?? process.env.DSH_GATEWAY_OVERLOAD_CONTAINER_MEM_PCT,
    88,
    1,
  )
  const overloadCpuPct = parseFiniteBound(opts.overloadCpuPct ?? process.env.DSH_GATEWAY_OVERLOAD_CPU_PCT, 95, 1)

  let nodeStatus: ClusterNodeStatus = 'online'
  let totalRequests = 0
  let totalFailovers = 0
  let totalLoadShed = 0
  let totalLoginRateLimited = 0
  const recentLoginTimestamps: number[] = []
  const loginTimestampsByIp = new Map<string, number[]>()
  let loginCheckCount = 0
  let cachedWorkerOverload: { checkedAt: number; overloaded: boolean } = { checkedAt: 0, overloaded: false }

  const admitLoginBurst = (clientIp: string): boolean => {
    const now = Date.now()
    const cutoff = now - loginBurstWindowMs
    while (recentLoginTimestamps.length > 0 && recentLoginTimestamps[0]! < cutoff) {
      recentLoginTimestamps.shift()
    }
    let ipBucket = loginTimestampsByIp.get(clientIp)
    if (ipBucket) {
      while (ipBucket.length > 0 && ipBucket[0]! < cutoff) {
        ipBucket.shift()
      }
      if (ipBucket.length === 0) {
        loginTimestampsByIp.delete(clientIp)
        ipBucket = undefined
      }
    }
    if (++loginCheckCount % 100 === 0 || loginTimestampsByIp.size > 1024) {
      for (const [ip, arr] of loginTimestampsByIp.entries()) {
        while (arr.length > 0 && arr[0]! < cutoff) arr.shift()
        if (arr.length === 0) loginTimestampsByIp.delete(ip)
      }
    }
    if ((ipBucket?.length ?? 0) >= loginBurstLimit || recentLoginTimestamps.length >= loginGlobalBurstLimit) {
      totalLoginRateLimited++
      return false
    }
    if (!ipBucket) {
      ipBucket = []
      loginTimestampsByIp.set(clientIp, ipBucket)
    }
    ipBucket.push(now)
    recentLoginTimestamps.push(now)
    return true
  }

  const isClusterOverloaded = async (): Promise<boolean> => {
    const now = Date.now()
    if (now - cachedWorkerOverload.checkedAt < 1_000) {
      return cachedWorkerOverload.overloaded
    }
    try {
      const workers = await bus.listLiveNodes('worker')
      const onlineShared = workers.filter((w) => w.status === 'online' && w.tier === 'shared')
      const overloaded =
        onlineShared.length > 0 &&
        onlineShared.every((w) => {
          const containerMemPct =
            typeof w.containerMemLimitMb === 'number' && w.containerMemLimitMb > 0
              ? ((w.containerMemUsedMb ?? w.nodeRssMb) / w.containerMemLimitMb) * 100
              : 0
          return (
            w.eventLoopP99Ms >= overloadElP99Ms ||
            w.memPct >= overloadMemPct ||
            containerMemPct >= overloadContainerMemPct ||
            (w.cpuPct >= overloadCpuPct && w.eventLoopP99Ms >= 100)
          )
        })
      cachedWorkerOverload = { checkedAt: now, overloaded }
      return overloaded
    } catch (err) {
      logWarn('gateway', 'isClusterOverloaded probe failed; failing open', err)
      return false
    }
  }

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

  type ProxyAttemptResult = {
    ok: boolean
    retryable?: boolean
    preConnectError?: boolean
    rejectBeforeExec?: boolean
    rejectCode?: string
    retryAfterHeader?: string
    staleReusedSocket?: boolean
    statusCode?: number
    payloadTooLarge?: boolean
  }

  const proxyHttpOnce = (
    req: IncomingMessage,
    res: ServerResponse,
    targetBase: string,
    extraHeaders: Record<string, string>,
    bodyBuf: Buffer | null,
    metaHeaders: Record<string, string>,
    isIdempotent: boolean,
    allowFailoverRetry = true,
  ): Promise<ProxyAttemptResult> => {
    return new Promise((resolve) => {
      const parsedReq = parseOriginFormRequestTarget(req.url)
      if (!parsedReq) {
        if (!res.headersSent) sendJson(res, 400, { error: 'Invalid request target' })
        resolve({ ok: true, statusCode: 400 })
        return
      }
      const upstreamBase = new URL(targetBase)
      // CRITICAL: Strip ALL client-supplied `x-dsh-*` headers before attaching Gateway-signed headers,
      // and strip hop-by-hop `connection`/`keep-alive` headers so client `Connection: close` never tears down pooled upstream sockets!
      const headers: http.OutgoingHttpHeaders = {
        ...stripClientInternalHeaders(req.headers),
        ...extraHeaders,
      }
      delete headers.connection
      delete headers['keep-alive']
      delete headers['proxy-connection']
      if (req.headers.host) headers['x-forwarded-host'] = req.headers.host
      if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https'
      if (bodyBuf !== null) {
        delete headers['transfer-encoding']
        if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length)
      }

      let settled = false
      let socketConnected = false
      let overflowed = false
      let responseStarted = false
      if (res.destroyed || res.closed || res.writableEnded) {
        resolve({ ok: false })
        return
      }

      let activeProxyRes: http.IncomingMessage | null = null
      let activeStatus: number | undefined
      let onClientClose: (() => void) | undefined
      const finish = (result: ProxyAttemptResult) => {
        if (settled) return
        settled = true
        if (onClientClose) res.off('close', onClientClose)
        resolve(result)
      }

      const proxyReq = http.request(
        {
          agent: upstreamAgent,
          hostname: upstreamBase.hostname,
          port: upstreamBase.port ? Number(upstreamBase.port) : upstreamBase.protocol === 'https:' ? 443 : 80,
          path: parsedReq.originPath,
          method: req.method,
          headers,
          timeout: 120_000,
        },
        (proxyRes) => {
          responseStarted = true
          activeProxyRes = proxyRes
          const status = proxyRes.statusCode ?? 502
          activeStatus = status
          if (res.destroyed || res.closed || res.writableEnded) {
            proxyRes.destroy()
            proxyReq.destroy()
            finish({ ok: false, statusCode: status })
            return
          }
          const rejectBeforeExec =
            status === 503 && String(proxyRes.headers['x-dsh-reject-before-exec'] ?? '') === '1'
          const rejectCodeRaw = proxyRes.headers['x-dsh-reject-code']
          const rejectCode = Array.isArray(rejectCodeRaw) ? rejectCodeRaw[0] : rejectCodeRaw
          const retryAfterRaw = proxyRes.headers['retry-after']
          const retryAfterHeader = Array.isArray(retryAfterRaw) ? retryAfterRaw[0] : retryAfterRaw
          // Transparently retry on another Worker when:
          //  - Idempotent methods receive upstream 502/503, OR
          //  - Worker explicitly rejected BEFORE executing/booting a brand-new UserHost (`x-dsh-reject-before-exec: 1`,
          //    e.g. WORKER_MEMORY_PRESSURE / WORKER_DRAINING) AND the request body was buffered (zero side effects!).
          if (
            allowFailoverRetry &&
            ((isIdempotent && (status === 502 || status === 503)) || (rejectBeforeExec && bodyBuf !== null))
          ) {
            proxyRes.resume()
            finish({
              ok: false,
              retryable: true,
              rejectBeforeExec,
              rejectCode,
              retryAfterHeader,
              statusCode: status,
            })
            return
          }
          const contentType = String(proxyRes.headers['content-type'] ?? '').toLowerCase()
          const isSse = contentType.includes('text/event-stream')
          if (isSse) {
            // Honor `server.timeout = 0` for long-horizon proxied SSE streams instead of cutting off at 120s (R8-P1-1)
            proxyReq.setTimeout(0)
            proxyRes.socket?.setTimeout(0)
          }
          const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers, ...metaHeaders }
          delete outHeaders.connection
          delete outHeaders['keep-alive']
          delete outHeaders['x-dsh-reject-before-exec']
          delete outHeaders['x-dsh-reject-code']
          res.writeHead(status, proxyRes.statusMessage, outHeaders)
          if (isSse && res.socket && typeof res.flushHeaders === 'function') {
            res.flushHeaders()
          }
          proxyRes.pipe(res)
          proxyRes.once('end', () => finish({ ok: status < 500, statusCode: status }))
          proxyRes.once('error', (err) => {
            logWarn('gateway', `Upstream response stream error (${targetBase}${parsedReq.url.pathname})`, err)
            // Destroy downstream response instead of res.end() so clients see truncation, never clean EOF (R8-P1-1)
            if (!res.destroyed && !res.writableEnded) res.destroy()
            finish({ ok: false, statusCode: status })
          })
          proxyRes.once('close', () => {
            if (!settled && !proxyRes.complete) {
              logWarn('gateway', `Upstream response stream closed prematurely (${targetBase}${parsedReq.url.pathname})`)
              if (!res.destroyed && !res.writableEnded) res.destroy()
              finish({ ok: false, statusCode: status })
            }
          })
        },
      )

      onClientClose = () => {
        if (settled || res.writableFinished) return
        // Downstream client disconnected mid-stream: tear down upstream Worker stream & settle promise (R8-P1-1)
        activeProxyRes?.destroy()
        proxyReq.destroy()
        finish({ ok: false, statusCode: activeStatus })
      }
      res.once('close', onClientClose)

      proxyReq.on('socket', (sock) => {
        if (!sock.connecting) {
          socketConnected = true
        } else {
          sock.once('connect', () => {
            socketConnected = true
          })
        }
      })

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error('Upstream worker timeout'))
      })
      proxyReq.on('error', (err) => {
        if (overflowed) {
          finish({ ok: false, payloadTooLarge: true })
          return
        }
        if (responseStarted && !res.destroyed && !res.writableEnded) {
          res.destroy()
        }
        const code = (err as NodeJS.ErrnoException).code ?? ''
        const preConnectError = !socketConnected && PRE_CONNECT_ERROR_CODES.has(code)
        // RFC 9112 / Keep-Alive FIN-in-flight race: a reused pooled socket closed by upstream idle timeout
        // before processing the request produces ECONNRESET/EPIPE with zero response bytes received.
        const staleReusedSocket =
          Boolean(proxyReq.reusedSocket) &&
          !responseStarted &&
          (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_SOCKET_CLOSED')
        logWarn(
          'gateway',
          `Upstream HTTP proxy error (${targetBase}${parsedReq.url.pathname}, preConnect=${preConnectError}, staleReused=${staleReusedSocket})`,
          err,
        )
        finish({
          ok: false,
          retryable: !responseStarted && (isIdempotent || preConnectError),
          preConnectError,
          staleReusedSocket,
        })
      })

      if (bodyBuf !== null) {
        if (bodyBuf.length > 0) proxyReq.write(bodyBuf)
        proxyReq.end()
      } else {
        // Direct O(1)-RAM streaming for large / chunked bodies with live byte-limit guard
        let received = 0
        req.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > maxBodyBytes) {
            overflowed = true
            proxyReq.destroy(new PayloadTooLargeError(maxBodyBytes))
            if (!res.headersSent) {
              sendJson(res, 413, { error: `Request body exceeds Gateway limit (${maxBodyBytes} bytes)` })
            }
            req.resume()
            finish({ ok: false, payloadTooLarge: true })
            return
          }
          if (!proxyReq.write(chunk)) {
            req.pause()
            proxyReq.once('drain', () => req.resume())
          }
        })
        req.on('end', () => {
          if (!overflowed) proxyReq.end()
        })
        req.on('error', (err) => {
          proxyReq.destroy(err)
          finish({ ok: false })
        })
      }
    })
  }

  const readBoundedBody = (req: IncomingMessage, limitBytes: number): Promise<Buffer> => {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (c: Buffer) => {
        total += c.length
        if (total > limitBytes) {
          req.resume()
          reject(new PayloadTooLargeError(limitBytes))
          return
        }
        chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  const prepareRequestBody = async (req: IncomingMessage, isIdempotent: boolean): Promise<Buffer | null> => {
    if (isIdempotent) return Buffer.alloc(0)
    const rawLen = req.headers['content-length']
    if (rawLen !== undefined) {
      const parsedLen = Number(rawLen)
      if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) {
        req.resume()
        throw new PayloadTooLargeError(maxBodyBytes)
      }
      // Small fixed-size mutating requests (<= 1 MiB) are buffered ONLY to enable safe pre-connect failover
      // if the sticky Worker container refuses TCP (ECONNREFUSED) before any bytes are sent.
      if (Number.isFinite(parsedLen) && parsedLen <= Math.min(SMALL_FAILOVER_BUFFER_BYTES, maxBodyBytes)) {
        return readBoundedBody(req, Math.min(SMALL_FAILOVER_BUFFER_BYTES, maxBodyBytes))
      }
    }
    // Large uploads & chunked streams stream directly (`null` signals streaming mode, zero full-body buffering)
    return null
  }

  type UpgradeAttemptResult = {
    connected: boolean
    responseWritten?: boolean
    preConnectError?: boolean
    rejectBeforeExec?: boolean
    rejectCode?: string
    retryAfterHeader?: string
  }

  const proxyUpgradeOnce = (
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    targetBase: string,
    extraHeaders: Record<string, string>,
    allowPreExecRetry = true,
  ): Promise<UpgradeAttemptResult> => {
    return new Promise((resolve) => {
      const parsedReq = parseOriginFormRequestTarget(req.url)
      if (!parsedReq) {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\ninvalid request target')
        }
        resolve({ connected: false })
        return
      }
      const upstreamBase = new URL(targetBase)
      const port = upstreamBase.port ? Number(upstreamBase.port) : upstreamBase.protocol === 'https:' ? 443 : 80
      const upstream = net.connect({ host: upstreamBase.hostname, port })

      let settled = false
      let socketConnected = false
      const finish = (res: UpgradeAttemptResult) => {
        if (settled) return
        settled = true
        resolve(res)
      }

      const failBeforeConnect = () => {
        upstream.destroy()
        finish({ connected: false, preConnectError: !socketConnected })
      }

      upstream.once('error', failBeforeConnect)
      upstream.setTimeout(10_000, failBeforeConnect)

      upstream.once('connect', () => {
        socketConnected = true
        upstream.off('error', failBeforeConnect)
        upstream.off('timeout', failBeforeConnect)

        // Rebuild exact HTTP/1.1 Upgrade request with stripped external `x-dsh-*` + Gateway-signed identity headers
        const mergedHeaders: Record<string, string | string[]> = {
          ...stripClientInternalHeaders(req.headers),
          ...extraHeaders,
        }
        let rawReq = `${req.method ?? 'GET'} ${parsedReq.originPath} HTTP/1.1\r\n`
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

        // P1-2: Buffer ONLY the initial upstream HTTP response header block (<= 16 KiB) before piping
        // to clientSocket so `HTTP/1.1 503` + `X-DSH-Reject-Before-Exec: 1` (draining / memory-pressure
        // cold-boot guard) transparently CAS-fails over to a healthy sibling Worker without trapping WS!
        const MAX_HANDSHAKE_HEADER_BYTES = 16 * 1024
        const chunks: Buffer[] = []
        let bufferedBytes = 0

        const detachHandshakeListeners = () => {
          upstream.setTimeout(0)
          upstream.off('timeout', onHandshakeAbort)
          upstream.off('data', onHandshakeData)
          upstream.off('error', onHandshakeAbort)
          upstream.off('close', onHandshakeAbort)
          clientSocket.off('close', onClientClosedDuringHandshake)
          clientSocket.off('error', onClientClosedDuringHandshake)
        }

        const onClientClosedDuringHandshake = () => {
          detachHandshakeListeners()
          if (!upstream.destroyed) upstream.destroy()
          finish({ connected: false })
        }

        const onHandshakeAbort = () => {
          detachHandshakeListeners()
          let wrote = false
          if (bufferedBytes > 0 && !clientSocket.destroyed) {
            clientSocket.end(Buffer.concat(chunks))
            wrote = true
          }
          if (!upstream.destroyed) upstream.destroy()
          finish({ connected: false, responseWritten: wrote })
        }

        const onHandshakeData = (chunk: Buffer) => {
          chunks.push(chunk)
          bufferedBytes += chunk.length
          const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
          const headerEnd = combined.indexOf('\r\n\r\n')
          if (headerEnd === -1 && bufferedBytes < MAX_HANDSHAKE_HEADER_BYTES) return

          detachHandshakeListeners()
          const headerBuf = headerEnd >= 0 ? combined.subarray(0, headerEnd) : combined
          const remainder = headerEnd >= 0 ? combined.subarray(headerEnd + 4) : Buffer.alloc(0)
          const headerText = headerBuf.toString('latin1')
          const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(headerText)
          const statusCode = statusMatch ? Number(statusMatch[1]) : 0
          const isRejectBeforeExec =
            statusCode === 503 && /^x-dsh-reject-before-exec:\s*1\s*$/im.test(headerText)
          const retryAfterMatch = /^retry-after:\s*([^\r\n]+)/im.exec(headerText)
          const retryAfterHeader = retryAfterMatch?.[1]?.trim()
          const rejectCodeMatch = /^x-dsh-reject-code:\s*([^\r\n]+)/im.exec(headerText)
          const rejectCode = rejectCodeMatch?.[1]?.trim()

          if (allowPreExecRetry && isRejectBeforeExec) {
            if (!upstream.destroyed) upstream.destroy()
            finish({
              connected: false,
              responseWritten: false,
              rejectBeforeExec: true,
              rejectCode,
              retryAfterHeader,
            })
            return
          }

          if (!clientSocket.destroyed) {
            // Strip internal x-dsh-reject-* headers before sending to external clients (P2-4)
            if (headerEnd >= 0 && /^x-dsh-reject-(?:before-exec|code):/im.test(headerText)) {
              const filteredLines = headerText
                .split('\r\n')
                .filter((line) => !/^x-dsh-reject-(?:before-exec|code):/i.test(line))
              clientSocket.write(`${filteredLines.join('\r\n')}\r\n\r\n`, 'latin1')
              if (remainder.length > 0) clientSocket.write(remainder)
            } else {
              clientSocket.write(combined)
            }
          }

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

          finish({ connected: statusCode === 101 || statusCode === 0, responseWritten: true })
        }

        upstream.on('data', onHandshakeData)
        upstream.once('error', onHandshakeAbort)
        upstream.once('close', onHandshakeAbort)
        upstream.setTimeout(10_000, onHandshakeAbort)
        clientSocket.once('close', onClientClosedDuringHandshake)
        clientSocket.once('error', onClientClosedDuringHandshake)
      })
    })
  }

  const server = http.createServer((req, res) => {
    totalRequests++
    void (async () => {
      try {
        const parsedReq = parseOriginFormRequestTarget(req.url)
        if (!parsedReq) {
          sendJson(res, 400, { error: 'Invalid request target' })
          return
        }
        const url = parsedReq.url
        const pathname = url.pathname
        const method = (req.method ?? 'GET').toUpperCase()
        const isIdempotent = IDEMPOTENT_METHODS.has(method)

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
            totalLoadShed,
            totalLoginRateLimited,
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
              totalLoadShed,
              totalLoginRateLimited,
            })
            return
          }
          sendJson(res, 404, { error: 'Not found' })
          return
        }

        // Optional direct pass-through to Control Plane if `/ops` or `/api/ops` hits Gateway
        if (opts.controlPlaneUrl && (pathname === '/ops' || pathname.startsWith('/ops/') || pathname.startsWith('/api/ops/'))) {
          const bodyBuf = await prepareRequestBody(req, isIdempotent)
          let r = await proxyHttpOnce(
            req,
            res,
            opts.controlPlaneUrl,
            {},
            bodyBuf,
            { 'x-dsh-gateway-node': opts.nodeId },
            isIdempotent,
            false,
          )
          if (!r.ok && isIdempotent && r.staleReusedSocket && bodyBuf !== null && !res.headersSent) {
            r = await proxyHttpOnce(
              req,
              res,
              opts.controlPlaneUrl,
              {},
              bodyBuf,
              { 'x-dsh-gateway-node': opts.nodeId },
              isIdempotent,
              false,
            )
          }
          if (!r.ok && !r.payloadTooLarge && !res.headersSent && !res.destroyed && !res.closed) {
            sendJson(res, 503, { error: 'Control Plane unavailable' })
          }
          return
        }

        if (pathname === '/admin' || pathname === '/admin/') {
          res.writeHead(302, { location: '/ops' })
          res.end()
          return
        }

        // Protect CPU-heavy scrypt login/register storms at Gateway edge (`429 Retry-After: 2`, per-IP + global cap)
        const normalizedPath = normalizePathname(pathname)
        if (method === 'POST' && LOGIN_RATE_LIMITED_PATHS.has(normalizedPath)) {
          if (!admitLoginBurst(extractClientIp(req))) {
            sendJson(
              res,
              429,
              {
                error: 'Too many concurrent login requests, please retry shortly',
                code: 'GATEWAY_LOGIN_RATE_LIMITED',
              },
              { 'retry-after': '2' },
            )
            return
          }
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

        // Global overload load shedding (INV-5): ONLY shed non-admin session mutations when ALL
        // online shared Workers are saturated; NEVER block /health, /ops, /logout, or admins!
        if (method === 'POST' && LOAD_SHED_MUTATING_PATHS.has(normalizedPath) && user && user.role !== 'admin') {
          if (await isClusterOverloaded()) {
            totalLoadShed++
            sendJson(
              res,
              503,
              {
                error: 'Cluster workers are currently at capacity; please retry shortly',
                code: 'CLUSTER_OVERLOADED',
              },
              { 'retry-after': '5' },
            )
            return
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

        const bodyBuf = await prepareRequestBody(req, isIdempotent)
        let target = await resolveWorkerForRequest(user)
        if (!target) {
          sendJson(
            res,
            503,
            {
              error: '当前没有可用的 Worker 节点，请在 /ops 控制面板检查集群状态',
              code: 'NO_AVAILABLE_WORKER',
            },
            { 'retry-after': '5' },
          )
          return
        }

        let attempt = await proxyHttpOnce(
          req,
          res,
          target.endpointUrl,
          extraHeaders,
          bodyBuf,
          {
            'x-dsh-gateway-node': opts.nodeId,
            'x-dsh-routed-worker': target.nodeId,
            ...(target.failoverFrom ? { 'x-dsh-failover-from': target.failoverFrom } : {}),
          },
          isIdempotent,
        )

        // Same-node stale Keep-Alive FIN-in-flight recovery (P1-1):
        // - Idempotent (GET/HEAD/OPTIONS): retry ONCE on the same healthy Worker with a fresh socket
        //   before triggering sticky failover.
        // - Non-idempotent (POST/PUT/PATCH/DELETE): NEVER replay after writing bytes on a connected socket
        //   (RFC 9112; upstream idle FIN races are prevented by upstreamAgent 25s eviction << Worker 65s keepAliveTimeout).
        if (!attempt.ok && isIdempotent && attempt.staleReusedSocket && bodyBuf !== null && !res.headersSent) {
          attempt = await proxyHttpOnce(
            req,
            res,
            target.endpointUrl,
            extraHeaders,
            bodyBuf,
            {
              'x-dsh-gateway-node': opts.nodeId,
              'x-dsh-routed-worker': target.nodeId,
              ...(target.failoverFrom ? { 'x-dsh-failover-from': target.failoverFrom } : {}),
            },
            isIdempotent,
          )
        }

        // INV-H4 (Sub-100ms preConnect failover): if the pinned Worker refused TCP before connect
        // (e.g. OOM crash / container restart), immediately mark it locally suspect for 5s and drop
        // this user's local sticky route cache so this request AND concurrent peers fail over right away!
        if (!attempt.ok && attempt.preConnectError) {
          bus.markNodeSuspect(target.nodeId, 5_000)
          if (user) bus.invalidateStickyRouteCache(user.id)
        } else if (!attempt.ok && attempt.rejectBeforeExec && user) {
          bus.invalidateStickyRouteCache(user.id)
        }

        // Safe failover retry:
        // - Idempotent (GET/HEAD/OPTIONS): retry once on network error or upstream 502/503
        // - Non-idempotent (POST/PUT/PATCH/DELETE): retry ONLY if body was buffered AND either:
        //   (a) failed strictly pre-connect (zero bytes sent), OR
        //   (b) Worker rejected strictly pre-execution (`x-dsh-reject-before-exec: 1`, e.g. memory pressure / draining).
        const canRetry =
          !attempt.ok &&
          !attempt.payloadTooLarge &&
          !res.headersSent &&
          (isIdempotent
            ? Boolean(attempt.retryable)
            : bodyBuf !== null && Boolean(attempt.preConnectError || attempt.rejectBeforeExec))

        if (canRetry) {
          const failedId = target.nodeId
          const retryTarget = await resolveWorkerForRequest(user, failedId)
          if (retryTarget && retryTarget.nodeId !== failedId) {
            totalFailovers++
            attempt = await proxyHttpOnce(
              req,
              res,
              retryTarget.endpointUrl,
              extraHeaders,
              bodyBuf,
              {
                'x-dsh-gateway-node': opts.nodeId,
                'x-dsh-routed-worker': retryTarget.nodeId,
                'x-dsh-failover-from': failedId,
              },
              isIdempotent,
              false,
            )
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

        if (!attempt.ok && !attempt.payloadTooLarge && !res.headersSent && !res.destroyed && !res.closed) {
          if (attempt.rejectBeforeExec) {
            const code = attempt.rejectCode || 'WORKER_MEMORY_PRESSURE'
            sendJson(
              res,
              503,
              {
                error:
                  code === 'WORKER_DRAINING'
                    ? 'Cluster workers are currently draining; please retry shortly'
                    : 'Cluster workers are temporarily at memory capacity; please retry shortly',
                code,
              },
              { 'retry-after': attempt.retryAfterHeader ?? '3' },
            )
          } else {
            sendJson(res, 502, { error: 'Worker 节点暂时不可达，正在自动切换健康节点，请重试' })
          }
        }
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          if (!res.headersSent) sendJson(res, 413, { error: err.message })
          else if (!res.writableEnded && !res.destroyed) res.destroy(err)
          return
        }
        logWarn('gateway', 'Unhandled HTTP request error', err)
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy(err instanceof Error ? err : undefined)
        }
      }
    })()
  })

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const parsedReq = parseOriginFormRequestTarget(req.url)
        if (!parsedReq) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\ninvalid request target')
          return
        }
        const url = parsedReq.url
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

        let upgradeRes = await proxyUpgradeOnce(req, socket, head, target.endpointUrl, extraHeaders, true)
        if (!upgradeRes.connected && (upgradeRes.preConnectError || upgradeRes.rejectBeforeExec) && !socket.destroyed) {
          const failedId = target.nodeId
          if (upgradeRes.preConnectError) {
            bus.markNodeSuspect(failedId, 5_000)
          }
          bus.invalidateStickyRouteCache(user.id)
          const retryTarget = await resolveWorkerForRequest(user, failedId)
          if (retryTarget && retryTarget.nodeId !== failedId) {
            totalFailovers++
            upgradeRes = await proxyUpgradeOnce(req, socket, head, retryTarget.endpointUrl, extraHeaders, false)
          }
        }

        if (upgradeRes.connected) {
          trackSocket(user.id, socket)
        } else if (!upgradeRes.responseWritten && !socket.destroyed && !socket.writableEnded) {
          if (upgradeRes.rejectBeforeExec) {
            const retryAfter = upgradeRes.retryAfterHeader ?? '3'
            socket.end(
              `HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${retryAfter}\r\nConnection: close\r\n\r\n${upgradeRes.rejectCode ?? 'worker memory pressure'}`,
            )
          } else {
            socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nworker unreachable')
          }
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
      store.invalidateUserCache(ev.userId)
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
      } else if (ev.userId) {
        store.invalidateUserCache(ev.userId)
      } else {
        store.invalidateAuthCache()
      }
    } else if (ev.type === 'invalidate_user') {
      store.invalidateUserCache(ev.userId)
    } else if (ev.type === 'invalidate_provider_key') {
      store.invalidateProviderKeyCache(ev.scope === 'user' ? ev.userId : undefined)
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
        totalLoadShed,
        totalLoginRateLimited,
        maxWsConnections,
        maxWsPerUser,
      },
    }),
  })

  // Keep-Alive timeout strictly exceeds Caddy 2 default upstream keepalive (120s) to prevent edge FIN-in-flight races.
  // `server.timeout = 0` keeps long-horizon 100-200 turn SSE/WS responses open indefinitely while preserving
  // Node.js's `keepAliveTimeout < headersTimeout <= requestTimeout` invariant (130s < 131s <= 180s) for Slowloris protection
  // and large-body upload headroom without tripping `tests/elastic-dataplane.test.ts`.
  server.timeout = 0
  server.keepAliveTimeout = 130_000
  server.headersTimeout = 131_000
  server.requestTimeout = 180_000

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, 1024, () => resolve())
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
    upstreamAgent.destroy()
    await store.flushPendingWrites()
    await bus.close()
    await pool.end()
  }

  return { server, close, bus, pool, closeUserSockets, getWsCount: () => allSockets.size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.GATEWAY_PORT ?? process.env.PORT ?? 3080)
  const host = process.env.GATEWAY_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `gateway-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${os.hostname()}:${port}`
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
