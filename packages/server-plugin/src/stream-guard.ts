import type { Context } from '@deepseek-ai/cordis'
import type { DshServerStore, VerifiedAuthSession } from '@dsh-server/storage-pg'
import {
  evaluateMethodPolicy,
  extractResourceIds,
  normalizeEndpointMethod,
  SESSION_SCOPED_METHODS,
  WORKSPACE_SCOPED_METHODS,
} from './rbac.js'
import { runWithUserContext, unwrapCordisService } from './user-context.js'

/** Structural match for `@deepseek-ai/dsh-typert-protocol` `remoteErrorOf()`. */
class RemoteError extends Error {
  readonly isDSHRemoteError = true
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'RemoteError'
    this.code = code
    this.details = details
  }
}

const REMOTE_EVENT_STREAM_ENDPOINT = '$events'
const REMOTE_EVENT_RESULT_ENDPOINT = '$events/result'

/** Streams that emit multi-tenant collections/events and require per-frame ownership filtering. */
const FILTERED_STREAM_ENDPOINTS = new Set<string>([
  'workspace.follow',
  'sessionStatus.follow',
  'session.searchStream',
  'job.follow',
  'terminal.watch',
  '$events',
  '$events.stream',
])

interface OwnershipLookup {
  ownsSession(sessionId: string): Promise<boolean>
  ownsWorkspace(workspaceId: string): Promise<boolean>
}

function createPerStreamOwnershipLookup(store: DshServerStore, userId: string): OwnershipLookup {
  // Short TTL per-stream memoization avoids hitting PG on every streamed delta frame
  const sessionCache = new Map<string, { owned: boolean; ts: number }>()
  const workspaceCache = new Map<string, { owned: boolean; ts: number }>()
  const TTL_MS = 10_000

  const check = async (
    kind: 'session' | 'workspace',
    id: string,
    cache: Map<string, { owned: boolean; ts: number }>,
  ): Promise<boolean> => {
    const now = Date.now()
    const hit = cache.get(id)
    if (hit && now - hit.ts < TTL_MS) return hit.owned
    const owned = await store.isResourceOwner(kind, id, userId)
    // Only cache negative results briefly (2s) in case ownership claim is still committing
    cache.set(id, { owned, ts: owned ? now : now - (TTL_MS - 2000) })
    if (cache.size > 1024) {
      const oldest = cache.keys().next().value
      if (oldest) cache.delete(oldest)
    }
    return owned
  }

  return {
    ownsSession: (sid) => check('session', sid, sessionCache),
    ownsWorkspace: (wid) => check('workspace', wid, workspaceCache),
  }
}

/**
 * Filter a single downlink stream frame for a non-admin user.
 * Returns `{ keep: true, value }` with filtered sub-arrays, or `{ keep: false }` to drop the frame.
 */
export async function filterStreamFrameForUser(
  endpoint: string,
  frame: unknown,
  lookup: OwnershipLookup,
): Promise<{ keep: boolean; value: unknown }> {
  if (!frame || typeof frame !== 'object') {
    return { keep: true, value: frame }
  }
  const rec = frame as Record<string, unknown>

  // Always forward the opening ready handshake on `$events`
  if ((endpoint === '$events' || endpoint === '$events.stream') && rec.type === 'ready') {
    return { keep: true, value: frame }
  }

  // Handle `$events` frames (`emit`, `waterfall`, `cancel`)
  if (endpoint === '$events' || endpoint === '$events.stream') {
    const ids = extractResourceIds(frame)
    // `waterfall` frames also carry `agentId` (which corresponds to a session/subagent ID)
    if (typeof rec.agentId === 'string' && rec.agentId.length > 0) {
      if (!ids.sessionIds.includes(rec.agentId)) ids.sessionIds.push(rec.agentId)
    }
    for (const sid of ids.sessionIds) {
      if (!(await lookup.ownsSession(sid))) {
        return { keep: false, value: undefined }
      }
    }
    for (const wid of ids.workspaceIds) {
      if (!(await lookup.ownsWorkspace(wid))) {
        return { keep: false, value: undefined }
      }
    }
    return { keep: true, value: frame }
  }

  // Handle `workspace.follow`: filter workspaces arrays & nested session lists
  if (endpoint === 'workspace.follow') {
    const copy: Record<string, unknown> = { ...rec }
    const filterWorkspaceList = async (list: unknown[]): Promise<unknown[]> => {
      const kept: unknown[] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const ws = item as Record<string, unknown>
        const wid = String(ws.id ?? ws.workspaceId ?? '')
        if (wid && !(await lookup.ownsWorkspace(wid))) continue
        const wsCopy: Record<string, unknown> = { ...ws }
        if (Array.isArray(wsCopy.sessions)) {
          const keptSessions: unknown[] = []
          for (const s of wsCopy.sessions) {
            const sid =
              typeof s === 'string'
                ? s
                : s && typeof s === 'object'
                  ? String((s as Record<string, unknown>).id ?? (s as Record<string, unknown>).sessionId ?? '')
                  : ''
            if (!sid || (await lookup.ownsSession(sid))) keptSessions.push(s)
          }
          wsCopy.sessions = keptSessions
        }
        kept.push(wsCopy)
      }
      return kept
    }

    if (Array.isArray(copy.workspaces)) {
      copy.workspaces = await filterWorkspaceList(copy.workspaces)
      return { keep: true, value: copy }
    }
    if (Array.isArray(copy.items)) {
      copy.items = await filterWorkspaceList(copy.items)
      return { keep: true, value: copy }
    }
    const singleWid =
      typeof copy.workspaceId === 'string'
        ? copy.workspaceId
        : copy.workspace && typeof copy.workspace === 'object'
          ? String((copy.workspace as Record<string, unknown>).id ?? '')
          : undefined
    if (singleWid && !(await lookup.ownsWorkspace(singleWid))) {
      return { keep: false, value: undefined }
    }
    const singleSid = typeof copy.sessionId === 'string' ? copy.sessionId : undefined
    if (singleSid && !(await lookup.ownsSession(singleSid))) {
      return { keep: false, value: undefined }
    }
    return { keep: true, value: copy }
  }

  // Handle `sessionStatus.follow`: filter status maps / status arrays / single-session updates
  if (endpoint === 'sessionStatus.follow') {
    const copy: Record<string, unknown> = { ...rec }
    if (typeof copy.sessionId === 'string' && !(await lookup.ownsSession(copy.sessionId))) {
      return { keep: false, value: undefined }
    }
    if (copy.statuses && typeof copy.statuses === 'object' && !Array.isArray(copy.statuses)) {
      const next: Record<string, unknown> = {}
      for (const [sid, val] of Object.entries(copy.statuses as Record<string, unknown>)) {
        if (await lookup.ownsSession(sid)) next[sid] = val
      }
      copy.statuses = next
      return { keep: true, value: copy }
    }
    if (Array.isArray(copy.items)) {
      const kept: unknown[] = []
      for (const item of copy.items) {
        if (!item || typeof item !== 'object') continue
        const sid = String((item as Record<string, unknown>).sessionId ?? (item as Record<string, unknown>).id ?? '')
        if (!sid || (await lookup.ownsSession(sid))) kept.push(item)
      }
      copy.items = kept
      return { keep: true, value: copy }
    }
    return { keep: true, value: copy }
  }

  // Handle `session.searchStream`, `job.follow`, `terminal.watch`
  const ids = extractResourceIds(frame)
  if (Array.isArray(rec.hits) || Array.isArray(rec.items) || Array.isArray(rec.jobs)) {
    const copy: Record<string, unknown> = { ...rec }
    for (const arrKey of ['hits', 'items', 'jobs'] as const) {
      if (!Array.isArray(copy[arrKey])) continue
      const kept: unknown[] = []
      for (const item of copy[arrKey] as unknown[]) {
        const itemIds = extractResourceIds(item)
        let allowed = true
        for (const sid of itemIds.sessionIds) {
          if (!(await lookup.ownsSession(sid))) {
            allowed = false
            break
          }
        }
        if (allowed) {
          for (const wid of itemIds.workspaceIds) {
            if (!(await lookup.ownsWorkspace(wid))) {
              allowed = false
              break
            }
          }
        }
        if (allowed) kept.push(item)
      }
      copy[arrKey] = kept
    }
    return { keep: true, value: copy }
  }

  for (const sid of ids.sessionIds) {
    if (!(await lookup.ownsSession(sid))) {
      return { keep: false, value: undefined }
    }
  }
  for (const wid of ids.workspaceIds) {
    if (!(await lookup.ownsWorkspace(wid))) {
      return { keep: false, value: undefined }
    }
  }
  return { keep: true, value: frame }
}

interface TypertGatewayInternal {
  openWireStream?: (
    endpoint: string,
    payload: unknown,
    uplink: AsyncIterable<unknown>,
    peer: { id: string },
    signal: AbortSignal,
    control: AbortController,
    uplinkWindow?: unknown,
  ) => Promise<AsyncIterable<unknown>>
  deliverRemoteEvent?: (
    pending: { id: string; frame: Record<string, unknown>; deliveries: Set<unknown> },
    client: { peer: { id: string } },
  ) => void
  dispatchRpc?: (
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: { id: string },
  ) => Promise<unknown>
}

/**
 * Install dispatch-seam WebSocket `/api/remote.mux` stream & `$events` isolation
 * directly on DSH 0.4.0's `typertGateway` service.
 *
 * Guarantees:
 * - Every WebSocket stream subscription is RBAC & resource-ownership checked per Peer.
 * - Multi-tenant live streams (`workspace.follow`, `sessionStatus.follow`, `session.searchStream`,
 *   `job.follow`, `terminal.watch`, `$events/stream`) are filtered frame-by-frame to the caller.
 * - Forwarded approval / user-question `waterfall` prompts are ONLY delivered to the owning user
 *   (and admins), preventing cross-user prompt hijacking while preserving normal self-approval.
 */
export function installStreamIsolationGuard(
  ctx: Context,
  store: DshServerStore,
  authByPeerId: ReadonlyMap<string, VerifiedAuthSession>,
): void {
  const injectFn = (ctx as unknown as { inject?: (deps: string[], cb: (c: Context) => void) => void }).inject
  if (typeof injectFn !== 'function') return

  injectFn.call(ctx, ['typertGateway'], (gwCtx: Context) => {
    const rawGw = (gwCtx as unknown as { get?: (k: string) => unknown }).get?.('typertGateway') as
      | TypertGatewayInternal
      | undefined
    const gw = rawGw ? unwrapCordisService(rawGw) : undefined
    if (!gw || typeof gw.openWireStream !== 'function') return

    const origOpenWireStream = gw.openWireStream.bind(gw)
    const origDeliverRemoteEvent = gw.deliverRemoteEvent?.bind(gw)
    const origDispatchRpc = gw.dispatchRpc?.bind(gw)

    gw.openWireStream = async (endpoint, payload, uplink, peer, signal, control, uplinkWindow) => {
      const auth = authByPeerId.get(peer.id)
      if (!auth) {
        throw new RemoteError('unauthenticated', `Authentication required for stream ${endpoint}`)
      }
      const { user, quota } = auth
      const normalized = normalizeEndpointMethod(endpoint)

      if (user.role !== 'admin') {
        if (endpoint !== REMOTE_EVENT_STREAM_ENDPOINT) {
          const policy = evaluateMethodPolicy(user, quota, normalized, payload)
          if (!policy.allowed) {
            void store.recordAudit({
              actorUserId: user.id,
              action: 'stream.denied',
              targetType: 'stream',
              targetId: normalized,
              details: { reason: policy.reason ?? 'Forbidden' },
            })
            throw new RemoteError('forbidden', policy.reason ?? `Stream "${normalized}" is forbidden`)
          }

          const ids = extractResourceIds(payload)
          if (SESSION_SCOPED_METHODS.has(normalized)) {
            for (const sid of ids.sessionIds) {
              if (!(await store.isResourceOwner('session', sid, user.id))) {
                throw new RemoteError('forbidden', `Session "${sid}" is owned by another user`)
              }
            }
          }
          if (WORKSPACE_SCOPED_METHODS.has(normalized)) {
            for (const wid of ids.workspaceIds) {
              if (!(await store.isResourceOwner('workspace', wid, user.id))) {
                throw new RemoteError('forbidden', `Workspace "${wid}" is owned by another user`)
              }
            }
          }
        }
      }

      const rawStream = await runWithUserContext({ user, quota }, () =>
        origOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow),
      )

      if (user.role === 'admin' || !FILTERED_STREAM_ENDPOINTS.has(normalized)) {
        return rawStream
      }

      const lookup = createPerStreamOwnershipLookup(store, user.id)
      async function* filteredStream(): AsyncGenerator<unknown> {
        for await (const frame of rawStream) {
          const checked = await filterStreamFrameForUser(normalized, frame, lookup)
          if (checked.keep) {
            yield checked.value
          }
        }
      }
      return filteredStream()
    }

    // Ensure `waterfall` approval/question prompts are only delivered to the owning user & admins
    if (origDeliverRemoteEvent) {
      gw.deliverRemoteEvent = (pending, client) => {
        const auth = authByPeerId.get(client.peer.id)
        if (!auth) return
        if (auth.user.role === 'admin') {
          origDeliverRemoteEvent(pending, client)
          return
        }
        const ids = extractResourceIds(pending.frame)
        const agentId = pending.frame?.agentId
        if (typeof agentId === 'string' && agentId.length > 0 && !ids.sessionIds.includes(agentId)) {
          ids.sessionIds.push(agentId)
        }
        if (ids.sessionIds.length === 0 && ids.workspaceIds.length === 0) {
          origDeliverRemoteEvent(pending, client)
          return
        }
        void (async () => {
          for (const sid of ids.sessionIds) {
            if (!(await store.isResourceOwner('session', sid, auth.user.id))) return
          }
          for (const wid of ids.workspaceIds) {
            if (!(await store.isResourceOwner('workspace', wid, auth.user.id))) return
          }
          origDeliverRemoteEvent(pending, client)
        })()
      }
    }

    // Propagate user AsyncLocalStorage context into every RPC dispatch (including `$events/result`)
    if (origDispatchRpc) {
      gw.dispatchRpc = async (endpoint, payload, signal, peer) => {
        const auth = authByPeerId.get(peer.id)
        if (!auth) {
          return { ok: false, error: { code: 'unauthenticated', message: 'Authentication required', details: {} } }
        }
        if (auth.user.role !== 'admin' && endpoint !== REMOTE_EVENT_RESULT_ENDPOINT) {
          const normalized = normalizeEndpointMethod(endpoint)
          const policy = evaluateMethodPolicy(auth.user, auth.quota, normalized, payload)
          if (!policy.allowed) {
            return {
              ok: false,
              error: { code: 'forbidden', message: policy.reason ?? 'Forbidden', details: {} },
            }
          }
        }
        return runWithUserContext({ user: auth.user, quota: auth.quota }, () =>
          origDispatchRpc(endpoint, payload, signal, peer),
        )
      }
    }

    gwCtx.effect(() => () => {
      gw.openWireStream = origOpenWireStream
      if (origDeliverRemoteEvent) gw.deliverRemoteEvent = origDeliverRemoteEvent
      if (origDispatchRpc) gw.dispatchRpc = origDispatchRpc
    })
  })
}
