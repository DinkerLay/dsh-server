#!/usr/bin/env node
import fsp from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildServiceAuthHeaders,
  ClusterNodeReporter,
  getInternalSecret,
  logWarn,
  readNodeSandboxProfile,
  RedisClusterBus,
  summarizeSandboxPools,
  type LiveNodeHeartbeat,
} from '@dsh-server/cluster-core'
import {
  createPgPool,
  DshServerStore,
  getMasterKeySecret,
  PgAttachmentRepository,
  PgClusterRepository,
  runMigrations,
  SUPPORTED_LLM_PROVIDERS,
  type ClusterNodeRole,
  type ClusterNodeStatus,
  type NodeMetricsSampleInput,
  type UserRecord,
} from '@dsh-server/storage-pg'
import { renderControlPlaneHtml, renderOpsLoginHtml } from './ui.js'
import { DockerSocketNodeScaler, type ElasticNodeScaler } from './docker-scaler.js'
import {
  ClusterResourceCoordinator,
  renderPrometheusMetrics,
  type AutoscalerConfig,
} from './resource-coordinator.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const MIGRATIONS_DIR = path.resolve(REPO_ROOT, 'sql/migrations')
const COOKIE_NAME = 'dsh_session'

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

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(html)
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

function readJsonBody<T>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

const dirSizeCache = new Map<string, { mb: number; expiresAt: number }>()
const dirSizeInFlight = new Map<string, Promise<number>>()
const MAX_DIR_SIZE_CACHE_KEYS = 64

export async function computeDirSizeMb(rootDir: string, maxEntries = 30_000): Promise<number> {
  const rawTtl = process.env.DSH_CP_INVENTORY_CACHE_TTL_MS?.trim()
  const ttlMs =
    rawTtl !== undefined && rawTtl !== '' && Number.isFinite(Number(rawTtl))
      ? Math.max(0, Math.min(600_000, Math.floor(Number(rawTtl))))
      : 60_000
  const cacheKey = `${rootDir}::${maxEntries}`
  const now = Date.now()
  const existing = dirSizeCache.get(cacheKey)
  if (ttlMs > 0) {
    if (existing && existing.expiresAt > now) {
      return existing.mb
    }
    const pending = dirSizeInFlight.get(cacheKey)
    if (pending) {
      return pending
    }
  }

  const scanPromise = (async (): Promise<number> => {
    let bytes = 0
    let visited = 0
    let rootReadOk = false
    const stack: string[] = [rootDir]
    while (stack.length > 0 && visited < maxEntries) {
      const cur = stack.pop()!
      let entries
      try {
        entries = await fsp.readdir(cur, { withFileTypes: true })
        if (cur === rootDir) rootReadOk = true
      } catch {
        continue
      }
      for (const e of entries) {
        visited++
        if (visited > maxEntries) break
        if (visited % 200 === 0) {
          await new Promise<void>((r) => setImmediate(r))
        }
        const full = path.join(cur, e.name)
        if (e.isSymbolicLink()) continue
        if (e.isDirectory()) stack.push(full)
        else if (e.isFile()) {
          try {
            const st = await fsp.lstat(full)
            bytes += st.size
          } catch {
            // ignore
          }
        }
      }
    }
    if (!rootReadOk) {
      // Transient NFS/mount failure on rootDir: never poison the cache with 0 MB (P2-2)
      return existing ? existing.mb : 0
    }
    const mb = Math.round((bytes / (1024 * 1024)) * 100) / 100
    if (ttlMs > 0) {
      const tNow = Date.now()
      if (dirSizeCache.size >= MAX_DIR_SIZE_CACHE_KEYS) {
        for (const [k, v] of dirSizeCache.entries()) {
          if (v.expiresAt <= tNow) dirSizeCache.delete(k)
        }
        while (dirSizeCache.size >= MAX_DIR_SIZE_CACHE_KEYS) {
          const oldest = dirSizeCache.keys().next().value
          if (oldest === undefined) break
          dirSizeCache.delete(oldest)
        }
      }
      dirSizeCache.set(cacheKey, { mb, expiresAt: tNow + ttlMs })
    }
    return mb
  })()

  if (ttlMs > 0) {
    dirSizeInFlight.set(cacheKey, scanPromise)
    try {
      return await scanPromise
    } finally {
      dirSizeInFlight.delete(cacheKey)
    }
  }
  return scanPromise
}

async function probeHttpEndpoint(url: string, timeoutMs = 4000): Promise<{ ok: boolean; status?: number; latencyMs: number; error?: string }> {
  const started = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal })
    return { ok: res.ok, status: res.status, latencyMs: Date.now() - started }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Strictly-validated tenant workspace directory teardown for `DELETE /api/ops/users/:uid` (INV-H6).
 * - Rejects any non-single-segment `userId` (`.`, `..`, `/`, `\`, NUL) or canonical path escaping `usersRoot`.
 * - Retries transient NFS `EBUSY`/`ENOTEMPTY`/`EAGAIN` locks briefly so Worker eviction finishes cleanly.
 */
export async function removeTenantWorkspaceDir(
  usersRoot: string,
  userId: string,
  maxAttempts = 3,
): Promise<{ removed: boolean; skipped?: string; error?: string }> {
  if (!userId || userId === '.' || userId === '..' || /[/\\\0]/.test(userId)) {
    return { removed: false, skipped: 'invalid_user_id' }
  }
  const canonicalRoot = path.resolve(usersRoot)
  const targetDir = path.resolve(canonicalRoot, userId)
  if (path.dirname(targetDir) !== canonicalRoot || !targetDir.startsWith(`${canonicalRoot}${path.sep}`)) {
    return { removed: false, skipped: 'path_outside_users_root' }
  }
  let lastErr: unknown
  const attempts = Math.max(1, Math.min(5, Math.floor(maxAttempts)))
  for (let i = 0; i < attempts; i++) {
    try {
      await fsp.rm(targetDir, { recursive: true, force: true })
      return { removed: true }
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (code === 'ENOENT') return { removed: true }
      if (i + 1 < attempts && (code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EAGAIN' || code === 'EPERM')) {
        await new Promise((r) => setTimeout(r, 150 * (i + 1)))
        continue
      }
      break
    }
  }
  return {
    removed: false,
    error: lastErr instanceof Error ? lastErr.message : String(lastErr),
  }
}

export interface ControlPlaneServerOptions {
  nodeId: string
  host: string
  port: number
  advertiseUrl: string
  databaseUrl: string
  redisUrl: string
  dshHome: string
  usersRoot: string
  scaler?: ElasticNodeScaler
  autoscaleConfig?: Partial<AutoscalerConfig>
}

/**
 * Completely DSH-independent Control Plane Operations, Bidirectional Resource Coordinator & Cluster Monitoring Server.
 *
 * Zero `@deepseek-ai/dsh*` or Cordis runtime dependencies — stays 100% online and
 * accurately reports outages even when ALL Gateway & Worker containers are down.
 */
export async function startControlPlaneServer(opts: ControlPlaneServerOptions) {
  getInternalSecret()
  getMasterKeySecret()
  const pool = createPgPool({ connectionString: opts.databaseUrl, max: 12 })
  await runMigrations(pool, MIGRATIONS_DIR)

  const store = new DshServerStore(pool, opts.usersRoot)
  const clusterRepo = new PgClusterRepository(pool)
  const attachmentRepo = new PgAttachmentRepository(pool)
  const bus = new RedisClusterBus(opts.redisUrl)
  const scaler: ElasticNodeScaler = opts.scaler ?? new DockerSocketNodeScaler()
  const coordinator = new ClusterResourceCoordinator({
    bus,
    store,
    scaler,
    controlPlaneNodeId: opts.nodeId,
    initialConfig: opts.autoscaleConfig,
    onNodeRemoved: (nodeId) => clusterRepo.deleteNode(nodeId),
  })

  const nodeStatus: ClusterNodeStatus = 'online'
  const opsLoginBuckets = new Map<string, number[]>()
  let opsLoginChecks = 0

  const admitOpsLoginBurst = (clientIp: string): boolean => {
    const now = Date.now()
    const cutoff = now - 5_000
    let bucket = opsLoginBuckets.get(clientIp)
    if (bucket) {
      while (bucket.length > 0 && bucket[0]! < cutoff) bucket.shift()
      if (bucket.length === 0) {
        opsLoginBuckets.delete(clientIp)
        bucket = undefined
      }
    }
    if (++opsLoginChecks % 100 === 0 || opsLoginBuckets.size > 512) {
      for (const [ip, arr] of opsLoginBuckets.entries()) {
        while (arr.length > 0 && arr[0]! < cutoff) arr.shift()
        if (arr.length === 0) opsLoginBuckets.delete(ip)
      }
    }
    if ((bucket?.length ?? 0) >= 10) return false
    if (!bucket) {
      bucket = []
      opsLoginBuckets.set(clientIp, bucket)
    }
    bucket.push(now)
    return true
  }

  const isSameOriginMutation = (req: IncomingMessage): boolean => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
    const referer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : ''
    const source = origin || referer
    if (!source) return true // Non-browser CLI/API requests have no Origin/Referer
    const expectedHost = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
      .split(',')[0]
      ?.trim()
      .toLowerCase()
    if (!expectedHost) return true
    try {
      const parsed = new URL(source)
      return parsed.host.toLowerCase() === expectedHost
    } catch {
      return false
    }
  }

  const verifyAdmin = async (req: IncomingMessage): Promise<{ user: UserRecord; token: string } | null> => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    if (!token) return null
    const verified = await store.verifyAuthToken(token)
    if (!verified || verified.user.status !== 'active' || verified.user.role !== 'admin') return null
    return { user: verified.user, token }
  }

  const verifyAnyUser = async (req: IncomingMessage): Promise<{ user: UserRecord; token: string } | null> => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    if (!token) return null
    const verified = await store.verifyAuthToken(token)
    if (!verified || verified.user.status !== 'active') return null
    return { user: verified.user, token }
  }

  const mergedClusterNodes = async () => {
    const [dbNodes, liveNodes] = await Promise.all([
      clusterRepo.listNodes(30_000),
      bus.listLiveNodes(),
    ])
    const liveMap = new Map<string, LiveNodeHeartbeat>(liveNodes.map((n) => [n.nodeId, n]))
    const seen = new Set<string>()
    const merged = dbNodes.map((dn) => {
      seen.add(dn.nodeId)
      const ln = liveMap.get(dn.nodeId)
      return {
        ...dn,
        status: ln ? ln.status : dn.status,
        healthy: Boolean(ln && ln.status !== 'offline') || dn.healthy,
        cpuPct: ln?.cpuPct ?? 0,
        containerCpuPct: ln?.containerCpuPct,
        containerCpuCores: ln?.containerCpuCores,
        containerCpuLimitCores: ln?.containerCpuLimitCores,
        load1m: ln?.load1m ?? 0,
        memPct: ln?.memPct ?? 0,
        memUsedMb: ln?.memUsedMb ?? 0,
        containerMemLimitMb: ln?.containerMemLimitMb,
        containerMemUsedMb: ln?.containerMemUsedMb,
        nodeRssMb: ln?.nodeRssMb ?? 0,
        eventLoopP99Ms: ln?.eventLoopP99Ms ?? 0,
        activeUsers: ln?.activeUsers ?? dn.activeUsers,
        activeWs: ln?.activeWs ?? dn.activeWs,
        activeAgents: ln?.activeAgents ?? dn.activeAgents,
        activeSandboxes: ln?.activeSandboxes ?? dn.activeSandboxes,
        sandboxQueued: ln?.sandboxQueued ?? 0,
        sandboxProfile: ln?.nodeRole === 'sandbox' ? readNodeSandboxProfile(ln) : dn.nodeRole === 'sandbox' ? readNodeSandboxProfile({ metadata: dn.metadata }) : undefined,
        metadata: ln?.metadata ?? dn.metadata,
        lastHeartbeat: ln?.updatedAt ?? dn.lastHeartbeat,
        liveInRedis: Boolean(ln),
      }
    })
    for (const ln of liveNodes) {
      if (seen.has(ln.nodeId)) continue
      merged.push({
        nodeId: ln.nodeId,
        nodeRole: ln.nodeRole,
        tenancyMode: ln.tenancyMode,
        tier: ln.tier,
        sandboxProfile: ln.nodeRole === 'sandbox' ? readNodeSandboxProfile(ln) : undefined,
        endpointUrl: ln.endpointUrl,
        hostname: ln.hostname,
        cpuCores: ln.cpuCores,
        memTotalMb: ln.memTotalMb,
        status: ln.status,
        activeUsers: ln.activeUsers,
        activeWs: ln.activeWs,
        activeAgents: ln.activeAgents,
        activeSandboxes: ln.activeSandboxes,
        sandboxQueued: ln.sandboxQueued,
        version: ln.version,
        metadata: ln.metadata ?? {},
        lastHeartbeat: ln.updatedAt,
        createdAt: ln.startedAt,
        healthy: ln.status !== 'offline',
        cpuPct: ln.cpuPct,
        containerCpuPct: ln.containerCpuPct,
        containerCpuCores: ln.containerCpuCores,
        containerCpuLimitCores: ln.containerCpuLimitCores,
        load1m: ln.load1m,
        memPct: ln.memPct,
        memUsedMb: ln.memUsedMb,
        containerMemLimitMb: ln.containerMemLimitMb,
        containerMemUsedMb: ln.containerMemUsedMb,
        nodeRssMb: ln.nodeRssMb,
        eventLoopP99Ms: ln.eventLoopP99Ms,
        liveInRedis: true,
      })
    }
    return merged
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname
        const method = req.method ?? 'GET'

        // Public health check
        if (pathname === '/health' && method === 'GET') {
          const redisProbe = await bus.pingMs()
          sendJson(res, 200, {
            ok: true,
            nodeId: opts.nodeId,
            nodeRole: 'control-plane',
            independentOfDsh: true,
            redis: redisProbe,
            uptimeSec: Math.round(process.uptime()),
          })
          return
        }

        // Standard Prometheus exposition endpoint for K8s HPA / GCP MIG / Grafana scrapers
        if (pathname === '/metrics' && method === 'GET') {
          const [liveNodes, autoStatus] = await Promise.all([
            bus.listLiveNodes(undefined, { bypassCache: true }),
            coordinator.getStatus(false),
          ])
          const body = renderPrometheusMetrics(liveNodes, autoStatus)
          res.writeHead(200, {
            'content-type': 'text/plain; version=0.0.4; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(body)
          return
        }

        // Standalone Control Plane Login (works even if ALL Workers & Gateway are offline!)
        if (pathname === '/ops/login' && method === 'GET') {
          if (url.searchParams.get('force') !== '1' && (await verifyAdmin(req))) {
            res.writeHead(302, { location: '/ops' })
            res.end()
            return
          }
          sendHtml(res, 200, renderOpsLoginHtml())
          return
        }
        if (pathname === '/api/ops/auth/login' && method === 'POST') {
          const clientIp =
            (typeof req.headers['x-real-ip'] === 'string' && req.headers['x-real-ip'].trim()) ||
            (typeof req.headers['x-forwarded-for'] === 'string' && req.headers['x-forwarded-for'].split(',')[0]?.trim()) ||
            req.socket.remoteAddress ||
            'unknown'
          if (!admitOpsLoginBurst(clientIp)) {
            sendJson(
              res,
              429,
              { error: 'Too many login attempts, please retry shortly', code: 'OPS_LOGIN_RATE_LIMITED' },
              { 'retry-after': '2' },
            )
            return
          }
          const body = await readJsonBody<{ username?: string; password?: string }>(req)
          const authed = await store.authenticate(String(body.username ?? ''), String(body.password ?? ''))
          if (!authed || authed.role !== 'admin') {
            sendJson(res, 401, { error: '需要管理员账号和密码登录控制平面' })
            return
          }
          const ttl = Number(process.env.DSH_SERVER_SESSION_TTL_SEC ?? 604800)
          const sess = await store.createAuthSession({
            userId: authed.id,
            ttlSec: ttl,
            ip: String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? ''),
            userAgent: String(req.headers['user-agent'] ?? ''),
          })
          await store.recordAudit({
            actorUserId: authed.id,
            action: 'ops.login',
            targetType: 'control-plane',
            targetId: opts.nodeId,
          })
          sendJson(
            res,
            200,
            { ok: true, username: authed.username },
            { 'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
          )
          return
        }

        // Control Plane UI entry (`/ops` or `/admin`)
        if ((pathname === '/ops' || pathname === '/ops/' || pathname === '/admin' || pathname === '/admin/') && method === 'GET') {
          const anyUser = await verifyAnyUser(req)
          if (!anyUser) {
            res.writeHead(302, { location: '/ops/login' })
            res.end()
            return
          }
          if (anyUser.user.role !== 'admin') {
            sendHtml(
              res,
              403,
              '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0b1020;color:#e2e8f0;display:grid;place-items:center;height:100vh"><div><h2>403 Forbidden</h2><p>DSH Control Plane 仅限集群管理员访问。</p><a href="/" style="color:#60a5fa">返回工作台</a></div></body>',
            )
            return
          }
          sendHtml(res, 200, renderControlPlaneHtml(anyUser.user))
          return
        }

        // All `/api/ops/*` endpoints strictly require Admin (+ same-origin CSRF check on mutating browser requests)
        if (pathname.startsWith('/api/ops/')) {
          if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !isSameOriginMutation(req)) {
            sendJson(res, 403, { error: 'Cross-origin Control Plane mutation rejected (CSRF protection)' })
            return
          }
          const admin = await verifyAdmin(req)
          if (!admin) {
            sendJson(res, 403, { error: 'Admin authorization required for Control Plane API' })
            return
          }

          const sub = pathname.slice('/api/ops/'.length)

          // (a) Cluster machines & topology
          if (sub === 'cluster' && method === 'GET') {
            const [nodes, routes, sandboxes, redisProbe] = await Promise.all([
              mergedClusterNodes(),
              bus.listAllUserRoutes(),
              bus.listSandboxExecs(),
              bus.pingMs(),
            ])

            const alerts: Array<{ level: 'warn' | 'crit'; code: string; message: string }> = []
            const onlineWorkers = nodes.filter((n) => n.nodeRole === 'worker' && n.healthy && n.status === 'online')
            const onlineSandboxes = nodes.filter((n) => n.nodeRole === 'sandbox' && n.healthy && n.status === 'online')
            const offlineNodes = nodes.filter((n) => !n.healthy || n.status === 'offline')

            if (onlineWorkers.length === 0) {
              alerts.push({ level: 'crit', code: 'NO_ONLINE_WORKERS', message: '当前没有任何在线 Worker 节点，用户对话服务已中断！' })
            }
            if (onlineSandboxes.length === 0) {
              alerts.push({ level: 'crit', code: 'NO_ONLINE_SANDBOXES', message: '当前没有任何在线 Sandbox Runner 节点，沙盒命令无法执行！' })
            }
            for (const off of offlineNodes) {
              alerts.push({ level: 'warn', code: 'NODE_OFFLINE', message: `节点 ${off.nodeId} (${off.nodeRole}) 离线或心跳超时` })
            }
            const healthyHosts = nodes.filter((n) => n.healthy)
            const maxHostCpu = healthyHosts.length > 0 ? Math.max(...healthyHosts.map((n) => n.cpuPct)) : 0
            const maxHostMem = healthyHosts.length > 0 ? Math.max(...healthyHosts.map((n) => n.memPct)) : 0
            if (maxHostCpu >= 85) {
              alerts.push({ level: 'warn', code: 'HOST_HIGH_CPU', message: `宿主机全局 CPU 水位偏高 (${maxHostCpu}%)` })
            }
            if (maxHostMem >= 85) {
              alerts.push({ level: 'warn', code: 'HOST_HIGH_MEM', message: `宿主机全局内存水位偏高 (${maxHostMem}%)` })
            }
            for (const n of healthyHosts) {
              // Per-node CPU alert strictly checks container's OWN cgroup CPU when available (ISO-5),
              // so idle Gateway/Control-Plane on Physical Core 0 never fires false HIGH_CPU when elastic pool is busy!
              if (n.containerCpuPct !== undefined && n.containerCpuPct >= 85) {
                alerts.push({
                  level: 'warn',
                  code: 'HIGH_CPU',
                  message: `容器 ${n.nodeId} 自身 CPU 水位偏高 (${n.containerCpuPct}%)`,
                })
              }
            }

            const healthyWorkers = nodes.filter((n) => n.nodeRole === 'worker' && n.healthy)
            const healthySandboxes = nodes.filter((n) => n.nodeRole === 'sandbox' && n.healthy)
            const healthyGateways = nodes.filter((n) => n.nodeRole === 'gateway' && n.healthy)
            const totalCordisInstances = healthyWorkers.reduce((sum, n) => sum + n.activeUsers, 0)
            const totalWorkerRssMb = Math.round(healthyWorkers.reduce((sum, n) => sum + n.nodeRssMb, 0) * 10) / 10
            const sandboxPools = summarizeSandboxPools(
              nodes.map((n) => ({
                nodeId: n.nodeId,
                nodeRole: n.nodeRole,
                tenancyMode: n.tenancyMode,
                tier: n.tier,
                sandboxProfile: n.sandboxProfile,
                endpointUrl: n.endpointUrl,
                hostname: n.hostname,
                status: n.status,
                cpuCores: n.cpuCores,
                cpuPct: n.cpuPct,
                load1m: n.load1m,
                memTotalMb: n.memTotalMb,
                memUsedMb: n.memUsedMb,
                memPct: n.memPct,
                nodeRssMb: n.nodeRssMb,
                eventLoopP99Ms: n.eventLoopP99Ms,
                activeUsers: n.activeUsers,
                activeWs: n.activeWs,
                activeAgents: n.activeAgents,
                activeSandboxes: n.activeSandboxes,
                sandboxQueued: n.sandboxQueued,
                version: n.version,
                startedAt: n.createdAt,
                updatedAt: n.lastHeartbeat,
                metadata: n.metadata,
              })),
            )
            const sandboxTotalSlots =
              sandboxPools.totalCapacity > 0
                ? sandboxPools.totalCapacity
                : healthySandboxes.reduce((sum, n) => {
                    const meta = n.metadata as
                      | { limits?: { maxConcurrentGlobal?: unknown }; maxConcurrentGlobal?: unknown }
                      | undefined
                    const lim = Number(meta?.limits?.maxConcurrentGlobal ?? meta?.maxConcurrentGlobal ?? 6)
                    return sum + (Number.isFinite(lim) && lim > 0 ? lim : 6)
                  }, 0)
            const sandboxTotalQueued = healthySandboxes.reduce((sum, n) => sum + n.sandboxQueued, 0)
            const sandboxMaxWaitP95Ms = healthySandboxes.reduce((mx, n) => {
              const w = Number((n.metadata as { queueWaitP95Ms?: unknown } | undefined)?.queueWaitP95Ms ?? 0)
              return Math.max(mx, Number.isFinite(w) ? w : 0)
            }, 0)
            const totalGatewayLoadShed = healthyGateways.reduce((sum, n) => {
              const v = Number((n.metadata as { totalLoadShed?: unknown } | undefined)?.totalLoadShed ?? 0)
              return sum + (Number.isFinite(v) ? v : 0)
            }, 0)
            const totalGatewayLoginLimited = healthyGateways.reduce((sum, n) => {
              const v = Number((n.metadata as { totalLoginRateLimited?: unknown } | undefined)?.totalLoginRateLimited ?? 0)
              return sum + (Number.isFinite(v) ? v : 0)
            }, 0)
            const hostCpuCores = nodes.length > 0 ? Math.max(...nodes.map((n) => Number(n.cpuCores) || 1)) : os.cpus().length

            sendJson(res, 200, {
              controlPlaneNodeId: opts.nodeId,
              summary: {
                totalNodes: nodes.length,
                onlineNodes: nodes.filter((n) => n.healthy && n.status === 'online').length,
                drainingNodes: nodes.filter((n) => n.status === 'draining').length,
                offlineNodes: offlineNodes.length,
                gateways: nodes.filter((n) => n.nodeRole === 'gateway').length,
                sharedWorkers: nodes.filter((n) => n.nodeRole === 'worker' && n.tier === 'shared').length,
                vipWorkers: nodes.filter((n) => n.nodeRole === 'worker' && n.tier === 'vip').length,
                sandboxNodes: nodes.filter((n) => n.nodeRole === 'sandbox').length,
                stickyRoutes: routes.length,
                totalCordisInstances,
                totalWorkerRssMb,
                avgCordisRssMb:
                  totalCordisInstances > 0 ? Math.round((totalWorkerRssMb / totalCordisInstances) * 10) / 10 : 0,
                runningSandboxes: sandboxes.filter((s) => s.status === 'running').length,
                sandboxTotalSlots,
                sandboxTotalQueued,
                sandboxMaxWaitP95Ms,
                sandboxPools,
                totalGatewayLoadShed,
                totalGatewayLoginLimited,
                hostCpuCores,
                totalActiveWs: healthyWorkers.reduce((s, n) => s + n.activeWs, 0),
                totalActiveAgents: healthyWorkers.reduce((s, n) => s + n.activeAgents, 0),
                redisLatencyMs: redisProbe.latencyMs,
                redisOk: redisProbe.ok,
              },
              vipPoolSlot: {
                enabled: false,
                reservedCapacity: 'TENANCY_MODE=single (已预留路由协议与编排槽位，暂未启用 VIP 独享编排器)',
              },
              alerts,
              nodes,
            })
            return
          }

          // Node Drain / Resume actions
          const drainMatch = /^nodes\/([^/]+)\/(drain|resume)$/.exec(sub)
          if (drainMatch && method === 'POST') {
            const targetNodeId = decodeURIComponent(drainMatch[1]!)
            const action = drainMatch[2] as 'drain' | 'resume'
            const newStatus: ClusterNodeStatus = action === 'drain' ? 'draining' : 'online'
            await clusterRepo.setNodeStatus(targetNodeId, newStatus)
            await bus.publishControl(
              action === 'drain'
                ? { type: 'drain_node', nodeId: targetNodeId }
                : { type: 'resume_node', nodeId: targetNodeId },
            )
            // Also directly hit node internal HTTP API if reachable
            const node = await bus.getNode(targetNodeId)
            if (node) {
              void fetch(`${node.endpointUrl}/internal/${action}`, {
                method: 'POST',
                headers: buildServiceAuthHeaders(),
              }).catch((err) => logWarn('control-plane', `Direct /internal/${action} to ${targetNodeId} failed`, err))
            }
            await store.recordAudit({
              actorUserId: admin.user.id,
              action: `cluster.node.${action}`,
              targetType: 'node',
              targetId: targetNodeId,
            })
            sendJson(res, 200, { ok: true, nodeId: targetNodeId, status: newStatus })
            return
          }

          // (b) Daily Inventory & Storage Growth
          if (sub === 'inventory' && method === 'GET') {
            const days = Number(url.searchParams.get('days') ?? 14)
            const [wsMb, attSummary] = await Promise.all([
              computeDirSizeMb(opts.usersRoot),
              attachmentRepo.getStorageUsageSummary(),
            ])
            const inv = await clusterRepo.captureAndListDailyInventory({ days, workspacesMb: wsMb })
            sendJson(res, 200, {
              ...inv,
              attachments: {
                driver: attachmentRepo.driverName,
                s3SlotReady: true,
                ...attSummary,
              },
            })
            return
          }

          // (c) Connectivity Probes, Live Active Users & Sticky User Routing Table
          if (sub === 'connectivity' && method === 'GET') {
            const pgStarted = Date.now()
            let pgOk = true
            let pgError: string | undefined
            try {
              await pool.query('SELECT 1')
            } catch (err) {
              pgOk = false
              pgError = err instanceof Error ? err.message : String(err)
            }
            const pgLatencyMs = Date.now() - pgStarted

            const [redisProbe, nodes, routes, allUsers] = await Promise.all([
              bus.pingMs(),
              mergedClusterNodes(),
              bus.listAllUserRoutes(),
              store.listUsers().catch(() => []),
            ])

            const userMetaById = new Map(allUsers.map((u) => [u.id, u]))
            const liveUserMap = new Map<
              string,
              {
                userId: string
                username: string
                displayName: string
                role: 'admin' | 'user'
                nodeId: string
                wsCount: number
                activeTurns: number
                idleSec: number | null
                status: 'running' | 'online' | 'idle'
                lastSeenAt: string
              }
            >()

            for (const r of routes) {
              const meta = userMetaById.get(r.userId)
              liveUserMap.set(r.userId, {
                userId: r.userId,
                username: meta?.username ?? r.username ?? r.userId,
                displayName: meta?.displayName ?? meta?.username ?? r.username ?? r.userId,
                role: meta?.role ?? 'user',
                nodeId: r.nodeId,
                wsCount: 0,
                activeTurns: 0,
                idleSec: null,
                status: 'idle',
                lastSeenAt: r.lastSeenAt,
              })
            }

            // Merge live per-user stats reported by online Workers (`metadata.userDetails`)
            for (const n of nodes) {
              if (n.nodeRole !== 'worker' || !n.healthy) continue
              const details = (n.metadata as {
                userDetails?: Array<{
                  userId?: string
                  username?: string
                  wsCount?: number
                  activeTurns?: number
                  idleSec?: number
                }>
              } | undefined)?.userDetails
              if (!Array.isArray(details)) continue
              for (const u of details) {
                if (!u || typeof u.userId !== 'string') continue
                const wsCount = Number.isFinite(Number(u.wsCount)) ? Math.max(0, Number(u.wsCount)) : 0
                const activeTurns = Number.isFinite(Number(u.activeTurns)) ? Math.max(0, Number(u.activeTurns)) : 0
                const idleSec = Number.isFinite(Number(u.idleSec)) ? Math.max(0, Number(u.idleSec)) : 0
                const existing = liveUserMap.get(u.userId)
                const meta = userMetaById.get(u.userId)
                const mergedWs = (existing?.wsCount ?? 0) + wsCount
                const mergedTurns = (existing?.activeTurns ?? 0) + activeTurns
                const status: 'running' | 'online' | 'idle' =
                  mergedTurns > 0 ? 'running' : mergedWs > 0 ? 'online' : 'idle'
                const approxLastSeen = new Date(Date.now() - idleSec * 1000).toISOString()
                liveUserMap.set(u.userId, {
                  userId: u.userId,
                  username: meta?.username ?? u.username ?? existing?.username ?? u.userId,
                  displayName: meta?.displayName ?? meta?.username ?? u.username ?? existing?.displayName ?? u.userId,
                  role: meta?.role ?? existing?.role ?? 'user',
                  nodeId: existing?.nodeId ?? n.nodeId,
                  wsCount: mergedWs,
                  activeTurns: mergedTurns,
                  idleSec: existing?.idleSec != null ? Math.min(existing.idleSec, idleSec) : idleSec,
                  status,
                  lastSeenAt:
                    existing?.lastSeenAt && existing.lastSeenAt > approxLastSeen ? existing.lastSeenAt : approxLastSeen,
                })
              }
            }

            const statusRank = { running: 0, online: 1, idle: 2 } as const
            const activeUsers = [...liveUserMap.values()].sort(
              (a, b) =>
                statusRank[a.status] - statusRank[b.status] ||
                b.activeTurns - a.activeTurns ||
                b.wsCount - a.wsCount ||
                b.lastSeenAt.localeCompare(a.lastSeenAt),
            )

            const activeUsersSummary = {
              totalRegistered: allUsers.length,
              boundUsers: activeUsers.length,
              onlineWsUsers: activeUsers.filter((u) => u.wsCount > 0).length,
              runningTurnUsers: activeUsers.filter((u) => u.activeTurns > 0).length,
              totalActiveWs: activeUsers.reduce((s, u) => s + u.wsCount, 0),
              totalActiveTurns: activeUsers.reduce((s, u) => s + u.activeTurns, 0),
            }

            const nodeProbes = await Promise.all(
              nodes
                .filter((n) => n.nodeRole !== 'control-plane')
                .map(async (n) => {
                  const p = await probeHttpEndpoint(`${n.endpointUrl}/health`, 3000)
                  return {
                    nodeId: n.nodeId,
                    nodeRole: n.nodeRole,
                    endpointUrl: n.endpointUrl,
                    status: n.status,
                    ...p,
                  }
                }),
            )

            sendJson(res, 200, {
              infrastructure: [
                { name: 'PostgreSQL 16 (Primary Store)', ok: pgOk, latencyMs: pgLatencyMs, error: pgError },
                { name: 'Redis 7 (Sticky Router & Control Bus)', ok: redisProbe.ok, latencyMs: redisProbe.latencyMs, error: redisProbe.error },
              ],
              nodes: nodeProbes,
              stickyRoutes: routes,
              activeUsersSummary,
              activeUsers,
            })
            return
          }

          // Reroute or Kick user across the cluster
          const userCtrlMatch = /^routes\/([^/]+)\/(kick|reroute)$/.exec(sub)
          if (userCtrlMatch && method === 'POST') {
            const targetUserId = decodeURIComponent(userCtrlMatch[1]!)
            const action = userCtrlMatch[2] as 'kick' | 'reroute'
            await bus.deleteUserRoute(targetUserId)
            await bus.publishControl(
              action === 'kick'
                ? { type: 'kick_user', userId: targetUserId, reason: 'admin_kick' }
                : { type: 'reroute_user', userId: targetUserId, reason: 'admin_reroute' },
            )
            await store.recordAudit({
              actorUserId: admin.user.id,
              action: `cluster.user.${action}`,
              targetType: 'user',
              targetId: targetUserId,
            })
            sendJson(res, 200, { ok: true, userId: targetUserId, action })
            return
          }

          // (d) Sandbox Pool & Live Executions + Force Kill
          if (sub === 'sandboxes' && method === 'GET') {
            const [nodes, liveNodes, redisExecs] = await Promise.all([
              mergedClusterNodes(),
              bus.listLiveNodes('sandbox'),
              bus.listSandboxExecs(),
            ])
            const sandboxNodes = nodes.filter((n) => n.nodeRole === 'sandbox')

            // Also query each live sandbox node directly for complete running/recent breakdown
            const liveDetails = await Promise.all(
              sandboxNodes
                .filter((n) => n.healthy)
                .map(async (n) => {
                  try {
                    const r = await fetch(`${n.endpointUrl}/internal/sandboxes`, {
                      headers: buildServiceAuthHeaders(),
                    })
                    if (r.ok) return (await r.json()) as { running?: unknown[]; recent?: unknown[]; queued?: number }
                  } catch {
                    // ignore
                  }
                  return null
                }),
            )

            sendJson(res, 200, {
              pools: summarizeSandboxPools(liveNodes),
              nodes: sandboxNodes,
              executions: redisExecs,
              liveNodeSnapshots: liveDetails.filter(Boolean),
            })
            return
          }

          const killSbxMatch = /^sandboxes\/([^/]+)\/kill$/.exec(sub)
          if (killSbxMatch && method === 'POST') {
            const execId = decodeURIComponent(killSbxMatch[1]!)
            const body = await readJsonBody<{ sandboxNodeId?: string }>(req).catch(
              () => ({}) as { sandboxNodeId?: string },
            )
            await bus.publishControl({
              type: 'kill_sandbox',
              execId,
              sandboxNodeId: body.sandboxNodeId,
            })
            // Direct HTTP kill call as fast-path
            if (body.sandboxNodeId) {
              const sNode = await bus.getNode(body.sandboxNodeId)
              if (sNode) {
                await fetch(`${sNode.endpointUrl}/internal/sandboxes/${encodeURIComponent(execId)}/kill`, {
                  method: 'POST',
                  headers: buildServiceAuthHeaders(),
                }).catch((err) => logWarn('control-plane', `Direct sandbox kill HTTP call to ${body.sandboxNodeId} failed`, err))
              }
            }
            await store.recordAudit({
              actorUserId: admin.user.id,
              action: 'cluster.sandbox.kill',
              targetType: 'sandbox_exec',
              targetId: execId,
            })
            sendJson(res, 200, { ok: true, execId })
            return
          }

          // (e) Multi-Node 7-Day System Monitoring (30s..1h time-bucketed cluster aggregation + LLM throughput)
          if (sub === 'metrics' && method === 'GET') {
            const rangeRaw = url.searchParams.get('range') ?? '1h'
            const range = (['1h', '6h', '24h', '7d'].includes(rangeRaw) ? rangeRaw : '1h') as '1h' | '6h' | '24h' | '7d'
            const nodeId = url.searchParams.get('nodeId') || undefined
            const roleRaw = url.searchParams.get('role') || undefined
            const nodeRole = (
              roleRaw && ['gateway', 'worker', 'sandbox', 'control-plane'].includes(roleRaw) ? roleRaw : undefined
            ) as ClusterNodeRole | undefined

            const [series, llmThroughput, nodes] = await Promise.all([
              clusterRepo.queryClusterMetricsSeries({ range, nodeId, nodeRole }),
              clusterRepo.queryLlmThroughputSeries({ range }),
              mergedClusterNodes(),
            ])

            const latest = series.points[series.points.length - 1] ?? null
            const hostCpuCores = nodes.length > 0 ? Math.max(...nodes.map((n) => Number(n.cpuCores) || 1)) : os.cpus().length
            sendJson(res, 200, {
              range,
              nodeId: nodeId ?? 'all',
              aggregated: !nodeId,
              bucketSec: series.bucketSec,
              hostCpuCores,
              availableNodes: nodes.map((n) => ({ nodeId: n.nodeId, nodeRole: n.nodeRole, status: n.status })),
              latest,
              history: series.points,
              llmThroughput,
            })
            return
          }

          if (sub === 'metrics/sample' && method === 'POST') {
            const sample = await reporter.sampleAndPersistMetrics({ manual: true })
            sendJson(res, 200, { ok: true, sample })
            return
          }

          // (f) Users, Quotas, Platform Keys, Invites & Audit Logs (Full Admin Parity)
          if (sub === 'users' && method === 'GET') {
            const users = await store.listUsers()
            sendJson(res, 200, { users })
            return
          }
          if (sub === 'users' && method === 'POST') {
            const body = await readJsonBody<{ username?: string; password?: string; displayName?: string; role?: 'admin' | 'user' }>(req)
            const created = await store.createUser({
              username: String(body.username ?? ''),
              password: String(body.password ?? ''),
              displayName: String(body.displayName ?? body.username ?? ''),
              role: body.role === 'admin' ? 'admin' : 'user',
            })
            sendJson(res, 201, { user: created })
            return
          }
          const userPatch = /^users\/([^/]+)$/.exec(sub)
          if (userPatch) {
            const uid = decodeURIComponent(userPatch[1]!)
            if (method === 'PATCH') {
              const body = await readJsonBody<{
                displayName?: string
                role?: 'admin' | 'user'
                status?: 'active' | 'disabled'
                password?: string
                quota?: {
                  maxActiveSessions?: number
                  maxSubagentsPerTree?: number
                  maxTotalActiveAgents?: number
                  dailyRequestLimit?: number
                  dailyTokenLimit?: number
                  workspaceQuotaMb?: number
                  allowSandboxAuto?: boolean
                  allowSandboxNetwork?: boolean
                  allowByok?: boolean
                  allowPlatformKeys?: boolean
                }
              }>(req)
              let updated = await store.updateUser(uid, body)
              if (updated && body.quota && typeof body.quota === 'object') {
                await store.updateQuota(uid, body.quota)
                updated = (await store.findUserById(uid, { bypassCache: true })) ?? updated
              }
              if (updated) {
                await bus
                  .publishControl({
                    type: 'invalidate_user',
                    userId: uid,
                    reason: body.quota ? 'quota_or_user_updated' : 'user_updated',
                  })
                  .catch((err) => logWarn('control-plane', `Failed broadcasting invalidate_user=${uid}`, err))
              }
              if (updated && (body.status === 'disabled' || body.password !== undefined || body.role !== undefined)) {
                const reason =
                  body.status === 'disabled'
                    ? 'user_disabled'
                    : body.password !== undefined
                      ? 'password_reset'
                      : 'role_changed'
                await bus.publishControl({ type: 'revoke_token', userId: uid })
                await bus.publishControl({ type: 'kick_user', userId: uid, reason })
              }
              sendJson(res, updated ? 200 : 404, updated ? { user: updated } : { error: 'Not found' })
              return
            }
            if (method === 'DELETE') {
              const ok = await store.deleteUser(uid)
              if (ok) {
                await bus
                  .publishControl({ type: 'revoke_token', userId: uid })
                  .catch((err) => logWarn('control-plane', `Failed broadcasting revoke_token=${uid}`, err))
                await bus
                  .publishControl({ type: 'kick_user', userId: uid, reason: 'user_deleted' })
                  .catch((err) => logWarn('control-plane', `Failed broadcasting kick_user=${uid}`, err))
                await bus
                  .publishControl({ type: 'invalidate_user', userId: uid, reason: 'user_deleted' })
                  .catch((err) => logWarn('control-plane', `Failed broadcasting invalidate_user=${uid}`, err))
                await bus
                  .deleteUserRoute(uid)
                  .catch((err) => logWarn('control-plane', `Failed deleting Redis route for user=${uid}`, err))
                // P2-5: Terminate any live remote sandbox executions holding open handles on users/<uid> before rm
                try {
                  const execs = await bus.listSandboxExecs()
                  const userActiveExecs = execs.filter(
                    (e) => e.userId === uid && (e.status === 'running' || e.status === 'queued'),
                  )
                  await Promise.allSettled(
                    userActiveExecs.map(async (ex) => {
                      await bus.publishControl({
                        type: 'kill_sandbox',
                        execId: ex.execId,
                        sandboxNodeId: ex.sandboxNodeId,
                      })
                      if (ex.sandboxEndpoint) {
                        await fetch(
                          `${ex.sandboxEndpoint}/internal/sandboxes/${encodeURIComponent(ex.execId)}/kill`,
                          { method: 'POST', headers: buildServiceAuthHeaders() },
                        ).catch(() => {})
                      }
                    }),
                  )
                } catch (err) {
                  logWarn('control-plane', `Active sandbox kill sweep failed for deleted user=${uid}`, err)
                }
              }
              let workspaceRemoved = false
              if (ok) {
                const rmRes = await removeTenantWorkspaceDir(opts.usersRoot, uid)
                workspaceRemoved = rmRes.removed
                if (!rmRes.removed && rmRes.error) {
                  logWarn('control-plane', `NFS workspace cleanup warning for deleted user=${uid}: ${rmRes.error}`)
                }
              }
              sendJson(res, ok ? 200 : 404, { ok, workspaceRemoved })
              return
            }
          }

          if (sub === 'platform-keys' && method === 'GET') {
            const keys = await store.listPlatformProviderKeys()
            sendJson(res, 200, { supportedProviders: SUPPORTED_LLM_PROVIDERS, keys })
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
            await bus
              .publishControl({ type: 'invalidate_provider_key', scope: 'platform', provider: created.provider })
              .catch((err) => logWarn('control-plane', 'Failed broadcasting invalidate_provider_key (create)', err))
            sendJson(res, 201, { key: created })
            return
          }
          const pkDel = /^platform-keys\/([^/]+)$/.exec(sub)
          if (pkDel && method === 'DELETE') {
            const ok = await store.deleteProviderKey(decodeURIComponent(pkDel[1]!), admin.user.id, true)
            if (ok) {
              await bus
                .publishControl({ type: 'invalidate_provider_key', scope: 'platform' })
                .catch((err) => logWarn('control-plane', 'Failed broadcasting invalidate_provider_key (delete)', err))
            }
            sendJson(res, ok ? 200 : 404, { ok })
            return
          }

          if (sub === 'audit' && method === 'GET') {
            const limit = Number(url.searchParams.get('limit') ?? 50)
            const logs = await store.listAuditLogs(Math.max(1, Math.min(limit, 200)))
            sendJson(res, 200, { logs })
            return
          }

          // (g) Bidirectional Elastic Resource Coordinator API (`/api/ops/autoscale*`)
          if (sub === 'autoscale' && method === 'GET') {
            const status = await coordinator.getStatus()
            sendJson(res, 200, status)
            return
          }
          if (sub === 'autoscale' && method === 'PATCH') {
            const patch = await readJsonBody<Partial<AutoscalerConfig>>(req)
            const updated = coordinator.updateConfig(patch)
            await store.recordAudit({
              actorUserId: admin.user.id,
              action: 'autoscale.config.update',
              targetType: 'cluster',
              targetId: opts.nodeId,
              details: patch as Record<string, unknown>,
            })
            sendJson(res, 200, { ok: true, config: updated })
            return
          }
          if (sub === 'autoscale/tick' && method === 'POST') {
            const decision = await coordinator.tickOnce()
            sendJson(res, 200, { ok: true, decision })
            return
          }
          if (sub === 'autoscale/workers/scale' && method === 'POST') {
            const body = await readJsonBody<{ action?: 'up' | 'down'; nodeId?: string }>(req)
            if (body.action !== 'up' && body.action !== 'down') {
              sendJson(res, 400, { error: 'action must be "up" or "down"' })
              return
            }
            const result = await coordinator.manualScaleWorker(body.action, body.nodeId, `admin:${admin.user.username}`)
            sendJson(res, result.ok ? 200 : 400, result)
            return
          }
          if (sub === 'autoscale/sandbox-limits' && method === 'POST') {
            const body = await readJsonBody<{
              sandboxNodeId?: string
              sandboxProfile?: string
              maxConcurrentGlobal?: number
              maxConcurrentPerUser?: number
              reason?: string
            }>(req)
            let sandboxProfile: 'light' | 'heavy' | 'unified' | undefined
            if (body.sandboxProfile !== undefined) {
              const norm = String(body.sandboxProfile).trim().toLowerCase()
              if (norm !== 'light' && norm !== 'heavy' && norm !== 'unified') {
                sendJson(res, 400, { error: 'sandboxProfile must be "light", "heavy", or "unified"' })
                return
              }
              sandboxProfile = norm
            }
            await coordinator.applySandboxLimits({
              sandboxNodeId: body.sandboxNodeId,
              sandboxProfile,
              maxConcurrentGlobal: body.maxConcurrentGlobal,
              maxConcurrentPerUser: body.maxConcurrentPerUser,
              reason: body.reason ?? `admin:${admin.user.username}`,
            })
            sendJson(res, 200, { ok: true })
            return
          }

          sendJson(res, 404, { error: `Unknown Control Plane endpoint: /api/ops/${sub}` })
          return
        }

        res.writeHead(302, { location: '/ops' })
        res.end()
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
        }
      }
    })()
  })

  // INV-H2 (Single-Ingress Telemetry): Air-gapped remote nodes (e.g. VM-2 sandboxes with ZERO DATABASE_URL)
  // publish heartbeats strictly to Redis (`metadata.pgMetricsPersisted !== true`). Control Plane acts as
  // the single DB ingress: every 30s (or on manual `/api/ops/metrics/sample`) it batch-persists their
  // latest Redis heartbeats into PostgreSQL `cluster_nodes` + `server_metrics_samples` so `/ops` Charts
  // 2/3/5 and single-sandbox filters have complete 7-day time-series without granting DB credentials to sandboxes.
  const persistRemoteRedisOnlyMetrics = async (manual = false): Promise<number> => {
    if (!manual) {
      const acquired = await bus.tryAcquireShortLock('remote_metrics_persist', opts.nodeId, 27_000)
      if (!acquired) return 0
    }
    const liveNodes = await bus.listLiveNodes(undefined, { bypassCache: true })
    const nowMs = Date.now()
    const remoteNodes = liveNodes.filter((n) => {
      if (n.nodeId === opts.nodeId || n.status === 'offline') return false
      const meta = n.metadata as { pgMetricsPersisted?: unknown } | undefined
      if (meta?.pgMetricsPersisted === true) return false
      const updatedMs = Date.parse(n.updatedAt)
      if (Number.isFinite(updatedMs) && nowMs - updatedMs > 60_000) return false
      return true
    })
    if (remoteNodes.length === 0) return 0

    const samples: NodeMetricsSampleInput[] = remoteNodes.map((n) => {
      const memTotalMb = Number.isFinite(n.memTotalMb) ? n.memTotalMb : 0
      const memUsedMb = Number.isFinite(n.memUsedMb) ? n.memUsedMb : 0
      const memAvailableMb = Math.max(0, Math.round((memTotalMb - memUsedMb) * 10) / 10)
      // For sandbox containers, record container working-set RAM (`containerMemUsedMb`, including child `bwrap` procs)
      // as `nodeRssMb` so single-node `/ops` charts reflect true container memory instead of only the Node shim.
      const effectiveRssMb =
        n.nodeRole === 'sandbox' && typeof n.containerMemUsedMb === 'number' && Number.isFinite(n.containerMemUsedMb)
          ? n.containerMemUsedMb
          : Number.isFinite(n.nodeRssMb)
            ? n.nodeRssMb
            : 0
      return {
        nodeId: n.nodeId,
        nodeRole: n.nodeRole,
        hostCpuPct: Number.isFinite(n.cpuPct) ? n.cpuPct : 0,
        load1m: Number.isFinite(n.load1m) ? n.load1m : 0,
        load5m: 0,
        load15m: 0,
        memTotalMb,
        memUsedMb,
        memAvailableMb,
        memPct: Number.isFinite(n.memPct) ? n.memPct : 0,
        swapUsedMb: 0,
        nodeRssMb: effectiveRssMb,
        nodeHeapUsedMb: 0,
        nodeHeapTotalMb: 0,
        eventLoopP50Ms: 0,
        eventLoopP99Ms: Number.isFinite(n.eventLoopP99Ms) ? n.eventLoopP99Ms : 0,
        diskTotalGb: 0,
        diskUsedGb: 0,
        diskAvailGb: 0,
        diskPct: 0,
        activeUsers: Math.max(0, Math.floor(Number(n.activeUsers) || 0)),
        activeWs: Math.max(0, Math.floor(Number(n.activeWs) || 0)),
        activeAgents: Math.max(0, Math.floor(Number(n.activeAgents) || 0)),
        sandboxRunning: Math.max(0, Math.floor(Number(n.activeSandboxes) || 0)),
        sandboxQueued: Math.max(0, Math.floor(Number(n.sandboxQueued) || 0)),
        pgActiveConns: 0,
        pgTotalConns: 0,
        pgDbSizeMb: 0,
      }
    })

    const results = await Promise.allSettled([
      clusterRepo.insertMetricsSamplesBatch(samples),
      ...remoteNodes.map((n) =>
        clusterRepo.upsertNodeHeartbeat({
          nodeId: n.nodeId,
          nodeRole: n.nodeRole,
          tenancyMode: n.tenancyMode,
          tier: n.tier,
          endpointUrl: n.endpointUrl,
          hostname: n.hostname,
          cpuCores: n.cpuCores,
          memTotalMb: n.memTotalMb,
          status: n.status,
          activeUsers: n.activeUsers,
          activeWs: n.activeWs,
          activeAgents: n.activeAgents,
          activeSandboxes: n.activeSandboxes,
          version: n.version,
          metadata: n.metadata,
        }),
      ),
    ])
    for (const r of results) {
      if (r.status === 'rejected') {
        logWarn('control-plane', 'Failed persisting remote Redis-only node metrics/heartbeat to PG', r.reason)
      }
    }
    return samples.length
  }

  const reporter = new ClusterNodeReporter({
    nodeId: opts.nodeId,
    nodeRole: 'control-plane',
    endpointUrl: opts.advertiseUrl,
    tenancyMode: 'multi',
    tier: 'shared',
    dataDir: opts.dshHome,
    bus,
    pool,
    getStatus: () => nodeStatus,
    getLiveCounts: () => ({
      metadata: { independentOfDsh: true },
    }),
    onMetricsSampled: async ({ manual }) => {
      await persistRemoteRedisOnlyMetrics(manual)
    },
  })

  // P0-4: Subscribe Control Plane to cluster-wide cache invalidation events so logged-out /
  // password-changed / demoted admin cookies are immediately rejected on `/api/ops/*`.
  bus.onControl((ev) => {
    if (ev.type === 'revoke_token') {
      if (ev.tokenHash) {
        store.invalidateAuthTokenHash(ev.tokenHash)
      } else if (ev.userId) {
        store.invalidateUserCache(ev.userId)
      } else {
        store.invalidateAuthCache()
      }
    } else if (ev.type === 'kick_user' || ev.type === 'invalidate_user') {
      store.invalidateUserCache(ev.userId)
    } else if (ev.type === 'invalidate_provider_key') {
      store.invalidateProviderKeyCache(ev.scope === 'user' ? ev.userId : undefined)
    }
  })

  // Exceeds both Caddy 2 default upstream keepalive (120s) and Gateway upstreamAgent idle eviction (25s) (P1-1)
  server.keepAliveTimeout = 130_000
  server.headersTimeout = 131_000

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })
  await reporter.start()
  await coordinator.start()

  const close = async () => {
    coordinator.stop()
    await reporter.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await store.flushPendingWrites()
    await bus.close()
    await pool.end()
  }

  return { server, close, pool, bus, store, clusterRepo, coordinator }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.CONTROL_PLANE_PORT ?? process.env.PORT ?? 3090)
  const host = process.env.CONTROL_PLANE_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `control-plane-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${os.hostname()}:${port}`
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
  const dshHome = process.env.DSH_HOME ?? '/var/lib/dsh-server'
  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users')

  const inst = await startControlPlaneServer({
    nodeId,
    host,
    port,
    advertiseUrl,
    databaseUrl,
    redisUrl,
    dshHome,
    usersRoot,
  })
  console.log(`[dsh-control-plane] ${nodeId} listening on ${host}:${port} (DSH-independent)`)

  const shutdown = async () => {
    console.log(`[dsh-control-plane] ${nodeId} shutting down...`)
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
