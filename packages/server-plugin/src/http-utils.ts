import type { IncomingMessage, ServerResponse } from 'node:http'

export const SESSION_COOKIE_NAME = 'dsh_server_session'

export type HeaderSource =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | undefined

export function readHeader(headers: HeaderSource, name: string): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(lower) ?? undefined
  }
  const rec = headers as Readonly<Record<string, string | readonly string[] | undefined>>
  const val = rec[lower] ?? rec[name]
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return val.join('; ')
  return undefined
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!cookieHeader) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

export function extractSessionToken(
  headers: HeaderSource,
  urlInput?: string | URL,
): string | undefined {
  const cookieToken = parseCookies(readHeader(headers, 'cookie'))[SESSION_COOKIE_NAME]
  if (cookieToken) return cookieToken
  const auth = readHeader(headers, 'authorization')
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim()
    if (token) return token
  }
  if (urlInput) {
    try {
      const url = typeof urlInput === 'string' ? new URL(urlInput, 'http://localhost') : urlInput
      const qToken = url.searchParams.get('dsh_session')?.trim()
      if (qToken) return qToken
    } catch {
      // ignore malformed URL
    }
  }
  return undefined
}

export function buildSessionCookie(
  token: string,
  maxAgeSec: number,
  secure: boolean,
  crossSite = false,
): string {
  const useCrossSite = secure && crossSite
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    useCrossSite ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ]
  if (secure) {
    attrs.push('Secure')
    if (useCrossSite) {
      // CHIPS: allows session cookies inside cross-site HTTPS preview iframes while partitioned per top-level site
      attrs.push('Partitioned')
    }
  }
  return attrs.join('; ')
}

export function buildClearSessionCookie(secure: boolean, crossSite = false): string {
  const useCrossSite = secure && crossSite
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    useCrossSite ? 'SameSite=None' : 'SameSite=Lax',
    'Max-Age=0',
  ]
  if (secure) {
    attrs.push('Secure')
    if (useCrossSite) {
      attrs.push('Partitioned')
    }
  }
  return attrs.join('; ')
}

export function isRequestSecure(req: IncomingMessage): boolean {
  const proto = readHeader(req.headers, 'x-forwarded-proto')
  if (proto && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true
  const scheme = readHeader(req.headers, 'x-forwarded-scheme')
  if (scheme && scheme.split(',')[0]?.trim().toLowerCase() === 'https') return true
  const origin = readHeader(req.headers, 'origin')
  if (origin && origin.toLowerCase().startsWith('https://')) return true
  const referer = readHeader(req.headers, 'referer')
  if (referer && referer.toLowerCase().startsWith('https://')) return true
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted)
}

function isLoopbackHostHeader(hostHeader: string): boolean {
  const raw = hostHeader.trim().toLowerCase()
  if (!raw) return false
  const hostname = raw.startsWith('[')
    ? raw.slice(0, raw.indexOf(']') + 1)
    : raw.split(':')[0] ?? ''
  if (hostname === 'localhost' || hostname === '[::1]') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

function matchesTrustedHost(hostHeader: string, trustedHosts: readonly string[]): boolean {
  const raw = hostHeader.trim().toLowerCase()
  const hostname = raw.startsWith('[')
    ? raw.slice(0, raw.indexOf(']') + 1)
    : raw.split(':')[0] ?? ''
  for (const entry of trustedHosts) {
    const t = entry.trim().toLowerCase()
    if (!t) continue
    if (t === '*') return true
    if (t.startsWith('*.')) {
      const suffix = t.slice(1)
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true
    } else if (t === raw || t === hostname) {
      return true
    }
  }
  return false
}

/**
 * Request-source trust check that supports:
 * - Direct loopback access (`localhost` / `127.0.0.1` / `[::1]`)
 * - Explicitly configured `DSH_SERVER_TRUSTED_HOSTS` (including wildcard subdomains)
 * - Cloud reverse proxies & cross-site preview iframes when `allowProxyPreview` is enabled
 */
export function isTrustedServerRequest(
  headers: HeaderSource,
  trustedHosts: readonly string[],
  allowProxyPreview: boolean,
): boolean {
  const host = readHeader(headers, 'host')
  if (!host) return false
  const forwardedHost = readHeader(headers, 'x-forwarded-host')?.split(',')[0]?.trim()

  const hostTrusted =
    allowProxyPreview ||
    isLoopbackHostHeader(host) ||
    matchesTrustedHost(host, trustedHosts) ||
    (forwardedHost ? matchesTrustedHost(forwardedHost, trustedHosts) : false)

  if (!hostTrusted) return false

  if (!allowProxyPreview) {
    const origin = readHeader(headers, 'origin')
    if (origin) {
      try {
        const originHost = new URL(origin).host.toLowerCase()
        const validHosts = new Set<string>([host.toLowerCase()])
        if (forwardedHost) validHosts.add(forwardedHost.toLowerCase())
        if (!validHosts.has(originHost) && !matchesTrustedHost(originHost, trustedHosts)) {
          return false
        }
      } catch {
        return false
      }
    }
  }

  return true
}

export function getClientIp(req: IncomingMessage): string {
  const cfIp = readHeader(req.headers, 'cf-connecting-ip')?.trim()
  if (cfIp) return cfIp
  const xff = readHeader(req.headers, 'x-forwarded-for')
  if (xff) return xff.split(',')[0]?.trim() ?? ''
  return req.socket?.remoteAddress ?? ''
}

export async function readBodyBuffer(req: IncomingMessage, maxBytes = 1_048_576): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = 1_048_576,
): Promise<T> {
  const buf = await readBodyBuffer(req, maxBytes)
  if (buf.length === 0) return {} as T
  try {
    return JSON.parse(buf.toString('utf8')) as T
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 })
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(html)
}

export function sendRedirect(
  res: ServerResponse,
  location: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(302, {
    location,
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end()
}
