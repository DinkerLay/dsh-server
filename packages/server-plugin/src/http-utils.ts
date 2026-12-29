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

export function extractSessionToken(headers: HeaderSource): string | undefined {
  const cookieToken = parseCookies(readHeader(headers, 'cookie'))[SESSION_COOKIE_NAME]
  if (cookieToken) return cookieToken
  const auth = readHeader(headers, 'authorization')
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim()
    if (token) return token
  }
  return undefined
}

export function buildSessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function buildClearSessionCookie(secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export function isRequestSecure(req: IncomingMessage): boolean {
  const proto = readHeader(req.headers, 'x-forwarded-proto')
  if (proto && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted)
}

export function getClientIp(req: IncomingMessage): string {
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
