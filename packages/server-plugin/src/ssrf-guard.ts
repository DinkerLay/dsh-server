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

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  const v = net.isIP(ip)
  if (v === 4) return isPrivateOrReservedIpv4(ip)
  if (v === 6) {
    if (ip === '::' || ip === '::1') return true
    // IPv4-mapped IPv6 `::ffff:127.0.0.1` or `::ffff:7f00:1`
    if (ip.startsWith('::ffff:')) {
      const rest = ip.slice(7)
      if (net.isIP(rest) === 4) return isPrivateOrReservedIpv4(rest)
      const hexParts = rest.split(':')
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0]!, 16)
        const lo = parseInt(hexParts[1]!, 16)
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
          return isPrivateOrReservedIpv4(mapped)
        }
      }
      return true
    }
    // Unique local fc00::/7 (fc.. / fd..)
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true
    // Multicast ff00::/8
    if (ip.startsWith('ff')) return true
    // Discard / documentation / Teredo / 6to4 private prefixes
    if (ip.startsWith('100::') || ip.startsWith('2001:db8:')) return true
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

/**
 * Install dual-layer SSRF protection into DSH 0.4.0:
 * 1. `tools/pre-execute` waterfall denying any `web_fetch` call targeting private/loopback/metadata hosts.
 * 2. Direct wrapper on `ctx.web.fetch` (when mounted) so non-tool internal callers also respect the policy.
 */
export function installSsrfGuard(ctx: Context): void {
  const allowPrivate = process.env.DSH_SERVER_ALLOW_PRIVATE_WEB_FETCH === 'true'
  if (allowPrivate) return

  const on = (
    ctx as unknown as {
      on?: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => () => void
    }
  ).on

  if (typeof on === 'function') {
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
              await assertPublicFetchUrl(rawUrl)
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
        const url =
          typeof req === 'string'
            ? req
            : req && typeof req === 'object' && typeof (req as { url?: unknown }).url === 'string'
              ? String((req as { url: string }).url)
              : undefined
        if (url) {
          await assertPublicFetchUrl(url)
        }
        return origFetch(req, ...rest)
      }
      webCtx.effect(() => () => {
        webSvc.fetch = origFetch
      })
    })
  }
}
