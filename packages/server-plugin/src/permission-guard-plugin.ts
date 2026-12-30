import type { Context } from '@deepseek-ai/cordis'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
import type { DshServerStore } from '@dsh-server/storage-pg'

export const name = 'dsh-server-permission-guard'
export const inject: string[] = []

/**
 * Runtime guard plugin that bridges DSH 0.4.0's live agent/subagent lifecycle
 * into `QuotaConcurrencyManager` and records usage metrics in PostgreSQL.
 */
export function apply(ctx: Context): void {
  const getServer = (): { store: DshServerStore; quota: QuotaConcurrencyManager } | undefined => {
    const svc = (ctx as unknown as { get?: (k: string) => unknown }).get?.('dshServer')
    return svc as { store: DshServerStore; quota: QuotaConcurrencyManager } | undefined
  }

  const on = (ctx as unknown as { on?: (event: string, cb: (...args: unknown[]) => unknown) => () => void }).on
  if (typeof on !== 'function') return

  // Track subagent lifecycle for global + per-user concurrency accounting
  try {
    on.call(ctx, 'subagent/start', (info: unknown) => {
      const server = getServer()
      if (!server || !info || typeof info !== 'object') return
      const rec = info as { rootSessionId?: string; parentSessionId?: string; childId?: string }
      const rootId = rec.rootSessionId ?? rec.parentSessionId
      const childId = rec.childId
      if (!rootId || !childId) return
      void server.store.getResourceOwner('session', rootId).then(async (ownerId) => {
        if (!ownerId) return
        const user = await server.store.findUserById(ownerId)
        if (!user) return
        server.quota.admitSubagent(user, user.quota, rootId, childId)
        await server.store.claimResource('session', childId, ownerId, { parentSessionId: rootId, kind: 'subagent' })
      })
    })

    on.call(ctx, 'subagent/end', (info: unknown) => {
      const server = getServer()
      if (!server || !info || typeof info !== 'object') return
      const rec = info as { rootSessionId?: string; parentSessionId?: string; childId?: string }
      const rootId = rec.rootSessionId ?? rec.parentSessionId
      const childId = rec.childId
      if (!rootId || !childId) return
      void server.store.getResourceOwner('session', rootId).then((ownerId) => {
        if (ownerId) server.quota.releaseSubagent(ownerId, rootId, childId)
      })
    })

    on.call(ctx, 'agent/turn-stopping', (info: unknown) => {
      const server = getServer()
      if (!server || !info || typeof info !== 'object') return
      const rec = info as { sessionId?: string; agent?: { session?: { id?: string } } }
      const sid = rec.sessionId ?? rec.agent?.session?.id
      if (!sid) return
      void server.store.getResourceOwner('session', sid).then((ownerId) => {
        if (ownerId) server.quota.releaseRootSession(ownerId, sid)
      })
    })

    on.call(ctx, 'agent/status', (info: unknown) => {
      const server = getServer()
      if (!server || !info || typeof info !== 'object') return
      const rec = info as { status?: string; sessionId?: string; agent?: { session?: { id?: string } } }
      if (!rec.status || rec.status === 'running') return
      const sid = rec.sessionId ?? rec.agent?.session?.id
      if (!sid) return
      void server.store.getResourceOwner('session', sid).then((ownerId) => {
        if (ownerId) server.quota.releaseRootSession(ownerId, sid)
      })
    })
  } catch {
    // Non-fatal if optional event hooks differ in minimal compositions
  }
}

export default { name, inject, apply }
