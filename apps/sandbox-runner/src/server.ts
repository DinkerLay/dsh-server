#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  ClusterNodeReporter,
  getInternalSecret,
  logWarn,
  RedisClusterBus,
  verifyServiceAuthHeaders,
  type LiveSandboxExecRecord,
} from '@dsh-server/cluster-core'
import { isBwrapAvailable } from '@dsh-server/sandbox'
import { createPgPool, type ClusterNodeStatus } from '@dsh-server/storage-pg'
import { encodeFrame, FrameDecoder, FrameType, type SandboxStreamSpec } from './protocol.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_BWRAP_SCRIPT = path.resolve(__dirname, '../../../packages/sandbox/scripts/bwrap-runner.sh')

interface ActiveExecution {
  record: LiveSandboxExecRecord
  child: ChildProcess | null
  socket: Duplex
  killed: boolean
}

export interface SandboxRunnerServerOptions {
  nodeId: string
  host: string
  port: number
  advertiseUrl: string
  dshHome: string
  usersRoot: string
  redisUrl?: string
  databaseUrl?: string
  bwrapScript?: string
  maxConcurrentGlobal?: number
  maxConcurrentPerUser?: number
  maxQueued?: number
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(raw)
}

export async function startSandboxRunnerServer(opts: SandboxRunnerServerOptions) {
  getInternalSecret()
  const bwrapScript = opts.bwrapScript ?? DEFAULT_BWRAP_SCRIPT
  const bwrapOk = isBwrapAvailable()
  const maxConcurrentGlobal = opts.maxConcurrentGlobal ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_EXEC ?? 8)
  const maxConcurrentPerUser = opts.maxConcurrentPerUser ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_PER_USER ?? 4)
  const maxQueued = opts.maxQueued ?? Number(process.env.DSH_SANDBOX_MAX_QUEUED ?? 64)

  const pool = opts.databaseUrl ? createPgPool({ connectionString: opts.databaseUrl, max: 6 }) : null
  const bus = opts.redisUrl ? new RedisClusterBus(opts.redisUrl) : null

  let nodeStatus: ClusterNodeStatus = 'online'
  const active = new Map<string, ActiveExecution>()
  const recent: LiveSandboxExecRecord[] = []
  const perUserRunning = new Map<string, number>()
  const waitQueue: Array<{
    userId: string
    execId: string
    resolve: () => void
    reject: (err: Error) => void
  }> = []

  const recordRecent = (rec: LiveSandboxExecRecord) => {
    recent.unshift({ ...rec })
    if (recent.length > 200) recent.length = 200
  }

  const syncExecToRedis = (rec: LiveSandboxExecRecord, ttlSec = 180) => {
    if (!bus) return
    void bus
      .upsertSandboxExec(rec, ttlSec)
      .catch((err) => logWarn('sandbox-runner', `upsertSandboxExec failed for ${rec.execId}`, err))
  }

  const drainQueue = () => {
    for (let i = 0; i < waitQueue.length; ) {
      if (active.size >= maxConcurrentGlobal) break
      const item = waitQueue[i]!
      const uRun = perUserRunning.get(item.userId) ?? 0
      if (uRun >= maxConcurrentPerUser) {
        i++
        continue
      }
      waitQueue.splice(i, 1)
      item.resolve()
    }
  }

  const acquireSlot = async (userId: string, execId: string): Promise<void> => {
    const uRun = perUserRunning.get(userId) ?? 0
    if (active.size < maxConcurrentGlobal && uRun < maxConcurrentPerUser) return
    if (waitQueue.length >= maxQueued) {
      throw new Error(`Sandbox pool queue saturated (${waitQueue.length}/${maxQueued})`)
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waitQueue.findIndex((w) => w.execId === execId)
        if (idx >= 0) waitQueue.splice(idx, 1)
        reject(new Error('Sandbox execution queue timeout'))
      }, 30_000)
      waitQueue.push({
        userId,
        execId,
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
    })
  }

  const safeWrite = (sock: Duplex, buf: Buffer): void => {
    if (!sock.destroyed && !sock.writableEnded && sock.writable) {
      try {
        sock.write(buf)
      } catch {
        // ignore closed socket
      }
    }
  }

  const safeEnd = (sock: Duplex): void => {
    if (!sock.destroyed && !sock.writableEnded) {
      try {
        sock.end()
      } catch {
        // ignore closed socket
      }
    }
  }

  const killExecution = (execId: string): boolean => {
    const entry = active.get(execId)
    if (!entry) return false
    entry.killed = true
    entry.record.status = 'killed'
    entry.record.updatedAt = new Date().toISOString()
    entry.record.durationMs = Date.now() - new Date(entry.record.startedAt).getTime()
    syncExecToRedis(entry.record, 60)
    safeWrite(entry.socket, encodeFrame(FrameType.ERROR, 'Terminated by cluster administrator'))
    safeWrite(entry.socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: 137, signal: 'SIGKILL' })))
    safeEnd(entry.socket)
    if (entry.child && entry.child.pid) {
      try {
        process.kill(-entry.child.pid, 'SIGKILL')
      } catch {
        try {
          entry.child.kill('SIGKILL')
        } catch {
          // already exited
        }
      }
    }
    return true
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        nodeId: opts.nodeId,
        nodeRole: 'sandbox',
        status: nodeStatus,
        bwrapAvailable: bwrapOk,
        running: active.size,
        queued: waitQueue.length,
        limits: { maxConcurrentGlobal, maxConcurrentPerUser, maxQueued },
        uptimeSec: Math.round(process.uptime()),
      })
      return
    }

    if (!verifyServiceAuthHeaders(req.headers)) {
      sendJson(res, 401, { error: 'Unauthorized internal sandbox request' })
      return
    }

    if (url.pathname === '/internal/sandboxes' && req.method === 'GET') {
      sendJson(res, 200, {
        nodeId: opts.nodeId,
        status: nodeStatus,
        running: [...active.values()].map((a) => a.record),
        recent: recent.slice(0, 40),
        queued: waitQueue.length,
      })
      return
    }

    const killMatch = /^\/internal\/sandboxes\/([^/]+)\/kill$/.exec(url.pathname)
    if (killMatch && req.method === 'POST') {
      const execId = decodeURIComponent(killMatch[1]!)
      const ok = killExecution(execId)
      sendJson(res, ok ? 200 : 404, { ok, execId })
      return
    }

    if (url.pathname === '/internal/drain' && req.method === 'POST') {
      nodeStatus = 'draining'
      void reporter.pushHeartbeat()
      sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
      return
    }

    if (url.pathname === '/internal/resume' && req.method === 'POST') {
      nodeStatus = 'online'
      void reporter.pushHeartbeat()
      sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
      return
    }

    sendJson(res, 404, { error: 'Not found' })
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/internal/sandbox/stream') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    if (!verifyServiceAuthHeaders(req.headers)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (nodeStatus === 'draining') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }

    const rawSpec = req.headers['x-dsh-sandbox-spec']
    if (typeof rawSpec !== 'string' || !rawSpec) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    let spec: SandboxStreamSpec
    try {
      spec = JSON.parse(Buffer.from(rawSpec, 'base64').toString('utf8')) as SandboxStreamSpec
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    if (!spec.userId || !Array.isArray(spec.argv) || spec.argv.length === 0) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    // Complete raw binary tunnel handshake
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: dsh-sandbox\r\nConnection: Upgrade\r\n\r\n',
    )

    const execId = `sbx_${crypto.randomBytes(8).toString('hex')}`
    const startedAt = new Date().toISOString()
    const commandPreview = spec.argv.join(' ').slice(0, 240)
    const usersRootCanon = path.resolve(opts.usersRoot)
    const expectedUserWs = path.resolve(usersRootCanon, spec.userId, 'workspace')

    const record: LiveSandboxExecRecord = {
      execId,
      sandboxNodeId: opts.nodeId,
      sandboxEndpoint: opts.advertiseUrl,
      userId: spec.userId,
      username: spec.username,
      sessionId: spec.sessionId,
      cwd: expectedUserWs,
      mode: spec.mode === 'workspace-write' ? 'workspace-write' : 'read-only',
      command: commandPreview,
      status: 'queued',
      startedAt,
      updatedAt: startedAt,
    }
    syncExecToRedis(record, 180)

    void (async () => {
      try {
        await acquireSlot(spec.userId, execId)
      } catch (err) {
        record.status = 'failed'
        record.updatedAt = new Date().toISOString()
        syncExecToRedis(record, 60)
        recordRecent(record)
        socket.write(encodeFrame(FrameType.ERROR, err instanceof Error ? err.message : String(err)))
        socket.write(encodeFrame(FrameType.EXIT, JSON.stringify({ code: 126, signal: null })))
        socket.end()
        return
      }

      // Ensure per-user workspace directory exists and strictly jail cwd inside it
      await fs.mkdir(expectedUserWs, { recursive: true, mode: 0o750 })
      const headerCwd = typeof req.headers['x-dsh-sandbox-cwd'] === 'string' ? req.headers['x-dsh-sandbox-cwd'].trim() : ''
      const requestedCwd = path.resolve(headerCwd || spec.cwd || expectedUserWs)
      const safeCwd =
        requestedCwd === expectedUserWs || requestedCwd.startsWith(`${expectedUserWs}${path.sep}`)
          ? requestedCwd
          : expectedUserWs
      record.cwd = safeCwd

      const bwrapArgs: string[] = []
      if (record.mode === 'workspace-write') {
        bwrapArgs.push('--bind', expectedUserWs, expectedUserWs)
      }
      bwrapArgs.push('--', ...spec.argv)

      const child = spawn(bwrapScript, bwrapArgs, {
        cwd: safeCwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          DSH_HOME: path.resolve(opts.dshHome),
          DSH_USERS_ROOT: usersRootCanon,
          DSH_SANDBOX_ALLOW_NETWORK: spec.allowNetwork ? 'true' : 'false',
          DSH_SANDBOX_MAX_CPU_SEC: process.env.DSH_SANDBOX_MAX_CPU_SEC ?? '120',
          DSH_SANDBOX_MAX_PROCS: process.env.DSH_SANDBOX_MAX_PROCS ?? '64',
          DSH_SANDBOX_MAX_FILE_BYTES: process.env.DSH_SANDBOX_MAX_FILE_BYTES ?? '268435456',
          DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB: process.env.DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB ?? '512',
        },
      })

      record.pid = child.pid
      record.status = 'running'
      record.updatedAt = new Date().toISOString()

      const entry: ActiveExecution = { record, child, socket, killed: false }
      active.set(execId, entry)
      perUserRunning.set(spec.userId, (perUserRunning.get(spec.userId) ?? 0) + 1)
      syncExecToRedis(record, 300)

      // Keep Redis TTL alive for long-lived persistent bash shells
      const keepAlive = setInterval(() => {
        if (active.has(execId)) {
          record.updatedAt = new Date().toISOString()
          record.durationMs = Date.now() - new Date(record.startedAt).getTime()
          syncExecToRedis(record, 300)
        }
      }, 15_000)
      keepAlive.unref()

      const decoder = new FrameDecoder()
      const handleFrame = (type: number, payload: Buffer) => {
        if (type === FrameType.STDIN && child.stdin && !child.stdin.destroyed) {
          child.stdin.write(payload)
        } else if (type === FrameType.STDIN_EOF && child.stdin && !child.stdin.destroyed) {
          child.stdin.end()
        } else if (type === FrameType.SIGNAL && child.pid) {
          const sig = (payload.toString('utf8') || 'SIGTERM') as NodeJS.Signals
          try {
            process.kill(-child.pid, sig)
          } catch {
            try {
              child.kill(sig)
            } catch {
              // ignore
            }
          }
        }
      }

      if (head.length > 0) {
        try {
          decoder.push(head, handleFrame)
        } catch {
          // ignore
        }
      }

      socket.on('data', (chunk: Buffer) => {
        try {
          decoder.push(chunk, handleFrame)
        } catch {
          killExecution(execId)
        }
      })

      socket.on('close', () => {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM')
          } catch {
            try {
              child.kill('SIGTERM')
            } catch {
              // ignore
            }
          }
        }
      })

      child.stdout?.on('data', (chunk: Buffer) => {
        safeWrite(socket, encodeFrame(FrameType.STDOUT, chunk))
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        safeWrite(socket, encodeFrame(FrameType.STDERR, chunk))
      })

      const finish = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string) => {
        clearInterval(keepAlive)
        if (!active.delete(execId)) return
        const prev = perUserRunning.get(spec.userId) ?? 1
        if (prev <= 1) perUserRunning.delete(spec.userId)
        else perUserRunning.set(spec.userId, prev - 1)

        record.exitCode = entry.killed ? 137 : code
        record.durationMs = Date.now() - new Date(record.startedAt).getTime()
        record.updatedAt = new Date().toISOString()
        if (!entry.killed) {
          record.status = errMsg || (code !== 0 && code !== null) ? 'failed' : 'completed'
        }
        syncExecToRedis(record, 60)
        recordRecent(record)

        if (!entry.killed) {
          if (errMsg) safeWrite(socket, encodeFrame(FrameType.ERROR, errMsg))
          safeWrite(socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: code ?? 1, signal })))
          safeEnd(socket)
        }
        drainQueue()
      }

      child.on('error', (err) => finish(127, null, err.message))
      child.on('close', (code, signal) => finish(code, signal))
    })()
  })

  const reporter = new ClusterNodeReporter({
    nodeId: opts.nodeId,
    nodeRole: 'sandbox',
    endpointUrl: opts.advertiseUrl,
    tenancyMode: 'multi',
    tier: 'shared',
    dataDir: opts.dshHome,
    bus,
    pool,
    getStatus: () => nodeStatus,
    getLiveCounts: () => ({
      activeSandboxes: active.size,
      sandboxQueued: waitQueue.length,
      activeUsers: perUserRunning.size,
      metadata: {
        bwrapAvailable: bwrapOk,
        maxConcurrentGlobal,
        maxConcurrentPerUser,
      },
    }),
  })

  if (bus) {
    bus.onControl((ev) => {
      if (ev.type === 'kill_sandbox' && (!ev.sandboxNodeId || ev.sandboxNodeId === opts.nodeId)) {
        killExecution(ev.execId)
      } else if (ev.type === 'drain_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'draining'
        void reporter.pushHeartbeat()
      } else if (ev.type === 'resume_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'online'
        void reporter.pushHeartbeat()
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
    for (const id of [...active.keys()]) killExecution(id)
    await reporter.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await bus?.close()
    await pool?.end()
  }

  return { server, close, killExecution, getActiveCount: () => active.size }
}

// Direct CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.SANDBOX_RUNNER_PORT ?? process.env.PORT ?? 4100)
  const host = process.env.SANDBOX_RUNNER_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `sandbox-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${nodeId}:${port}`
  const dshHome = process.env.DSH_HOME ?? '/var/lib/dsh-server'
  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users')

  const inst = await startSandboxRunnerServer({
    nodeId,
    host,
    port,
    advertiseUrl,
    dshHome,
    usersRoot,
    redisUrl: process.env.REDIS_URL,
    databaseUrl: process.env.DATABASE_URL,
  })
  console.log(`[sandbox-runner] ${nodeId} listening on ${host}:${port} (advertise=${advertiseUrl})`)

  const shutdown = async () => {
    console.log(`[sandbox-runner] ${nodeId} shutting down...`)
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
