import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  renderIndexInjections,
  type IndexInjection,
  type WebAdmission,
  type WebAuthenticationRule,
  type WebAuthPolicy,
  type WebAuthRequest,
  type WebFallback,
  type WebResource,
  type WebResourceRoute,
  type WebRoute,
  type WebUpgradeRoute,
} from '@deepseek-ai/dsh-host-webserver'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'

const RESOURCE_METHODS = 'GET, HEAD'

export async function writeFetchResponse(
  res: ServerResponse,
  response: Response,
  headOnly: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const isStopped = () => signal.aborted || res.writableEnded || res.destroyed || res.closed
  if (isStopped()) {
    await response.body?.cancel().catch(() => undefined)
    return false
  }
  const headers: Record<string, string | string[]> = {}
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(response.headers) : []
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie' && setCookies.length > 0) return
    const prev = headers[key]
    if (prev === undefined) headers[key] = value
    else if (Array.isArray(prev)) prev.push(value)
    else headers[key] = [prev, value]
  })
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies
  }
  try {
    if (!res.headersSent) {
      res.writeHead(response.status, response.statusText, headers)
      if (res.socket && typeof res.flushHeaders === 'function') {
        res.flushHeaders()
      }
    }
  } catch (err) {
    await response.body?.cancel().catch(() => undefined)
    if (isStopped()) return false
    // Propagate unexpected header/status errors so callers return 500 instead of bogus 200 OK (R6-P1-2)
    throw err
  }
  if (headOnly || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    return !isStopped()
  }
  if (isStopped()) {
    await response.body.cancel().catch(() => undefined)
    return false
  }
  const reader = response.body.getReader()
  let canceledByStop = false
  let resErrored = false
  const cancel = () => {
    canceledByStop = true
    void reader.cancel().catch(() => undefined)
  }
  const onResError = () => {
    resErrored = true
    cancel()
  }
  if (isStopped()) cancel()
  else {
    signal.addEventListener('abort', cancel, { once: true })
    res.once('close', cancel)
    res.once('error', onResError)
  }
  let streamDone = false
  let writeFailed = false
  try {
    while (true) {
      if (isStopped() || canceledByStop) break
      const chunk = await reader.read()
      if (chunk.done) {
        streamDone = !canceledByStop
        break
      }
      if (isStopped() || canceledByStop) break
      let canContinue: boolean
      try {
        canContinue = res.write(chunk.value)
      } catch {
        writeFailed = true
        break
      }
      if (!canContinue) {
        const waitOutcome = await new Promise<'drain' | 'abort' | 'error'>((resolve) => {
          let settled = false
          const finish = (outcome: 'drain' | 'abort' | 'error') => {
            if (settled) return
            settled = true
            res.off('drain', onDrain)
            res.off('close', onAbort)
            res.off('error', onError)
            res.off('finish', onAbort)
            signal.removeEventListener('abort', onAbort)
            resolve(outcome)
          }
          const onDrain = () => finish(isStopped() ? 'abort' : 'drain')
          const onAbort = () => finish('abort')
          const onError = () => finish('error')
          res.once('drain', onDrain)
          res.once('close', onAbort)
          res.once('error', onError)
          res.once('finish', onAbort)
          signal.addEventListener('abort', onAbort, { once: true })
          if (isStopped() || canceledByStop) finish('abort')
        })
        if (waitOutcome === 'error') {
          writeFailed = true
          break
        }
        if (waitOutcome !== 'drain') break
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    res.off('close', cancel)
    res.off('error', onResError)
    if (!streamDone) {
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }
  if (writeFailed || resErrored) {
    // Destroy truncated stream rather than letting serveResource emit a clean chunked EOF (R6-P1-2, R7-P1-2)
    if (!res.destroyed && !res.writableEnded && typeof res.destroy === 'function') {
      res.destroy()
    }
    return false
  }
  return streamDone && !canceledByStop && !isStopped()
}

export interface ScopedWebServerOptions {
  host: string
  port: number
  protocol?: 'http:' | 'https:'
  onSocketOpened?: (socket: Duplex) => void
  onSocketClosed?: (socket: Duplex) => void
}

/**
 * Zero-port, pure in-memory implementation of DSH's `ctx.webServer` Service.
 *
 * Mounted inside both:
 *  - The Worker's single Process-Shared Shell (Branch 1 static/plugins & Branch 2 index HTML)
 *  - Every Per-User `UserHost` Cordis Context (Branch 3 `/api/*`, `/api/remote.mux`, plugin routes)
 *
 * Native DSH plugins (`dsh-client-connection`, `dsh-api-gateway`, `dsh-client-modules`,
 * `dsh-web-app`, `dsh-api-workspace-files`, etc.) call `ctx.webServer.register(...)` and
 * `ctx.webServer.registerUpgrade(...)` with ZERO modifications and ZERO extra TCP ports.
 */
export class ScopedWebServer extends Service {
  private readonly exact = new Map<string, WebRoute | WebResourceRoute>()
  private readonly prefixes = new Map<string, WebRoute | WebResourceRoute>()
  private readonly upgrades = new Map<string, WebUpgradeRoute>()
  private readonly upgradedSockets = new Set<Duplex>()
  private readonly indexTaps: Array<(html: string) => string> = []
  private fallback: WebFallback | undefined
  private readonly opts: ScopedWebServerOptions

  constructor(ctx: Context, opts: ScopedWebServerOptions) {
    super(ctx, 'webServer')
    this.opts = opts
    ctx.effect(() => async () => {
      await this.closeAllUpgradedSockets()
    }, 'scopedWebServer: close sockets')
  }

  get port(): number | undefined {
    return this.opts.port
  }

  get host(): string {
    return this.opts.host
  }

  get protocol(): 'http:' | 'https:' {
    return this.opts.protocol ?? 'http:'
  }

  get activeUpgradeSocketCount(): number {
    return this.upgradedSockets.size
  }

  getOrigin(): string {
    const h = this.opts.host.includes(':') ? `[${this.opts.host}]` : this.opts.host
    return `${this.protocol}//${h}:${String(this.opts.port)}`
  }

  register(route: WebRoute | WebResourceRoute): () => void {
    const table = route.kind === 'exact' ? this.exact : this.prefixes
    if (table.has(route.path)) {
      throw new Error(`scoped-webserver: duplicate ${route.kind} route "${route.path}"`)
    }
    table.set(route.path, route)
    return () => {
      table.delete(route.path)
    }
  }

  registerUpgrade(route: WebUpgradeRoute): () => void {
    if (this.upgrades.has(route.path)) {
      throw new Error(`scoped-webserver: duplicate upgrade route "${route.path}"`)
    }
    this.upgrades.set(route.path, route)
    return () => {
      this.upgrades.delete(route.path)
    }
  }

  registerFallback(fallback: WebRoute['handler'] | WebFallback): () => void {
    if (this.fallback !== undefined) {
      throw new Error('scoped-webserver: fallback already registered')
    }
    this.fallback = typeof fallback === 'function' ? { handler: fallback } : fallback
    return () => {
      this.fallback = undefined
    }
  }

  tapIndex(transform: (html: string) => string): () => void {
    this.indexTaps.push(transform)
    return () => {
      const idx = this.indexTaps.indexOf(transform)
      if (idx >= 0) this.indexTaps.splice(idx, 1)
    }
  }

  applyIndexTaps(html: string): string {
    let out = html
    for (const fn of this.indexTaps) out = fn(out)
    return out
  }

  collectIndexInjections(peer: PeerScope): IndexInjection[] {
    const table: IndexInjection[] = []
    this.ctx.emit(this as never, 'webserver/index-inject', table, peer)
    return table
  }

  renderIndex(html: string, peer: PeerScope): string {
    return this.applyIndexTaps(renderIndexInjections(html, this.collectIndexInjections(peer)))
  }

  async readResource(request: Request, peer: PeerScope): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: RESOURCE_METHODS } })
    }
    const url = new URL(request.url)
    const responder = this.responderFor(url.pathname)
    if (responder === undefined || !('resource' in responder) || !responder.resource) {
      return new Response(null, { status: 404 })
    }
    const policy = this.authPolicy(responder.auth, {
      headers: request.headers,
      method: request.method,
      url,
      transport: 'http',
      signal: request.signal,
    })
    if (policy === 'deny') return new Response(null, { status: 403 })
    const res = await responder.resource(request, peer)
    return request.method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res
  }

  hasRoute(pathname: string): boolean {
    return this.match(pathname) !== undefined
  }

  hasUpgrade(pathname: string): boolean {
    return this.upgrades.has(pathname)
  }

  async dispatchHttp(req: IncomingMessage, res: ServerResponse, forcedPeer?: PeerScope): Promise<void> {
    if (res.writableEnded || res.destroyed || res.closed) return
    const abort = new AbortController()
    const onClose = () => abort.abort()
    res.once('close', onClose)

    try {
      let target: URL
      try {
        target = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        if (!res.writableEnded && !res.destroyed && !res.closed) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('bad request')
        }
        return
      }

      await this.ctx.waterfall(this as never, 'webserver/request', req, res, async () => {
        if (res.writableEnded || res.destroyed || res.closed || abort.signal.aborted) return
        const responder = this.responderFor(target.pathname)
        if (!responder) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('not found')
          return
        }

        const authReq: WebAuthRequest = {
          headers: req.headers,
          method: req.method,
          url: target,
          transport: 'http',
          signal: abort.signal,
          socket: req.socket,
        }
        const admission = this.authorize(authReq, responder.auth, forcedPeer)
        if (admission.kind === 'deny') {
          res.writeHead(admission.status, {
            'cache-control': 'no-store',
            'content-type': 'text/plain; charset=utf-8',
          })
          res.end(admission.status === 401 ? 'unauthorized' : admission.status === 403 ? 'forbidden' : 'service unavailable')
          return
        }

        if ('resource' in responder && responder.resource) {
          await this.serveResource(req, res, target, responder.resource, abort.signal, admission.peer)
          return
        }
        if ('handler' in responder && responder.handler) {
          await responder.handler(req, res, admission.peer)
        }
      })
    } finally {
      res.off('close', onClose)
    }
  }

  async dispatchUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, forcedPeer?: PeerScope): Promise<void> {
    if (socket.destroyed || socket.writableEnded) return
    const onError = () => {
      socket.destroy()
    }
    const cleanupSocket = () => {
      socket.off('error', onError)
      if (this.upgradedSockets.delete(socket)) {
        this.opts.onSocketClosed?.(socket)
      }
    }
    socket.on('error', onError)
    socket.once('close', cleanupSocket)

    let target: URL
    try {
      target = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      socket.destroy()
      cleanupSocket()
      return
    }

    const route = this.upgrades.get(target.pathname)
    if (!route) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }

    if (socket.destroyed || socket.writableEnded) {
      cleanupSocket()
      return
    }
    this.upgradedSockets.add(socket)
    this.opts.onSocketOpened?.(socket)

    const abort = new AbortController()
    socket.once('close', () => abort.abort())

    const admission = this.authorize(
      {
        headers: req.headers,
        method: req.method,
        url: target,
        transport: 'upgrade',
        signal: abort.signal,
        socket,
      },
      route.auth,
      forcedPeer,
    )
    if (abort.signal.aborted || socket.destroyed) {
      cleanupSocket()
      return
    }
    if (admission.kind === 'deny') {
      const reason = { 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' }[admission.status]
      const body = reason.toLowerCase()
      socket.end(
        `HTTP/1.1 ${String(admission.status)} ${reason}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
      )
      return
    }

    await this.ctx.waterfall(this as never, 'webserver/upgrade', req, socket, head, admission.peer, async () => {
      if (!socket.destroyed) {
        await route.handler(req, socket, head, admission.peer)
      }
    })
  }

  async closeAllUpgradedSockets(): Promise<void> {
    const sockets = [...this.upgradedSockets]
    if (sockets.length === 0) return
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.destroyed) {
              resolve()
              return
            }
            socket.once('close', () => resolve())
            socket.destroy()
          }),
      ),
    )
  }

  private responderFor(pathname: string): WebFallback | undefined {
    return this.match(pathname) ?? this.fallback
  }

  private match(pathname: string): WebRoute | WebResourceRoute | undefined {
    const exact = this.exact.get(pathname)
    if (exact !== undefined) return exact
    let best: WebRoute | WebResourceRoute | undefined
    for (const [prefix, route] of this.prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (best === undefined || prefix.length > best.path.length) best = route
    }
    return best
  }

  private authPolicy(auth: WebAuthenticationRule | undefined, request: WebAuthRequest): WebAuthPolicy {
    return typeof auth === 'function' ? auth(request) : auth ?? 'required'
  }

  private authorize(
    request: WebAuthRequest,
    auth: WebAuthenticationRule | undefined,
    forcedPeer?: PeerScope,
  ): WebAdmission {
    const policy = this.authPolicy(auth, request)
    if (policy === 'deny') return { kind: 'deny', status: 403 }
    if (forcedPeer) {
      if (forcedPeer.signal.aborted) return { kind: 'deny', status: 401 }
      return { kind: 'allow', peer: forcedPeer }
    }
    const admission: WebAdmission =
      this.ctx.bail(this as never, 'webserver/authorize', request, policy) ??
      (policy === 'anonymous' ? { kind: 'allow' } : { kind: 'deny', status: 503 })
    if (admission.kind === 'allow') {
      if (policy === 'required' && admission.peer === undefined) return { kind: 'deny', status: 503 }
      if (admission.peer?.signal.aborted) return { kind: 'deny', status: 401 }
    }
    return admission
  }

  private async serveResource(
    req: IncomingMessage,
    res: ServerResponse,
    target: URL,
    resource: WebResource,
    signal: AbortSignal,
    peer?: PeerScope,
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: RESOURCE_METHODS })
      res.end()
      return
    }
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      for (const item of typeof value === 'string' ? [value] : value ?? []) headers.append(name, item)
    }
    const response = await resource(new Request(target, { method: req.method, headers, signal }), peer)
    const completedCleanly = await writeFetchResponse(res, response, req.method === 'HEAD', signal)
    if (completedCleanly && !signal.aborted && !res.writableEnded && !res.destroyed && !res.closed) res.end()
  }
}
