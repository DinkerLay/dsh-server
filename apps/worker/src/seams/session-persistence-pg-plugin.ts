import type { Context } from '@deepseek-ai/cordis'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  type SessionAccess,
  type SessionDeletionReservation,
  type SessionHandle,
  type SessionHandleAppendOptions,
  type SessionHandleFlushOptions,
  type SessionHandleReadOptions,
  type SessionHandleReadResult,
  type SessionPersistenceCapabilities,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceReserveDeletionOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import {
  SESSION_SEARCH_FIELDS,
  SessionSearchError,
  SessionSearchService,
  type SessionSearchCapabilities,
  type SessionSearchOptions,
  type SessionSearchQuery,
  type SessionSearchSessionHit,
  type SessionSearchStreamFrame,
  type SessionSearchWithinQuery,
  type SessionSearchWithinResult,
} from '@deepseek-ai/dsh-session-search'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { logWarn } from '@dsh-server/cluster-core'
import {
  PgSessionLogStore,
  type PgStoredEvent,
  type PgStoredSessionHeader,
} from '@dsh-server/storage-pg'
import type pg from 'pg'

class TenantPgSessionHandle implements SessionHandle {
  private closed = false

  constructor(
    public readonly id: SessionId,
    public readonly header: SessionHeader,
    public readonly inheritedEventCount: SessionLogOffset,
    public readonly access: SessionAccess,
    private readonly logStore: PgSessionLogStore,
    private readonly onFlushed: (id: SessionId) => void,
  ) {}

  private assertOpen(op: string): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, op)
  }

  async read(offset = 0, length?: number, _options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.assertOpen('read')
    const events = await this.logStore.readEvents(String(this.id), offset, length)
    return {
      eventState: 'detached',
      events: events as unknown as readonly SessionEvent[],
    }
  }

  async append(events: readonly SessionEvent[], _options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    try {
      await this.logStore.appendEvents(String(this.id), events as unknown as readonly PgStoredEvent[])
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'SESSION_OWNERSHIP_LOST' || code === 'SESSION_FENCE_STALE') {
        throw new SessionOwnershipLostError(this.id)
      }
      throw err
    }
  }

  async flush(_options?: SessionHandleFlushOptions): Promise<void> {
    this.assertOpen('flush')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
    await this.logStore.flushSession(String(this.id))
    this.onFlushed(this.id)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.access === 'write') {
      await this.logStore.releaseWriter(String(this.id))
      this.onFlushed(this.id)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

/**
 * Tenant-bound PostgreSQL `ctx.sessionPersistence` with DB-level `owner_fence`
 * anti-split-brain protection. Mounted inside each Per-User `UserHost` so every
 * session query, creation, write, and failover takeover is strictly partitioned
 * to `user_id = tenantId`.
 */
export interface TenantPersistenceOptions {
  /** Optional cluster liveness probe used to decide whether a remote owner node died/drained before force-taking its fence. */
  isNodeAlive?: (nodeId: string) => Promise<boolean>
}

export class TenantPgSessionPersistenceService extends SessionPersistence {
  readonly logStore: PgSessionLogStore
  private leaseTimer: NodeJS.Timeout | null = null
  private readonly isNodeAlive?: (nodeId: string) => Promise<boolean>

  constructor(
    ctx: Context,
    pool: pg.Pool,
    private readonly tenantId: string,
    nodeId: string,
    options?: TenantPersistenceOptions,
  ) {
    super(ctx, { kind: 'postgres', root: `pg://${nodeId}/${tenantId}` })
    this.isNodeAlive = options?.isNodeAlive
    this.logStore = new PgSessionLogStore(pool, { nodeId })
    ctx.effect(() => {
      this.leaseTimer = setInterval(() => {
        void this.logStore
          .renewLeases()
          .then(({ lostSessionIds }) => {
            if (lostSessionIds.length > 0) {
              logWarn(
                'session-persistence',
                `Lost owner_fence for ${lostSessionIds.length} session(s) on node=${nodeId}: ${lostSessionIds.join(',')}`,
              )
            }
          })
          .catch((err) => {
            logWarn('session-persistence', `Lease renewal failed on node=${nodeId}`, err)
          })
      }, 30_000)
      this.leaseTimer.unref()
      return async () => {
        if (this.leaseTimer) clearInterval(this.leaseTimer)
        this.leaseTimer = null
        await this.logStore.releaseAllWritersForNode()
      }
    }, 'tenant-pg-persistence: lease heartbeat')
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    try {
      const created = await this.logStore.createSession(header as unknown as PgStoredSessionHeader, {
        userId: this.tenantId,
        inheritedEventCount: options?.inheritedEventCount as number | undefined,
        parentSource: options?.parentSource
          ? {
              sessionId: String(options.parentSource.sessionId),
              endSeq: Number(options.parentSource.endSeq),
              continuation: options.parentSource.continuation as unknown as readonly PgStoredEvent[],
            }
          : undefined,
      })
      this.notifyFlushed(header.id)
      return new TenantPgSessionHandle(
        header.id,
        created.header as unknown as SessionHeader,
        created.inheritedEventCount as SessionLogOffset,
        'write',
        this.logStore,
        (id) => this.notifyFlushed(id),
      )
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'SESSION_ALREADY_EXISTS') throw new SessionAlreadyExistsError(header.id)
      if (code === 'SESSION_ALREADY_OWNED') throw new SessionAlreadyOwnedError(header.id)
      if (code === 'SESSION_PERSISTENCE_NOT_FOUND' && options?.parentSource) {
        throw new SessionPersistenceNotFoundError(options.parentSource.sessionId)
      }
      throw err
    }
  }

  async open(id: SessionId, access: SessionAccess, _options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    const sid = String(id)
    const snap = await this.logStore.statSession(sid, this.tenantId)
    if (!snap) throw new SessionPersistenceNotFoundError(id)
    if (access === 'write') {
      if (this.logStore.isWriterHeld(sid)) {
        throw new SessionAlreadyOwnedError(id)
      }
      try {
        await this.logStore.acquireFence(sid, { forceTakeover: false })
      } catch (err) {
        if ((err as { code?: string }).code !== 'SESSION_ALREADY_OWNED') {
          throw err
        }
        // Only force-take over an unexpired remote lease when cluster liveness confirms the previous owner died/drained.
        const latest = await this.logStore.statSession(sid, this.tenantId)
        const remoteOwner = latest?.ownerNodeId
        if (!remoteOwner || latest.ownerFence === undefined || !this.isNodeAlive) {
          throw new SessionAlreadyOwnedError(id)
        }
        const ownerAlive = await this.isNodeAlive(remoteOwner).catch((probeErr) => {
          logWarn('session-persistence', `Failed checking liveness of owner node ${remoteOwner}`, probeErr)
          return true
        })
        if (ownerAlive) {
          throw new SessionAlreadyOwnedError(id)
        }
        try {
          await this.logStore.acquireFence(sid, {
            forceTakeover: true,
            expectedOwnerNodeId: remoteOwner,
            expectedFence: latest.ownerFence,
          })
        } catch (takeoverErr) {
          if ((takeoverErr as { code?: string }).code === 'SESSION_ALREADY_OWNED') {
            throw new SessionAlreadyOwnedError(id)
          }
          throw takeoverErr
        }
      }
    }
    return new TenantPgSessionHandle(
      id,
      snap.header as unknown as SessionHeader,
      snap.inheritedEventCount as SessionLogOffset,
      access,
      this.logStore,
      (sidArg) => this.notifyFlushed(sidArg),
    )
  }

  async flush(): Promise<void> {
    await this.logStore.flushAll()
  }

  async stat(id: SessionId, _options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    const snap = await this.logStore.statSession(String(id), this.tenantId)
    if (!snap) return undefined
    return {
      header: snap.header as unknown as SessionHeader,
      eventCount: snap.eventCount,
      revision: SessionPersistenceRevision(snap.revision),
      formatStatus: 'current',
    }
  }

  async list(_options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    const items = await this.logStore.listSessions(this.tenantId)
    return items.map((snap) => ({
      header: snap.header as unknown as SessionHeader,
      eventCount: snap.eventCount,
      revision: SessionPersistenceRevision(snap.revision),
      formatStatus: 'current',
    }))
  }

  async reserveDeletion(
    id: SessionId,
    _options?: SessionPersistenceReserveDeletionOptions,
  ): Promise<SessionDeletionReservation> {
    const snap = await this.logStore.statSession(String(id), this.tenantId)
    if (!snap) throw new SessionPersistenceNotFoundError(id)
    if (this.logStore.isWriterHeld(String(id))) throw new SessionAlreadyOwnedError(id)
    try {
      await this.logStore.acquireFence(String(id), { forceTakeover: false })
    } catch {
      throw new SessionAlreadyOwnedError(id)
    }
    let settled = false
    const release = async (): Promise<void> => {
      if (settled) return
      settled = true
      await this.logStore.releaseWriter(String(id))
    }
    const del = async (): Promise<void> => {
      if (settled) throw new Error(`Deletion reservation for "${String(id)}" already settled`)
      settled = true
      try {
        await this.logStore.deleteSession(String(id), this.tenantId)
        this.notifyFlushed(id)
      } finally {
        await this.logStore.releaseWriter(String(id))
      }
    }
    return {
      delete: del,
      release,
      async [Symbol.asyncDispose]() {
        await release()
      },
    }
  }

  capabilities(): SessionPersistenceCapabilities {
    return { delete: true }
  }

  async flushAndReleaseAll(): Promise<void> {
    await this.logStore.flushAll()
    await this.logStore.releaseAllWritersForNode()
  }
}

/**
 * Tenant-bound PostgreSQL full-text & CJK search service (`ctx.sessionSearch`).
 * Replaces DSH's per-process in-memory/file `session-search-sqlite`.
 */
export class TenantPgSessionSearchService extends SessionSearchService {
  constructor(
    ctx: Context,
    private readonly logStore: PgSessionLogStore,
    private readonly tenantId: string,
  ) {
    super(ctx)
  }

  capabilities(): SessionSearchCapabilities {
    return {
      enabled: true,
      indexedFields: SESSION_SEARCH_FIELDS,
      maxLimit: 100,
    }
  }

  async *stream(
    query: SessionSearchQuery,
    options?: SessionSearchOptions,
  ): AsyncIterable<SessionSearchStreamFrame> {
    const q = query.query.trim()
    if (!q || q.includes('\u0000')) {
      throw new SessionSearchError('Invalid search query', 'SESSION_SEARCH_INVALID_QUERY')
    }
    options?.signal?.throwIfAborted()
    const limit = query.limit ?? 20
    const workspacePaths = query.scope?.kind === 'workspace' ? query.scope.paths : undefined
    const hits = await this.logStore.searchSessions({
      userId: this.tenantId,
      query: q,
      workspacePaths,
      limit,
    })

    const items: SessionSearchSessionHit[] = hits.map((h) => {
      const idx = h.snippet.toLowerCase().indexOf(q.toLowerCase())
      const highlights = idx >= 0 ? [{ start: idx, end: idx + q.length }] : []
      return {
        sessionId: h.sessionId as SessionId,
        cwd: h.cwd ?? undefined,
        createdAt: h.createdAt,
        match: {
          field: h.eventType.includes('prompt') ? 'prompt' : 'response',
          seq: h.seq as SessionSeq,
          time: h.tsMs,
          snippet: h.snippet,
          highlights,
        },
      }
    })

    if (items.length > 0) {
      yield { type: 'matches', items }
    }
    yield { type: 'done', hasMore: false, complete: true }
  }

  async searchSession(
    query: SessionSearchWithinQuery,
    options?: Pick<SessionSearchOptions, 'signal'>,
  ): Promise<SessionSearchWithinResult> {
    const q = query.query.trim()
    if (!q || q.includes('\u0000')) {
      throw new SessionSearchError('Invalid search query', 'SESSION_SEARCH_INVALID_QUERY')
    }
    options?.signal?.throwIfAborted()
    const snap = await this.logStore.statSession(String(query.sessionId), this.tenantId)
    if (!snap) {
      throw new SessionSearchError(`Session not found: ${String(query.sessionId)}`, 'SESSION_SEARCH_SESSION_NOT_FOUND')
    }
    const hits = await this.logStore.searchSessions({
      userId: this.tenantId,
      sessionId: String(query.sessionId),
      query: q,
      limit: query.limit ?? 20,
    })
    return {
      sessionId: query.sessionId,
      cwd: typeof snap.header.cwd === 'string' ? snap.header.cwd : undefined,
      items: hits.map((h) => {
        const idx = h.snippet.toLowerCase().indexOf(q.toLowerCase())
        return {
          field: h.eventType.includes('prompt') ? 'prompt' : 'response',
          seq: h.seq as SessionSeq,
          time: h.tsMs,
          snippet: h.snippet,
          highlights: idx >= 0 ? [{ start: idx, end: idx + q.length }] : [],
        }
      }),
      hasMore: false,
      complete: true,
    }
  }
}
