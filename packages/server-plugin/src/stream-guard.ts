import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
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
  ownsSession(sessionId: string, insideOwnedWorkspace?: boolean): Promise<boolean>
  ownsWorkspace(workspaceId: string, workspacePath?: string): Promise<boolean>
  trackEnvironment?(envId: string): void
  hasEnvironment?(envId: string): boolean
}

function isInsideSandboxPath(candidate: string | undefined, sandboxRoot: string | undefined): boolean {
  if (!candidate || !sandboxRoot) return false
  const normRoot = path.resolve(sandboxRoot)
  const normCand = path.resolve(candidate)
  return normCand === normRoot || normCand.startsWith(normRoot + path.sep)
}

function createPerStreamOwnershipLookup(
  store: DshServerStore,
  userId: string,
  sandboxRoot?: string,
): OwnershipLookup {
  // Memoize POSITIVE ownership hits only (ownership is append-only); never cache negative hits
  // so brand-new workspaces/sessions created mid-stream are recognized immediately without race!
  const ownedSessionCache = new Set<string>()
  const ownedWorkspaceCache = new Set<string>()
  const ownedEnvironments = new Set<string>()

  const remember = (set: Set<string>, id: string) => {
    set.add(id)
    if (set.size > 2048) {
      const oldest = set.values().next().value
      if (oldest) set.delete(oldest)
    }
  }

  return {
    ownsSession: async (sid, insideOwnedWorkspace = false) => {
      if (ownedSessionCache.has(sid)) return true
      if (await store.isResourceOwner('session', sid, userId)) {
        remember(ownedSessionCache, sid)
        return true
      }
      // DSH `workspace.follow` emits `upsert` with the new sessionId synchronously INSIDE
      // `session.create` BEFORE the RPC returns and claims ownership. If the session is attached
      // to a workspace already owned by this user and has no competing owner, claim it atomically.
      if (insideOwnedWorkspace) {
        const existingOwner = await store.getResourceOwner('session', sid)
        if (!existingOwner || existingOwner === userId) {
          await store.claimResource('session', sid, userId)
          remember(ownedSessionCache, sid)
          return true
        }
      }
      return false
    },
    ownsWorkspace: async (wid, workspacePath) => {
      if (ownedWorkspaceCache.has(wid)) return true
      if (await store.isResourceOwner('workspace', wid, userId)) {
        remember(ownedWorkspaceCache, wid)
        return true
      }
      // Similarly, DSH emits `workspace.follow` `upsert` synchronously inside `workspace.create`.
      // If the workspace's directory lives strictly inside this user's private sandboxRoot and
      // has no competing owner, claim ownership atomically so live UI updates never race.
      if (isInsideSandboxPath(workspacePath, sandboxRoot)) {
        const existingOwner = await store.getResourceOwner('workspace', wid)
        if (!existingOwner || existingOwner === userId) {
          await store.claimResource('workspace', wid, userId)
          remember(ownedWorkspaceCache, wid)
          return true
        }
      }
      return false
    },
    trackEnvironment: (eid) => {
      if (eid) ownedEnvironments.add(eid)
    },
    hasEnvironment: (eid) => ownedEnvironments.has(eid),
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

  // Handle `workspace.follow`: strictly filter ALL DSH 0.4.0 WorkspaceFeed frames
  // (`baseline` with `value.items` / `value.environments`, `upsert`, `remove`, `order`,
  //  `archived`, `pinned`, `environment`, `environmentRemoved`, plus legacy flat shapes).
  if (endpoint === 'workspace.follow') {
    const copy: Record<string, unknown> = { ...rec }

    const filterSessionIdList = async (ids: unknown[], insideOwnedWorkspace = false): Promise<string[]> => {
      const kept: string[] = []
      for (const item of ids) {
        if (typeof item !== 'string' || !item) continue
        if (await lookup.ownsSession(item, insideOwnedWorkspace)) kept.push(item)
      }
      return kept
    }

    const filterSingleWorkspace = async (
      ws: Record<string, unknown>,
    ): Promise<{ keep: boolean; workspace: Record<string, unknown>; envId?: string }> => {
      const wid = String(ws.workspaceId ?? ws.id ?? '')
      const wsPath = typeof ws.path === 'string' ? ws.path : undefined
      if (wid && !(await lookup.ownsWorkspace(wid, wsPath))) {
        return { keep: false, workspace: ws }
      }
      const wsCopy: Record<string, unknown> = { ...ws }
      if (Array.isArray(wsCopy.sessionIds)) {
        wsCopy.sessionIds = await filterSessionIdList(wsCopy.sessionIds, true)
      }
      if (Array.isArray(wsCopy.sessions)) {
        const keptSessions: unknown[] = []
        for (const s of wsCopy.sessions) {
          const sid =
            typeof s === 'string'
              ? s
              : s && typeof s === 'object'
                ? String((s as Record<string, unknown>).id ?? (s as Record<string, unknown>).sessionId ?? '')
                : ''
          if (!sid || (await lookup.ownsSession(sid, true))) keptSessions.push(s)
        }
        wsCopy.sessions = keptSessions
      }
      const envId =
        typeof wsCopy.defaultEnvironmentId === 'string' && wsCopy.defaultEnvironmentId
          ? wsCopy.defaultEnvironmentId
          : undefined
      return { keep: true, workspace: wsCopy, envId }
    }

    const filterWorkspaceList = async (
      list: unknown[],
    ): Promise<{ items: unknown[]; ownedEnvIds: Set<string> }> => {
      const kept: unknown[] = []
      const ownedEnvIds = new Set<string>()
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const res = await filterSingleWorkspace(item as Record<string, unknown>)
        if (!res.keep) continue
        if (res.envId) {
          ownedEnvIds.add(res.envId)
          lookup.trackEnvironment?.(res.envId)
        }
        kept.push(res.workspace)
      }
      return { items: kept, ownedEnvIds }
    }

    const frameType = typeof copy.type === 'string' ? copy.type : undefined

    // 1. DSH 0.4.0 `baseline` frame: `{ type: 'baseline', value: { items, environments, archivedSessionIds, pinnedSessionIds } }`
    if (frameType === 'baseline' && copy.value && typeof copy.value === 'object') {
      const val = { ...(copy.value as Record<string, unknown>) }
      const ownedEnvIds = new Set<string>()
      if (Array.isArray(val.items)) {
        const res = await filterWorkspaceList(val.items)
        val.items = res.items
        for (const eid of res.ownedEnvIds) ownedEnvIds.add(eid)
      }
      if (Array.isArray(val.environments)) {
        val.environments = val.environments.filter((env) => {
          if (!env || typeof env !== 'object') return false
          const eid = String((env as Record<string, unknown>).environmentId ?? (env as Record<string, unknown>).id ?? '')
          return !eid || ownedEnvIds.has(eid)
        })
      }
      if (Array.isArray(val.archivedSessionIds)) {
        val.archivedSessionIds = await filterSessionIdList(val.archivedSessionIds)
      }
      if (Array.isArray(val.pinnedSessionIds)) {
        val.pinnedSessionIds = await filterSessionIdList(val.pinnedSessionIds)
      }
      copy.value = val
      return { keep: true, value: copy }
    }

    // 2. DSH 0.4.0 `upsert` frame: `{ type: 'upsert', workspace, defaultEnv }`
    if (frameType === 'upsert' && copy.workspace && typeof copy.workspace === 'object') {
      const res = await filterSingleWorkspace(copy.workspace as Record<string, unknown>)
      if (!res.keep) return { keep: false, value: undefined }
      if (res.envId) lookup.trackEnvironment?.(res.envId)
      copy.workspace = res.workspace
      return { keep: true, value: copy }
    }

    // 3. DSH 0.4.0 `remove` frame: `{ type: 'remove', workspaceId }`
    if (frameType === 'remove' && typeof copy.workspaceId === 'string') {
      if (!(await lookup.ownsWorkspace(copy.workspaceId))) {
        return { keep: false, value: undefined }
      }
      return { keep: true, value: copy }
    }

    // 4. DSH 0.4.0 `order` frame: `{ type: 'order', workspaceIds }`
    if (frameType === 'order' && Array.isArray(copy.workspaceIds)) {
      const keptIds: string[] = []
      for (const wid of copy.workspaceIds) {
        if (typeof wid === 'string' && (await lookup.ownsWorkspace(wid))) keptIds.push(wid)
      }
      copy.workspaceIds = keptIds
      return { keep: true, value: copy }
    }

    // 5. DSH 0.4.0 `archived` / `pinned` frames
    if (frameType === 'archived' && Array.isArray(copy.archivedSessionIds)) {
      copy.archivedSessionIds = await filterSessionIdList(copy.archivedSessionIds)
      return { keep: true, value: copy }
    }
    if (frameType === 'pinned' && Array.isArray(copy.pinnedSessionIds)) {
      copy.pinnedSessionIds = await filterSessionIdList(copy.pinnedSessionIds)
      return { keep: true, value: copy }
    }

    // 6. DSH 0.4.0 `environment` / `environmentRemoved` frames
    if (frameType === 'environment' && copy.environment && typeof copy.environment === 'object') {
      const eid = String(
        (copy.environment as Record<string, unknown>).environmentId ??
          (copy.environment as Record<string, unknown>).id ??
          '',
      )
      if (eid && lookup.hasEnvironment && !lookup.hasEnvironment(eid)) {
        return { keep: false, value: undefined }
      }
      return { keep: true, value: copy }
    }
    if (frameType === 'environmentRemoved' && typeof copy.environmentId === 'string') {
      if (lookup.hasEnvironment && !lookup.hasEnvironment(copy.environmentId)) {
        return { keep: false, value: undefined }
      }
      return { keep: true, value: copy }
    }

    // Legacy / flat shapes (preserved for backward compatibility and unit tests)
    if (Array.isArray(copy.workspaces)) {
      copy.workspaces = (await filterWorkspaceList(copy.workspaces)).items
      return { keep: true, value: copy }
    }
    if (Array.isArray(copy.items)) {
      copy.items = (await filterWorkspaceList(copy.items)).items
      return { keep: true, value: copy }
    }
    const singleWid =
      typeof copy.workspaceId === 'string'
        ? copy.workspaceId
        : copy.workspace && typeof copy.workspace === 'object'
          ? String(
              (copy.workspace as Record<string, unknown>).workspaceId ??
                (copy.workspace as Record<string, unknown>).id ??
                '',
            )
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
  quotaManager?: QuotaConcurrencyManager,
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

      const lookup = createPerStreamOwnershipLookup(store, user.id, user.sandboxRoot)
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

    // Propagate user AsyncLocalStorage context into every RPC dispatch (including `$events/result`),
    // enforce RBAC + ownership on WS RPCs, and track live active session slots in QuotaConcurrencyManager.
    if (origDispatchRpc) {
      gw.dispatchRpc = async (endpoint, payload, signal, peer) => {
        const auth = authByPeerId.get(peer.id)
        if (!auth) {
          return { ok: false, error: { code: 'unauthenticated', message: 'Authentication required', details: {} } }
        }
        const normalized = normalizeEndpointMethod(endpoint)
        const ids = extractResourceIds(payload)

        if (auth.user.role !== 'admin' && endpoint !== REMOTE_EVENT_RESULT_ENDPOINT) {
          const policy = evaluateMethodPolicy(auth.user, auth.quota, normalized, payload)
          if (!policy.allowed) {
            return {
              ok: false,
              error: { code: 'forbidden', message: policy.reason ?? 'Forbidden', details: {} },
            }
          }
          if (SESSION_SCOPED_METHODS.has(normalized)) {
            for (const sid of ids.sessionIds) {
              if (!(await store.isResourceOwner('session', sid, auth.user.id))) {
                return {
                  ok: false,
                  error: { code: 'forbidden', message: `Session "${sid}" is owned by another user`, details: {} },
                }
              }
            }
          }
          if (WORKSPACE_SCOPED_METHODS.has(normalized)) {
            for (const wid of ids.workspaceIds) {
              if (!(await store.isResourceOwner('workspace', wid, auth.user.id))) {
                return {
                  ok: false,
                  error: { code: 'forbidden', message: `Workspace "${wid}" is owned by another user`, details: {} },
                }
              }
            }
          }
        }

        if (quotaManager && normalized === 'session.prompt' && ids.sessionIds[0]) {
          const admitted = await quotaManager.admitRootSession(auth.user, auth.quota, ids.sessionIds[0])
          if (!admitted.allowed) {
            return {
              ok: false,
              error: {
                code: admitted.code ?? 'quota_exceeded',
                message: admitted.message ?? 'Active session quota reached',
                details: {},
              },
            }
          }
          void store.recordUsage({ userId: auth.user.id, sessionId: ids.sessionIds[0], action: 'prompt' })
          quotaManager.bumpCachedUsage(auth.user.id, 1, 0)
        }
        if (quotaManager && normalized === 'session.cancel' && ids.sessionIds[0]) {
          quotaManager.releaseRootSession(auth.user.id, ids.sessionIds[0])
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
