import crypto from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

export interface TrustedIdentityHeaders {
  userId: string
  username: string
  role: 'admin' | 'user'
  sessionId?: string
  sessionTokenHash?: string
}

const INTERNAL_HEADER_PREFIX = 'x-dsh-'

/**
 * Strip all external client-supplied `x-dsh-*` headers at the Gateway boundary
 * so unauthenticated or low-privilege callers can never spoof internal identity
 * or service trust headers.
 */
export function stripClientInternalHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const clean: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue
    if (k.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) continue
    clean[k] = v
  }
  return clean
}

export function getInternalSecret(): string {
  const configured = (
    process.env.DSH_INTERNAL_SECRET ??
    process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET ??
    ''
  ).trim()
  if (configured.length >= 16) return configured
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'DSH_INTERNAL_SECRET (or DSH_SERVER_KEY_ENCRYPTION_SECRET) must be set to at least 16 characters when NODE_ENV=production',
    )
  }
  return configured || 'dsh-cluster-internal-dev-secret-v2'
}

function hmacSign(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  } catch {
    return false
  }
}

/** Build HMAC-signed internal trust headers forwarded from Gateway -> Worker -> Sandbox. */
export function buildInternalUserHeaders(
  identity: TrustedIdentityHeaders,
  secret = getInternalSecret(),
): Record<string, string> {
  const ts = String(Date.now())
  const sessionId = identity.sessionId ?? ''
  const sessionTokenHash = identity.sessionTokenHash ?? ''
  const canonical = `${identity.userId}|${identity.username}|${identity.role}|${sessionId}|${sessionTokenHash}|${ts}`
  return {
    'x-dsh-user-id': identity.userId,
    'x-dsh-username': identity.username,
    'x-dsh-user-role': identity.role,
    'x-dsh-session-id': sessionId,
    'x-dsh-session-hash': sessionTokenHash,
    'x-dsh-internal-ts': ts,
    'x-dsh-internal-sig': hmacSign(canonical, secret),
  }
}

/** Verify HMAC-signed internal user headers on Worker/Sandbox ingress. */
export function verifyInternalUserHeaders(
  headers: IncomingHttpHeaders,
  secret = getInternalSecret(),
  maxSkewMs = 300_000,
): TrustedIdentityHeaders | null {
  const userId = String(headers['x-dsh-user-id'] ?? '').trim()
  const username = String(headers['x-dsh-username'] ?? '').trim()
  const roleRaw = String(headers['x-dsh-user-role'] ?? '').trim()
  const sessionId = String(headers['x-dsh-session-id'] ?? '').trim()
  const sessionTokenHash = String(headers['x-dsh-session-hash'] ?? '').trim()
  const tsStr = String(headers['x-dsh-internal-ts'] ?? '').trim()
  const sig = String(headers['x-dsh-internal-sig'] ?? '').trim()

  if (!userId || !username || (roleRaw !== 'admin' && roleRaw !== 'user') || !tsStr || !sig) {
    return null
  }
  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxSkewMs) {
    return null
  }
  const canonical = `${userId}|${username}|${roleRaw}|${sessionId}|${sessionTokenHash}|${tsStr}`
  const expected = hmacSign(canonical, secret)
  if (!safeEqualHex(sig, expected)) return null
  return {
    userId,
    username,
    role: roleRaw,
    sessionId: sessionId || undefined,
    sessionTokenHash: sessionTokenHash || undefined,
  }
}

/** Build shared service-to-service bearer header (Control Plane <-> Nodes, Worker <-> Sandbox). */
export function buildServiceAuthHeaders(secret = getInternalSecret()): Record<string, string> {
  const ts = String(Date.now())
  return {
    'x-dsh-service-ts': ts,
    'x-dsh-service-sig': hmacSign(`service|${ts}`, secret),
  }
}

export function verifyServiceAuthHeaders(
  headers: IncomingHttpHeaders,
  secret = getInternalSecret(),
  maxSkewMs = 300_000,
): boolean {
  const tsStr = String(headers['x-dsh-service-ts'] ?? '').trim()
  const sig = String(headers['x-dsh-service-sig'] ?? '').trim()
  if (!tsStr || !sig) return false
  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxSkewMs) return false
  return safeEqualHex(sig, hmacSign(`service|${tsStr}`, secret))
}
