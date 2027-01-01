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
  prepareStoredEvent,
  type PgStoredEvent,
  type PgStoredSessionHeader,
  type PreparedPgEvent,
} from '@dsh-server/storage-pg'
import type pg from 'pg'

const LIVE_EVENT_BATCH_MS = 200
const RETRY_BASE_DELAY_MS = 500
const RETRY_MAX_DELAY_MS = 5_000

class TenantPgSessionHandle implements SessionHandle {
  private closed = false
  private closing?: Promise<void>
  private chain: Promise<void> = Promise.resolve()
  private batchTimer?: NodeJS.Timeout
  private draining?: Promise<void>
  private ownershipLost = false
  private consecutiveFailures = 0
  private lastErrorReporter?: (err: unknown) => void

  constructor(
    public readonly id: SessionId,
    public readonly header: SessionHeader,
    public readonly inheritedEventCount: SessionLogOffset,
    public readonly access: SessionAccess,
    private readonly logStore: PgSessionLogStore,
    private readonly onFlushed: (id: SessionId) => void,
    private readonly onClosed: (handle: TenantPgSessionHandle) => void,
  ) {}

  private assertOpen(op: string): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, op)
  }

  private enqueueChain<T>(op: () => Promise<T>): Promise<T> {
    const run = this.chain.then(op)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async flushLogStoreOnce(): Promise<void> {
    if (!this.logStore.isWriterHeld(String(this.id))) {
      this.ownershipLost = true
      throw new SessionOwnershipLostError(this.id)
    }
    if (!this.logStore.hasPending(String(this.id))) return
    try {
      await this.logStore.flushSession(String(this.id))
      this.consecutiveFailures = 0
      this.onFlushed(this.id)
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'SESSION_OWNERSHIP_LOST' || code === 'SESSION_FENCE_STALE') {
        this.ownershipLost = true
        throw new SessionOwnershipLostError(this.id)
      }
      this.consecutiveFailures++
      throw err
    }
  }

  private async persistBatch(events: readonly SessionEvent[]): Promise<void> {
    if (events.length === 0) return
    const now = Date.now()
    const prepared = events.map((ev) => prepareStoredEvent(ev as unknown as PgStoredEvent, now))
    try {
      await this.logStore.appendPreparedEvents(String(this.id), prepared)
      this.consecutiveFailures = 0
      this.onFlushed(this.id)
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'SESSION_OWNERSHIP_LOST' || code === 'SESSION_FENCE_STALE') {
        this.ownershipLost = true
        throw new SessionOwnershipLostError(this.id)
      }
      this.consecutiveFailures++
      throw err
    }
  }

  private scheduleRetryBackoff(): void {
    if (this.closed || this.ownershipLost || this.batchTimer !== undefined) return
    if (!this.logStore.hasPending(String(this.id))) return
    const backoff = Math.min(
      RETRY_MAX_DELAY_MS,
      RETRY_BASE_DELAY_MS * Math.pow(2, Math.min(4, this.consecutiveFailures)),
    )
    const reporter =
      this.lastErrorReporter ??
      ((err: unknown) => logWarn('session-persistence', `Retry flush failed for session=${String(this.id)}`, err))
    this.scheduleBatchTimer(backoff, reporter)
  }

  private scheduleBatchTimer(delayMs: number, reportBackgroundFailure: (err: unknown) => void): void {
    if (this.closed || this.ownershipLost || this.batchTimer !== undefined) return
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined
      this.drainLive().catch((err) => {
        reportBackgroundFailure(err)
        this.scheduleRetryBackoff()
      })
    }, delayMs)
    this.batchTimer.unref()
  }

  /**
   * Snapshot one live `session/event` into an immutable `PreparedPgEvent` ONCE at enqueue time
   * directly into `logStore`'s single source-of-truth pending buffer (zero `structuredClone`,
   * zero double-requeue), and flush in bounded 200ms batches with bounded retry backoff.
   */
  enqueueLive(event: SessionEvent, reportBackgroundFailure: (err: unknown) => void): void {
    if (this.closed || this.ownershipLost || this.access !== 'write') return
    this.lastErrorReporter = reportBackgroundFailure
    if (!this.logStore.enqueuePrepared(String(this.id), prepareStoredEvent(event as unknown as PgStoredEvent))) {
      this.ownershipLost = true
      return
    }
    this.scheduleBatchTimer(LIVE_EVENT_BATCH_MS, reportBackgroundFailure)
  }

  /** Durably drain all buffered live events through the serialized write chain. */
  drainLive(): Promise<void> {
    return (this.draining ??= this.drainBuffered().finally(() => {
      this.draining = undefined
    }))
  }

  private async drainBuffered(): Promise<void> {
    if (this.batchTimer !== undefined) {
      clearTimeout(this.batchTimer)
      this.batchTimer = undefined
    }
    if (!this.logStore.isWriterHeld(String(this.id))) {
      this.ownershipLost = true
      throw new SessionOwnershipLostError(this.id)
    }
    try {
      while (this.logStore.hasPending(String(this.id))) {
        await this.enqueueChain(() => this.flushLogStoreOnce())
      }
    } catch (err) {
      // P1-4: If direct `handle.flush()` cleared batchTimer and hit a transient PG error,
      // reschedule retry backoff so buffered events are not orphaned if the session goes idle.
      this.scheduleRetryBackoff()
      throw err
    }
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
    if (events.length === 0) return
    await this.enqueueChain(() => this.persistBatch(events))
  }

  async flush(_options?: SessionHandleFlushOptions): Promise<void> {
    this.assertOpen('flush')
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
    if (this.ownershipLost || !this.logStore.isWriterHeld(String(this.id))) {
      this.ownershipLost = true
      throw new SessionOwnershipLostError(this.id)
    }
    await this.drainLive()
    await this.chain
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      let drainErr: unknown
      if (this.access === 'write' && !this.ownershipLost) {
        try {
          while (this.logStore.hasPending(String(this.id)) || this.draining) {
            await this.drainLive()
            await this.chain
          }
          await this.chain
        } catch (err) {
          drainErr = err
        }
      }
      this.closed = true
      if (this.batchTimer !== undefined) {
        clearTimeout(this.batchTimer)
        this.batchTimer = undefined
      }
      try {
        if (this.access === 'write') {
          await this.logStore.releaseWriter(String(this.id))
          this.onFlushed(this.id)
        }
      } finally {
        this.onClosed(this)
      }
      if (drainErr !== undefined) throw drainErr
    })()
    return this.closing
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
  /**
   * When true, lease renewal is driven by the Worker-level shared coordinator timer
   * (`PgSessionLogStore.renewLeasesForStores`) instead of spawning a per-user `setInterval`.
   */
  disableLocalLeaseTimer?: boolean
}

export class TenantPgSessionPersistenceService extends SessionPersistence {
  readonly logStore: PgSessionLogStore
  private leaseTimer: NodeJS.Timeout | null = null
  private readonly isNodeAlive?: (nodeId: string) => Promise<boolean>
  private readonly writers = new Map<string, TenantPgSessionHandle>()
  private readonly openHandles = new Set<TenantPgSessionHandle>()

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
      // DSH 0.4.0 contract: seed/prefix events arrive via `handle.append()`; all live events
      // committed after a Session enters `dsh-session-store` are routed via `session/event`,
      // durably barrier-flushed on `session/flush`, and drained/closed on `session/disposed`.
      const offEvent = ctx.on('session/event', (session, event) => {
        const sid = String(session.id)
        this.writers.get(sid)?.enqueueLive(event, (err) => {
          logWarn('session-persistence', `Background live event write failed for session=${sid} node=${nodeId}`, err)
        })
      })
      const offFlush = ctx.on('session/flush', (session) => {
        const sid = String(session.id)
        const writer = this.writers.get(sid)
        if (!writer) return undefined
        return writer.flush()
      })
      const offDisposed = ctx.on('session/disposed', (session) => {
        const sid = String(session.id)
        const writer = this.writers.get(sid)
        if (!writer) return
        void writer.close().catch((err) => {
          logWarn('session-persistence', `Final drain/close failed for session=${sid} node=${nodeId}`, err)
        })
      })

      if (!options?.disableLocalLeaseTimer) {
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
      }
      return async () => {
        offEvent()
        offFlush()
        offDisposed()
        if (this.leaseTimer) clearInterval(this.leaseTimer)
        this.leaseTimer = null
        await this.flushAndReleaseAll()
      }
    }, 'tenant-pg-persistence: live routing & lease heartbeat')
  }

  private adoptHandle(handle: TenantPgSessionHandle): TenantPgSessionHandle {
    this.openHandles.add(handle)
    if (handle.access === 'write') {
      this.writers.set(String(handle.id), handle)
    }
    return handle
  }

  private releaseHandle(handle: TenantPgSessionHandle): void {
    this.openHandles.delete(handle)
    const sid = String(handle.id)
    if (handle.access === 'write' && this.writers.get(sid) === handle) {
      this.writers.delete(sid)
    }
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
      return this.adoptHandle(
        new TenantPgSessionHandle(
          header.id,
          created.header as unknown as SessionHeader,
          created.inheritedEventCount as SessionLogOffset,
          'write',
          this.logStore,
          (id) => this.notifyFlushed(id),
          (h) => this.releaseHandle(h),
        ),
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
    return this.adoptHandle(
      new TenantPgSessionHandle(
        id,
        snap.header as unknown as SessionHeader,
        snap.inheritedEventCount as SessionLogOffset,
        access,
        this.logStore,
        (sidArg) => this.notifyFlushed(sidArg),
        (h) => this.releaseHandle(h),
      ),
    )
  }

  async flush(): Promise<void> {
    for (const writer of [...this.writers.values()]) {
      try {
        await writer.flush()
      } catch (err) {
        if (!(err instanceof SessionHandleClosedError)) {
          logWarn('session-persistence', `Flush failed for session=${String(writer.id)}`, err)
        }
      }
    }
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
    for (const handle of [...this.openHandles]) {
      try {
        await handle.close()
      } catch (err) {
        logWarn('session-persistence', `Handle close failed for session=${String(handle.id)}`, err)
      }
    }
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
