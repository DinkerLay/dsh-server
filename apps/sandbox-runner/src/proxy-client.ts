#!/usr/bin/env node
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildServiceAuthHeaders,
  classifySandboxExecClass,
  classifySandboxProfile,
  parseSandboxExecClass,
  RedisClusterBus,
  type SandboxExecClass,
  type SandboxProfile,
} from '@dsh-server/cluster-core'
import { encodeFrame, FrameDecoder, FrameType, type SandboxStreamSpec } from './protocol.js'

/**
 * Worker-side streaming proxy fallback invoked by DSH's `ctx.sandbox.confine()`
 * when the native POSIX C binary (`dsh-sandbox-proxy`) is unavailable.
 *
 * Supports two-pass cross-node work-stealing spillover across ordered candidates:
 *   - Pass 1 (when >1 candidates): sends `X-Dsh-Overflow-Probe: 1` to grab an immediately
 *     free slot on any candidate node (<1ms hop on 503 busy / 429 full / connect error).
 *   - Pass 2 (fair queue admission): if every candidate is currently busy, connects without
 *     the probe header to the least-loaded non-full candidate and waits fairly in its RR queue.
 */

function parseArgs(argv: string[]) {
  let mode: 'read-only' | 'workspace-write' = 'read-only'
  let userId = process.env.DSH_TENANT_USER_ID ?? ''
  let username = process.env.DSH_TENANT_USERNAME ?? ''
  let sessionId = process.env.DSH_TENANT_SESSION_ID ?? ''
  let workspaceRoot = ''
  let allowNetwork = process.env.DSH_SANDBOX_ALLOW_NETWORK === 'true'
  let sandboxUrl = process.env.DSH_SANDBOX_POOL_URL ?? ''
  let sandboxUrls: string[] = []
  let profile: SandboxProfile | undefined
  let execClass: SandboxExecClass | undefined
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
    } else if (a === '--profile' && i + 1 < argv.length) {
      const p = argv[i + 1]!.trim().toLowerCase()
      if (p === 'light' || p === 'heavy' || p === 'unified') profile = p
      i += 1
    } else if (a === '--exec-class' && i + 1 < argv.length) {
      execClass = parseSandboxExecClass(argv[i + 1]!)
      i += 1
    } else if (a === '--sandbox-url' && i + 1 < argv.length) {
      sandboxUrl = argv[i + 1]!
      i += 1
    } else if (a === '--sandbox-urls' && i + 1 < argv.length) {
      sandboxUrls = argv[i + 1]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      i += 1
    } else if (a === '--allow-network') {
      allowNetwork = true
    }
  }

  const cmd = cmdIndex >= 0 ? argv.slice(cmdIndex) : []
  return { mode, userId, username, sessionId, workspaceRoot, allowNetwork, sandboxUrl, sandboxUrls, profile, execClass, cmd }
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

async function resolveSandboxEndpoints(
  explicitUrls: readonly string[],
  staticUrl: string,
  profile: SandboxProfile,
  execClass?: SandboxExecClass,
): Promise<string[]> {
  if (explicitUrls.length > 0) return [...explicitUrls]
  if (staticUrl) {
    return staticUrl
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const redisUrl = process.env.REDIS_URL
  if (redisUrl) {
    const bus = new RedisClusterBus(redisUrl)
    try {
      const allowLightFallbackToHeavy =
        (process.env.DSH_SANDBOX_LIGHT_SPILLOVER_HEAVY ?? 'false').trim().toLowerCase() === 'true'
      const nodes = await bus.pickSandboxCandidates({ profile, execClass, allowLightFallbackToHeavy })
      if (nodes.length > 0) return nodes.map((n) => n.endpointUrl)
      if (profile === 'heavy') {
        throw new Error('No online heavy sandbox nodes available in Redis cluster bus')
      }
      if (profile === 'unified') {
        throw new Error('No online sandbox nodes available in Redis cluster bus (profile=unified)')
      }
    } finally {
      await bus.close()
    }
  }
  return ['http://127.0.0.1:4100']
}

type AttemptOutcome =
  | { kind: 'done'; code: number }
  | { kind: 'retryable'; status?: number; retryAfterMs?: number; reason: string }
  | { kind: 'fatal'; code: number; reason: string }

function getHandshakeTimeoutMs(): number {
  const raw = Number(process.env.DSH_SANDBOX_HANDSHAKE_TIMEOUT_MS ?? 2_500)
  return Number.isFinite(raw) && raw >= 200 && raw <= 15_000 ? Math.floor(raw) : 2_500
}

function getRetryBudgetMs(): number {
  const raw = process.env.DSH_SANDBOX_RETRY_BUDGET_MS
  if (raw === undefined || raw.trim() === '') return 25_000
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 25_000
  return Math.min(120_000, Math.floor(n))
}

function parseRetryAfterHeaderMs(headers: http.IncomingHttpHeaders): number | undefined {
  const rawMs = headers['x-dsh-retry-after-ms']
  if (typeof rawMs === 'string' && rawMs.trim()) {
    const n = Number(rawMs.trim())
    if (Number.isFinite(n) && n >= 50) return Math.min(10_000, Math.round(n))
  }
  const rawSec = headers['retry-after']
  if (typeof rawSec === 'string' && rawSec.trim()) {
    const s = Number(rawSec.trim())
    if (Number.isFinite(s) && s > 0) return Math.min(10_000, Math.round(s * 1_000))
  }
  return undefined
}

function parseEndpointUrl(raw: string): URL | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const u = new URL('/internal/sandbox/stream', normalized)
    if (!u.hostname) return null
    return u
  } catch {
    return null
  }
}

function drainStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || stream.writableEnded) {
      resolve()
      return
    }
    stream.write('', () => resolve())
  })
}

async function tryEndpointOnce(params: {
  endpoint: string
  specHeader: string
  cwdB64: string
  probeOnly: boolean
}): Promise<AttemptOutcome> {
  const target = parseEndpointUrl(params.endpoint)
  if (!target) {
    return { kind: 'fatal', code: 126, reason: `invalid endpoint URL (${params.endpoint})` }
  }
  const authHeaders = buildServiceAuthHeaders()
  const handshakeTimeoutMs = getHandshakeTimeoutMs()

  return await new Promise<AttemptOutcome>((resolve) => {
    const hostname =
      target.hostname.startsWith('[') && target.hostname.endsWith(']')
        ? target.hostname.slice(1, -1)
        : target.hostname
    const req = http.request({
      hostname,
      port: target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80,
      path: target.pathname,
      method: 'GET',
      agent: false,
      headers: {
        connection: 'Upgrade',
        upgrade: 'dsh-sandbox',
        'x-dsh-sandbox-spec': params.specHeader,
        'x-dsh-sandbox-cwd-b64': params.cwdB64,
        ...(params.probeOnly ? { 'x-dsh-overflow-probe': '1' } : {}),
        ...authHeaders,
      },
    })

    let settled = false
    let cleanupListeners: (() => void) | null = null
    const hsTimer = setTimeout(() => {
      req.destroy(new Error(`handshake timeout after ${handshakeTimeoutMs}ms`))
    }, handshakeTimeoutMs)
    hsTimer.unref()

    const clearHsTimer = () => clearTimeout(hsTimer)

    const finish = (outcome: AttemptOutcome) => {
      if (settled) return
      settled = true
      clearHsTimer()
      if (cleanupListeners) {
        const fn = cleanupListeners
        cleanupListeners = null
        fn()
      }
      if (outcome.kind === 'done' || outcome.kind === 'fatal') {
        process.stdin.pause()
      }
      if (outcome.kind === 'done') {
        void Promise.all([drainStream(process.stdout), drainStream(process.stderr)]).then(() => resolve(outcome))
      } else {
        resolve(outcome)
      }
    }

    req.on('response', (res) => {
      clearHsTimer()
      const status = res.statusCode ?? 0
      const retryableHdr = String(res.headers['x-dsh-retryable'] ?? '').trim() === '1'
      const reasonHdr = String(res.headers['x-dsh-queue-reason'] ?? '')
      const retryAfterMs = parseRetryAfterHeaderMs(res.headers)
      res.resume()
      req.destroy()
      if (retryableHdr || status === 503 || status === 429 || status === 409) {
        finish({
          kind: 'retryable',
          status,
          retryAfterMs,
          reason: `HTTP ${status}${reasonHdr ? ` (${reasonHdr})` : ''}`,
        })
      } else {
        finish({ kind: 'fatal', code: 126, reason: `HTTP ${status}` })
      }
    })

    req.on('error', (err) => {
      clearHsTimer()
      finish({ kind: 'retryable', reason: `connect error (${err.message})` })
    })

    req.on('upgrade', (_res, socket, head) => {
      clearHsTimer()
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
            finish({ kind: 'done', code: typeof info.code === 'number' ? info.code : 1 })
          } catch {
            socket.end()
            finish({ kind: 'done', code: 1 })
          }
        }
      }

      if (head.length > 0) {
        try {
          decoder.push(head, handleFrame)
        } catch (err) {
          process.stderr.write(`dsh-sandbox-proxy: frame decode error: ${err instanceof Error ? err.message : String(err)}\n`)
          socket.destroy()
          finish({ kind: 'done', code: 1 })
          return
        }
      }
      if (settled) return

      const onStdinData = (chunk: Buffer | string) => {
        if (!socket.destroyed) {
          socket.write(encodeFrame(FrameType.STDIN, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        }
      }
      const onStdinEnd = () => {
        if (!socket.destroyed) socket.write(encodeFrame(FrameType.STDIN_EOF))
      }
      const onSigTerm = () => {
        if (!socket.destroyed) socket.write(encodeFrame(FrameType.SIGNAL, 'SIGTERM'))
      }
      const onSigInt = () => {
        if (!socket.destroyed) socket.write(encodeFrame(FrameType.SIGNAL, 'SIGINT'))
      }

      cleanupListeners = () => {
        process.stdin.off('data', onStdinData)
        process.stdin.off('end', onStdinEnd)
        process.off('SIGTERM', onSigTerm)
        process.off('SIGINT', onSigInt)
      }

      socket.on('data', (chunk: Buffer) => {
        try {
          decoder.push(chunk, handleFrame)
        } catch (err) {
          process.stderr.write(`dsh-sandbox-proxy: frame decode error: ${err instanceof Error ? err.message : String(err)}\n`)
          socket.destroy()
          finish({ kind: 'done', code: 1 })
        }
      })

      socket.on('close', () => finish({ kind: 'done', code: 1 }))
      socket.on('error', () => finish({ kind: 'done', code: 1 }))

      process.stdin.on('data', onStdinData)
      process.stdin.on('end', onStdinEnd)
      process.on('SIGTERM', onSigTerm)
      process.on('SIGINT', onSigInt)
      process.stdin.resume()
    })

    req.end()
  })
}

export async function runSandboxProxy(rawArgv: string[]): Promise<number> {
  const parsed = parseArgs(rawArgv)
  if (parsed.cmd.length === 0) {
    process.stderr.write('dsh-sandbox-proxy: missing command after --\n')
    return 126
  }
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

  const effectiveProfile =
    parsed.profile ??
    classifySandboxProfile(parsed.cmd, {
      mode: parsed.mode,
      forceProfile: process.env.DSH_SANDBOX_FORCE_PROFILE,
    })

  const effectiveExecClass =
    parsed.execClass ??
    classifySandboxExecClass(parsed.cmd, {
      mode: parsed.mode,
      forceClass: process.env.DSH_SANDBOX_FORCE_EXEC_CLASS,
    })

  let endpoints: string[]
  try {
    endpoints = await resolveSandboxEndpoints(parsed.sandboxUrls, parsed.sandboxUrl, effectiveProfile, effectiveExecClass)
  } catch (err) {
    process.stderr.write(`dsh-sandbox-proxy: ${err instanceof Error ? err.message : String(err)}\n`)
    return 126
  }

  const spec: SandboxStreamSpec = {
    userId: parsed.userId,
    username: parsed.username || undefined,
    sessionId: parsed.sessionId || undefined,
    profile: effectiveProfile,
    execClass: effectiveExecClass,
    mode: parsed.mode,
    workspaceRoot: parsed.workspaceRoot || path.join(path.resolve(usersRoot), parsed.userId, 'workspace'),
    cwd,
    allowNetwork: parsed.allowNetwork,
    argv: parsed.cmd,
  }
  const specHeader = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
  const cwdB64 = Buffer.from(cwd, 'utf8').toString('base64')

  const retryBudgetMs = getRetryBudgetMs()
  const retryDeadlineMs = Date.now() + retryBudgetMs
  let lastErr = 'no sandbox candidates available'
  let abortedBySignal = 0

  const sleepInterruptible = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (abortedBySignal > 0) {
        resolve(false)
        return
      }
      const onSig = (sig: NodeJS.Signals) => {
        abortedBySignal = sig === 'SIGINT' ? 2 : 15
        cleanup()
        resolve(false)
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve(true)
      }, Math.max(0, ms))
      const cleanup = () => {
        clearTimeout(timer)
        process.off('SIGINT', onSig)
        process.off('SIGTERM', onSig)
      }
      process.once('SIGINT', onSig)
      process.once('SIGTERM', onSig)
    })

  let lastRoundAllBusy = false
  for (let round = 0; round < 100; round++) {
    let sawTransientBackpressure = false
    let roundSawBusy = false
    let roundSawNonBusy = false
    let minRetryAfterMs = 0

    // Pass 1 (Fast Work-Stealing Probe): when multiple candidates exist, probe for an immediately free slot first.
    if (endpoints.length > 1) {
      for (const ep of endpoints) {
        const res = await tryEndpointOnce({ endpoint: ep, specHeader, cwdB64, probeOnly: true })
        if (res.kind === 'done') return res.code
        if (res.kind === 'fatal') {
          process.stderr.write(`dsh-sandbox-proxy: remote sandbox (${ep}) rejected stream: ${res.reason}\n`)
          return res.code
        }
        lastErr = `${ep}: ${res.reason}`
      }
    }

    // Pass 2 (Fair Queue Admission): enter the least-loaded non-full candidate's per-user RR queue.
    for (const ep of endpoints) {
      const res = await tryEndpointOnce({ endpoint: ep, specHeader, cwdB64, probeOnly: false })
      if (res.kind === 'done') return res.code
      if (res.kind === 'fatal') {
        process.stderr.write(`dsh-sandbox-proxy: remote sandbox (${ep}) rejected stream: ${res.reason}\n`)
        return res.code
      }
      lastErr = `${ep}: ${res.reason}`
      if (res.status === 429 || res.status === 503) {
        roundSawBusy = true
      } else {
        roundSawNonBusy = true
      }
      if (res.status !== 409) {
        sawTransientBackpressure = true
        if (res.retryAfterMs && (minRetryAfterMs === 0 || res.retryAfterMs < minRetryAfterMs)) {
          minRetryAfterMs = res.retryAfterMs
        }
      }
    }

    lastRoundAllBusy = roundSawBusy && !roundSawNonBusy
    const remMs = retryDeadlineMs - Date.now()
    if (!sawTransientBackpressure || retryBudgetMs <= 0 || remMs <= 50) {
      break
    }
    const expMs = Math.min(6_000, 500 * 2 ** Math.min(round, 4))
    const baseMs = Math.max(expMs, minRetryAfterMs)
    const jitterMs = Math.floor(Math.random() * Math.max(50, Math.floor(baseMs * 0.3)))
    const delayMs = Math.min(remMs, baseMs + jitterMs)
    const ok = await sleepInterruptible(delayMs)
    if (!ok) {
      return 128 + (abortedBySignal || 15)
    }
  }

  if (lastRoundAllBusy) {
    process.stderr.write(
      `dsh-sandbox-busy: Sandbox runner queue full / overloaded (${endpoints.length} candidate(s) busy; ${lastErr})\n`,
    )
    return 75
  }
  process.stderr.write(`dsh-sandbox-proxy: all sandbox candidates (${endpoints.length}) unavailable (${lastErr})\n`)
  return 126
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runSandboxProxy(process.argv.slice(2))
  process.exitCode = code
}
