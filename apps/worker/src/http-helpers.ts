import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UserClientPluginRecord, UserQuota, UserRecord } from '@dsh-server/storage-pg'

export const COOKIE_NAME = 'dsh_session'
export const MAX_USER_PLUGINS_PER_ACCOUNT = 20

export interface ResolvedWorkerAuth {
  user: UserRecord
  quota: UserQuota
  token?: string
  tokenHash?: string
}

export function sendJson(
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

export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(html)
}

export function parseCookies(header?: string): Record<string, string> {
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

export function readJsonBody<T>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch {
        reject(new Error('Invalid JSON payload'))
      }
    })
    req.on('error', reject)
  })
}

export function toPublicUserPlugin(p: UserClientPluginRecord) {
  return {
    id: p.id,
    ownerUserId: p.ownerUserId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    targetSlots: p.targetSlots,
    sourceCode: p.sourceCode,
    compiledRev: p.compiledRev,
    externalDeps: p.externalDeps,
    injectServices: p.injectServices,
    isolationMode: p.isolationMode,
    config: p.config,
    enabled: p.enabled,
    visibility: p.visibility,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
}

/** Static DSH frontend & plugin combo bundles ONLY — NEVER match `/api/*`, `/dsh-server/*`, or `/internal/*`. */
export function isStaticAssetPath(pathname: string): boolean {
  if (pathname.startsWith('/api/') || pathname.startsWith('/dsh-server/') || pathname.startsWith('/internal/')) {
    return false
  }
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/plugins/') ||
    pathname === '/favicon.ico' ||
    pathname === '/favicon.svg' ||
    pathname.endsWith('.woff2') ||
    pathname.endsWith('.png') ||
    pathname.endsWith('.svg') ||
    pathname.endsWith('.css') ||
    pathname.endsWith('.js') ||
    pathname.endsWith('.map')
  )
}
