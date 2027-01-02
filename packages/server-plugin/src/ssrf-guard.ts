import dns from 'node:dns/promises'
import net from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { unwrapCordisService } from './user-context.js'

export class SsrfBlockedError extends Error {
  readonly code = 'WEB_BLOCKED_URL'
  constructor(message: string) {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

const BLOCKED_HOSTNAMES = new Set<string>([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
])

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b, c] = parts as [number, number, number, number]
  if (a === 0) return true // 0.0.0.0/8 "this network"
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // benchmark
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast & reserved / broadcast
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx)

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1, ::127.0.0.1, 64:ff9b::169.254.169.254)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1)
    if (net.isIP(ipv4Part) !== 4) return null
    const octets = ipv4Part.split('.').map(Number)
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const nums: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      nums.push(parseInt(tok, 16))
    }
    return nums
  }

  const left = parsePart(halves[0]!)
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parsePart(halves[1]!)
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  const v = net.isIP(ip)
  if (v === 4) return isPrivateOrReservedIpv4(ip)
  if (v === 6) {
    const g = parseIpv6Groups(ip)
    if (!g) return true
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]

    // Unspecified (::/128) & Loopback (::1/128, including non-compressed 0:0:0:0:0:0:0:1)
    const zero0to5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0
    if (zero0to5 && g6 === 0 && (g7 === 0 || g7 === 1)) return true

    // Deprecated IPv4-compatible IPv6 (::/96, e.g. ::127.0.0.1)
    if (zero0to5) {
      return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7))
    }

    // IPv4-mapped IPv6 (::ffff:0:0/96) & IPv4-translated (::ffff:0:0:0/96)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7))
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7))
    }

    // NAT64 well-known prefix (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0x0001) return true
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7))
      }
    }

    // 6to4 (2002::/16) — embeds IPv4 in groups[1..2]; block any private/reserved or tunnel abuse
    if (g0 === 0x2002) {
      return true
    }

    // Teredo tunneling (2001:0000::/32)
    if (g0 === 0x2001 && g1 === 0x0000) return true

    // Discard-only (100::/64)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true

    // Documentation (2001:db8::/32) & Benchmarking (2001:2::/48) & ORCHIDv2 (2001:20::/28)
    if (g0 === 0x2001 && (g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0) || (g1 & 0xfff0) === 0x0020)) return true

    // Unique local addresses (fc00::/7)
    if ((g0 & 0xfe00) === 0xfc00) return true

    // Link-local unicast (fe80::/10) & deprecated site-local (fec0::/10)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true

    // Multicast (ff00::/8)
    if ((g0 & 0xff00) === 0xff00) return true

    return false
  }
  return true
}

export interface SsrfCheckOptions {
  /** Custom DNS resolver override for unit tests. */
  lookupAll?: (hostname: string) => Promise<Array<{ address: string }>>
  /** Explicitly allow private hosts (e.g., disabled via `DSH_SERVER_ALLOW_PRIVATE_WEB_FETCH=true`). */
  allowPrivate?: boolean
}

/**
 * Validate that a URL targeted by `web_fetch` is strictly a public HTTP(S) destination.
 * Blocks loopback, RFC1918 private networks, link-local, AWS/GCP/Azure metadata
 * (`169.254.169.254`, `metadata.google.internal`), internal domains, and DNS rebinding
 * answers resolving to any private/reserved IP.
 */
export async function assertPublicFetchUrl(
  rawUrl: string,
  options: SsrfCheckOptions = {},
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError(`Invalid URL for web_fetch: ${rawUrl}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Blocked non-HTTP(S) URL scheme "${parsed.protocol}" in web_fetch`)
  }

  if (options.allowPrivate) return parsed

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  if (!hostname) {
    throw new SsrfBlockedError('Empty hostname in web_fetch URL')
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home.arpa')
  ) {
    throw new SsrfBlockedError(`SSRF protection blocked private/internal host "${hostname}"`)
  }

  const unbracketed = hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(unbracketed) !== 0) {
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new SsrfBlockedError(`SSRF protection blocked non-public IP address "${unbracketed}"`)
    }
    return parsed
  }

  // Resolve DNS records and reject if ANY answer points to a private/loopback/metadata IP
  const resolver =
    options.lookupAll ??
    (async (h: string) => dns.lookup(h, { all: true, verbatim: true }))

  let records: Array<{ address: string }>
  try {
    records = await resolver(hostname)
  } catch {
    // Allow DNS failure to surface normally from the fetch layer rather than masking NXDOMAIN
    return parsed
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SsrfBlockedError(
        `SSRF protection blocked "${hostname}" because DNS resolved to private/reserved IP ${rec.address}`,
      )
    }
  }

  return parsed
}

function extractUrlsFromToolArgs(args: unknown): string[] {
  const out: string[] = []
  if (!args || typeof args !== 'object') return out
  const rec = args as Record<string, unknown>
  if (typeof rec.url === 'string') out.push(rec.url)
  if (typeof rec.uri === 'string') out.push(rec.uri)
  if (Array.isArray(rec.urls)) {
    for (const u of rec.urls) {
      if (typeof u === 'string') out.push(u)
    }
  }
  return out
}

export class WebFetchBusyError extends Error {
  readonly code = 'WEB_FETCH_RATE_LIMITED'
  constructor(message: string) {
    super(message)
    this.name = 'WebFetchBusyError'
  }
}

export interface WebFetchConcurrencyLimiterOptions {
  /** Max concurrent outbound `web_fetch` calls across the entire Worker process (default 32). */
  maxGlobal?: number
  /** Max concurrent outbound `web_fetch` calls per tenant user (default 4). */
  maxPerUser?: number
  /** Max queued waiters before fast-failing with `WebFetchBusyError` (default 64). */
  maxQueued?: number
  /** Max queued waiters per tenant user so one tenant cannot starve the global queue (default `max(maxPerUser * 2, 8)`). */
  maxQueuedPerUser?: number
  /** Max time a queued `web_fetch` may wait before failing with `WebFetchBusyError` (default 10_000ms). */
  queueTimeoutMs?: number
}

interface WebFetchWaiter {
  userId: string
  resolve: (release: () => void) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  signal?: AbortSignal
  onAbort?: () => void
  settled: boolean
}

function readPositiveIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

/**
 * Worker-wide + per-User concurrency limiter for `ctx.web.fetch` (`INV-U7`).
 * Protects high-density Workers (250+ concurrent research/finance sessions) from outbound
 * socket/buffer OOM storms while preserving per-user fairness and AbortSignal cancellation.
 */
export class WebFetchConcurrencyLimiter {
  private readonly maxGlobal: number
  private readonly maxPerUser: number
  private readonly maxQueued: number
  private readonly maxQueuedPerUser: number
  private readonly queueTimeoutMs: number
  private activeGlobal = 0
  private readonly activeByUser = new Map<string, number>()
  private readonly queuedByUser = new Map<string, number>()
  private readonly waiters: WebFetchWaiter[] = []
  private totalRejected = 0

  constructor(opts: WebFetchConcurrencyLimiterOptions = {}) {
    this.maxGlobal = Math.max(
      1,
      Math.floor(opts.maxGlobal ?? readPositiveIntEnv('DSH_WEB_FETCH_MAX_CONCURRENCY', 32, 1, 256)),
    )
    this.maxPerUser = Math.max(
      1,
      Math.min(
        this.maxGlobal,
        Math.floor(opts.maxPerUser ?? readPositiveIntEnv('DSH_WEB_FETCH_MAX_PER_USER', 4, 1, 64)),
      ),
    )
    this.maxQueued = Math.max(
      0,
      Math.floor(opts.maxQueued ?? readPositiveIntEnv('DSH_WEB_FETCH_MAX_QUEUED', 64, 0, 512)),
    )
    const defaultPerUserQueue = Math.min(this.maxQueued, Math.max(this.maxPerUser * 2, 8))
    this.maxQueuedPerUser = Math.max(
      0,
      Math.min(
        this.maxQueued,
        Math.floor(
          opts.maxQueuedPerUser ??
            readPositiveIntEnv('DSH_WEB_FETCH_MAX_QUEUED_PER_USER', defaultPerUserQueue, 0, 256),
        ),
      ),
    )
    this.queueTimeoutMs = Math.max(
      50,
      Math.floor(opts.queueTimeoutMs ?? readPositiveIntEnv('DSH_WEB_FETCH_QUEUE_TIMEOUT_MS', 10_000, 50, 120_000)),
    )
  }

  private decrementQueued(userId: string): void {
    const prev = this.queuedByUser.get(userId) ?? 0
    if (prev <= 1) this.queuedByUser.delete(userId)
    else this.queuedByUser.set(userId, prev - 1)
  }

  private canAdmit(userId: string): boolean {
    return this.activeGlobal < this.maxGlobal && (this.activeByUser.get(userId) ?? 0) < this.maxPerUser
  }

  private makeRelease(userId: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeGlobal = Math.max(0, this.activeGlobal - 1)
      const prev = this.activeByUser.get(userId) ?? 0
      if (prev <= 1) this.activeByUser.delete(userId)
      else this.activeByUser.set(userId, prev - 1)
      this.pumpWaiters()
    }
  }

  private pumpWaiters(): void {
    if (this.waiters.length === 0 || this.activeGlobal >= this.maxGlobal) return
    for (let i = 0; i < this.waiters.length && this.activeGlobal < this.maxGlobal; ) {
      const w = this.waiters[i]!
      if (w.settled) {
        this.waiters.splice(i, 1)
        continue
      }
      if (!this.canAdmit(w.userId)) {
        i++
        continue
      }
      this.waiters.splice(i, 1)
      w.settled = true
      this.decrementQueued(w.userId)
      clearTimeout(w.timer)
      if (w.signal && w.onAbort) {
        w.signal.removeEventListener('abort', w.onAbort)
      }
      this.activeGlobal += 1
      this.activeByUser.set(w.userId, (this.activeByUser.get(w.userId) ?? 0) + 1)
      w.resolve(this.makeRelease(w.userId))
    }
  }

  async acquire(userId: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      const err = new Error('web_fetch aborted before acquiring concurrency slot')
      err.name = 'AbortError'
      throw err
    }
    if (this.canAdmit(userId)) {
      this.activeGlobal += 1
      this.activeByUser.set(userId, (this.activeByUser.get(userId) ?? 0) + 1)
      return this.makeRelease(userId)
    }
    const userQueued = this.queuedByUser.get(userId) ?? 0
    if (this.waiters.length >= this.maxQueued || userQueued >= this.maxQueuedPerUser) {
      this.totalRejected += 1
      throw new WebFetchBusyError(
        `web_fetch queue full (user=${userId}, active=${this.activeGlobal}/${this.maxGlobal}, queued=${this.waiters.length}/${this.maxQueued}, userQueued=${userQueued}/${this.maxQueuedPerUser}); retry shortly`,
      )
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: WebFetchWaiter = {
        userId,
        resolve,
        reject,
        signal,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return
          waiter.settled = true
          this.decrementQueued(userId)
          const idx = this.waiters.indexOf(waiter)
          if (idx !== -1) this.waiters.splice(idx, 1)
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort)
          }
          this.totalRejected += 1
          reject(
            new WebFetchBusyError(
              `web_fetch concurrency limit reached (user=${userId}, active=${this.activeGlobal}/${this.maxGlobal}); retry shortly`,
            ),
          )
        }, this.queueTimeoutMs),
      }
      waiter.timer.unref()
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return
          waiter.settled = true
          this.decrementQueued(userId)
          clearTimeout(waiter.timer)
          const idx = this.waiters.indexOf(waiter)
          if (idx !== -1) this.waiters.splice(idx, 1)
          const err = new Error('web_fetch aborted while waiting for concurrency slot')
          err.name = 'AbortError'
          reject(err)
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.queuedByUser.set(userId, userQueued + 1)
      this.waiters.push(waiter)
    })
  }

  getStats(): {
    activeGlobal: number
    maxGlobal: number
    maxPerUser: number
    queued: number
    totalRejected: number
  } {
    return {
      activeGlobal: this.activeGlobal,
      maxGlobal: this.maxGlobal,
      maxPerUser: this.maxPerUser,
      queued: this.waiters.length,
      totalRejected: this.totalRejected,
    }
  }
}

let defaultWebFetchLimiter: WebFetchConcurrencyLimiter | null = null

export function getDefaultWebFetchLimiter(): WebFetchConcurrencyLimiter {
  if (!defaultWebFetchLimiter) {
    defaultWebFetchLimiter = new WebFetchConcurrencyLimiter()
  }
  return defaultWebFetchLimiter
}

export interface InstallSsrfGuardOptions {
  /** Tenant user ID used for per-user outbound `web_fetch` concurrency fairness. */
  userId?: string
  /** Optional custom concurrency limiter (defaults to Worker-wide singleton). */
  concurrencyLimiter?: WebFetchConcurrencyLimiter
  /** Override `DSH_SERVER_ALLOW_PRIVATE_WEB_FETCH` for deterministic tests. */
  allowPrivate?: boolean
  /** Custom DNS resolver override for deterministic unit tests. */
  lookupAll?: SsrfCheckOptions['lookupAll']
}

/**
 * Install dual-layer SSRF protection + bounded outbound concurrency guard into DSH 0.4.0:
 * 1. `tools/pre-execute` waterfall denying any `web_fetch` call targeting private/loopback/metadata hosts.
 * 2. Direct wrapper on `ctx.web.fetch` (when mounted) enforcing both SSRF policy and Worker/per-user concurrency limits (`INV-U7`).
 */
export function installSsrfGuard(ctx: Context, opts: InstallSsrfGuardOptions = {}): void {
  const allowPrivate =
    opts.allowPrivate ?? process.env.DSH_SERVER_ALLOW_PRIVATE_WEB_FETCH === 'true'
  const userId = opts.userId ?? 'anonymous'
  const limiter = opts.concurrencyLimiter ?? getDefaultWebFetchLimiter()

  const on = (
    ctx as unknown as {
      on?: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => () => void
    }
  ).on

  if (!allowPrivate && typeof on === 'function') {
    on.call(
      ctx,
      'tools/pre-execute',
      async (
        exec: { name?: string; args?: unknown },
        next: () => Promise<{ kind: string; reason?: string }>,
      ) => {
        if (exec?.name === 'web_fetch' || exec?.name === 'webFetch') {
          const urls = extractUrlsFromToolArgs(exec.args)
          for (const rawUrl of urls) {
            try {
              await assertPublicFetchUrl(rawUrl, { lookupAll: opts.lookupAll })
            } catch (err) {
              return {
                kind: 'deny',
                reason: err instanceof Error ? err.message : 'SSRF blocked private destination',
              }
            }
          }
        }
        return next()
      },
      { prepend: true },
    )
  }

  const injectFn = (ctx as unknown as { inject?: (deps: string[], cb: (c: Context) => void) => void }).inject
  if (typeof injectFn === 'function') {
    injectFn.call(ctx, ['web'], (webCtx: Context) => {
      const rawWebSvc = (webCtx as unknown as { get?: (k: string) => unknown }).get?.('web') as
        | { fetch?: (req: unknown, ...rest: unknown[]) => Promise<unknown> }
        | undefined
      const webSvc = rawWebSvc ? unwrapCordisService(rawWebSvc) : undefined
      if (!webSvc || typeof webSvc.fetch !== 'function') return
      const origFetch = webSvc.fetch.bind(webSvc)
      webSvc.fetch = async (req: unknown, ...rest: unknown[]) => {
        if (!allowPrivate) {
          const url =
            typeof req === 'string'
              ? req
              : req && typeof req === 'object' && typeof (req as { url?: unknown }).url === 'string'
                ? String((req as { url: string }).url)
                : undefined
          if (url) {
            await assertPublicFetchUrl(url, { lookupAll: opts.lookupAll })
          }
        }
        const signal = rest[0] instanceof AbortSignal ? rest[0] : undefined
        const release = await limiter.acquire(userId, signal)
        try {
          return await origFetch(req, ...rest)
        } finally {
          release()
        }
      }
      webCtx.effect(() => () => {
        webSvc.fetch = origFetch
      })
    })
  }
}
