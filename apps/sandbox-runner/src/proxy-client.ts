#!/usr/bin/env node
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServiceAuthHeaders, RedisClusterBus } from '@dsh-server/cluster-core'
import { encodeFrame, FrameDecoder, FrameType, type SandboxStreamSpec } from './protocol.js'

/**
 * Worker-side thin streaming proxy binary invoked directly by DSH's `ctx.sandbox.confine()`.
 *
 * The Worker container itself holds ZERO `bwrap` / `SYS_ADMIN` privileges. Instead, every
 * confined command (`bash`, `bash-persistent`, etc.) spawns this proxy, which picks a healthy
 * remote Sandbox Pool node (via Redis or `DSH_SANDBOX_POOL_URL`) and streams stdin/stdout/stderr
 * + signals + exit codes full-duplex over a raw Upgrade tunnel.
 */

function parseArgs(argv: string[]) {
  let mode: 'read-only' | 'workspace-write' = 'read-only'
  let userId = process.env.DSH_TENANT_USER_ID ?? ''
  let username = process.env.DSH_TENANT_USERNAME ?? ''
  let sessionId = process.env.DSH_TENANT_SESSION_ID ?? ''
  let workspaceRoot = ''
  let allowNetwork = process.env.DSH_SANDBOX_ALLOW_NETWORK === 'true'
  let sandboxUrl = process.env.DSH_SANDBOX_POOL_URL ?? ''
  let cmdIndex = -1

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      cmdIndex = i + 1
      break
    }
    if (a === '--bind' && i + 2 < argv.length) {
      mode = 'workspace-write'
      workspaceRoot = argv[i + 1]!
      i += 2
    } else if (a === '--mode' && i + 1 < argv.length) {
      mode = argv[i + 1] === 'workspace-write' ? 'workspace-write' : 'read-only'
      i += 1
    } else if (a === '--user' && i + 1 < argv.length) {
      userId = argv[i + 1]!
      i += 1
    } else if (a === '--username' && i + 1 < argv.length) {
      username = argv[i + 1]!
      i += 1
    } else if (a === '--session' && i + 1 < argv.length) {
      sessionId = argv[i + 1]!
      i += 1
    } else if (a === '--workspace' && i + 1 < argv.length) {
      workspaceRoot = argv[i + 1]!
      i += 1
    } else if (a === '--sandbox-url' && i + 1 < argv.length) {
      sandboxUrl = argv[i + 1]!
      i += 1
    } else if (a === '--allow-network') {
      allowNetwork = true
    }
  }

  const cmd = cmdIndex >= 0 ? argv.slice(cmdIndex) : []
  return { mode, userId, username, sessionId, workspaceRoot, allowNetwork, sandboxUrl, cmd }
}

function inferUserIdFromPath(targetPath: string, usersRoot: string): { userId: string; ws: string } | null {
  const rootCanon = path.resolve(usersRoot)
  const cand = path.resolve(targetPath)
  if (!cand.startsWith(`${rootCanon}${path.sep}`)) return null
  const rel = cand.slice(rootCanon.length + 1)
  const uid = rel.split(path.sep)[0]
  if (!uid || uid === '.' || uid === '..') return null
  return { userId: uid, ws: path.join(rootCanon, uid, 'workspace') }
}

async function resolveSandboxEndpoint(staticUrl: string): Promise<string> {
  if (staticUrl) return staticUrl
  const redisUrl = process.env.REDIS_URL
  if (redisUrl) {
    const bus = new RedisClusterBus(redisUrl)
    try {
      const node = await bus.pickSandboxNode()
      if (node) return node.endpointUrl
    } finally {
      await bus.close()
    }
  }
  return 'http://127.0.0.1:4100'
}

export async function runSandboxProxy(rawArgv: string[]): Promise<number> {
  const parsed = parseArgs(rawArgv)
  if (parsed.cmd.length === 0) {
    process.stderr.write('dsh-sandbox-proxy: missing command after --\n')
    return 126
  }
  // Allow DSH startup capability probe (`true`) to pass fast
  if (parsed.cmd.length === 1 && parsed.cmd[0] === 'true') {
    return 0
  }

  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(process.env.DSH_HOME ?? '/var/lib/dsh-server', 'users')
  const cwd = process.cwd()
  if (!parsed.userId) {
    const inferred =
      (parsed.workspaceRoot ? inferUserIdFromPath(parsed.workspaceRoot, usersRoot) : null) ??
      inferUserIdFromPath(cwd, usersRoot)
    if (!inferred) {
      process.stderr.write(`dsh-sandbox-proxy: refusing execution outside user workspace (${cwd})\n`)
      return 126
    }
    parsed.userId = inferred.userId
    if (!parsed.workspaceRoot) parsed.workspaceRoot = inferred.ws
  }

  const endpoint = await resolveSandboxEndpoint(parsed.sandboxUrl)
  const target = new URL('/internal/sandbox/stream', endpoint)
  const spec: SandboxStreamSpec = {
    userId: parsed.userId,
    username: parsed.username || undefined,
    sessionId: parsed.sessionId || undefined,
    mode: parsed.mode,
    workspaceRoot: parsed.workspaceRoot || path.join(path.resolve(usersRoot), parsed.userId, 'workspace'),
    cwd,
    allowNetwork: parsed.allowNetwork,
    argv: parsed.cmd,
  }

  const specHeader = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
  const authHeaders = buildServiceAuthHeaders()

  return await new Promise<number>((resolve) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80,
      path: target.pathname,
      method: 'GET',
      headers: {
        connection: 'Upgrade',
        upgrade: 'dsh-sandbox',
        'x-dsh-sandbox-spec': specHeader,
        'x-dsh-sandbox-cwd-b64': Buffer.from(cwd, 'utf8').toString('base64'),
        ...authHeaders,
      },
    })

    let settled = false
    const done = (code: number) => {
      if (settled) return
      settled = true
      process.stdin.pause()
      resolve(code)
    }

    req.on('response', (res) => {
      process.stderr.write(`dsh-sandbox-proxy: remote sandbox rejected stream with HTTP ${res.statusCode}\n`)
      res.resume()
      done(126)
    })

    req.on('error', (err) => {
      process.stderr.write(`dsh-sandbox-proxy: failed to connect to sandbox pool (${endpoint}): ${err.message}\n`)
      done(126)
    })

    req.on('upgrade', (_res, socket, head) => {
      const decoder = new FrameDecoder()
      const handleFrame = (type: number, payload: Buffer) => {
        if (type === FrameType.STDOUT) {
          process.stdout.write(payload)
        } else if (type === FrameType.STDERR) {
          process.stderr.write(payload)
        } else if (type === FrameType.ERROR) {
          process.stderr.write(`dsh-sandbox: ${payload.toString('utf8')}\n`)
        } else if (type === FrameType.EXIT) {
          try {
            const info = JSON.parse(payload.toString('utf8')) as { code?: number }
            socket.end()
            done(typeof info.code === 'number' ? info.code : 1)
          } catch {
            socket.end()
            done(1)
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
        } catch (err) {
          process.stderr.write(`dsh-sandbox-proxy: frame decode error: ${err instanceof Error ? err.message : String(err)}\n`)
          socket.destroy()
          done(1)
        }
      })

      socket.on('close', () => done(1))
      socket.on('error', () => done(1))

      process.stdin.on('data', (chunk: Buffer | string) => {
        if (!socket.destroyed) {
          socket.write(encodeFrame(FrameType.STDIN, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        }
      })
      process.stdin.on('end', () => {
        if (!socket.destroyed) socket.write(encodeFrame(FrameType.STDIN_EOF))
      })
      process.stdin.resume()

      const forwardSig = (sig: NodeJS.Signals) => {
        if (!socket.destroyed) socket.write(encodeFrame(FrameType.SIGNAL, sig))
      }
      process.on('SIGTERM', () => forwardSig('SIGTERM'))
      process.on('SIGINT', () => forwardSig('SIGINT'))
    })

    req.end()
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runSandboxProxy(process.argv.slice(2))
  process.exit(code)
}
