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
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { createPgPool, PgSessionLogStore, runMigrations, type PgStoredEvent, type PgStoredSessionHeader } from '@dsh-server/storage-pg'
import type pg from 'pg'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'session-persistence-pg'

export interface PgSessionPersistenceConfig {
  connectionString?: string
  poolMax?: number
  migrationsDir?: string
}

class PgSessionHandleImpl implements SessionHandle {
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
    if (this.closed) {
      throw new SessionHandleClosedError(this.id, op)
    }
  }

  async read(
    offset = 0,
    length?: number,
    _options?: SessionHandleReadOptions,
  ): Promise<SessionHandleReadResult> {
    this.assertOpen('read')
    const events = await this.logStore.readEvents(String(this.id), offset, length)
    return {
      eventState: 'detached',
      events: events as unknown as readonly SessionEvent[],
    }
  }

  async append(
    events: readonly SessionEvent[],
    _options?: SessionHandleAppendOptions,
  ): Promise<void> {
    this.assertOpen('append')
    if (this.access !== 'write') {
      throw new SessionReadOnlyError(this.id, 'append')
    }
    try {
      await this.logStore.appendEvents(String(this.id), events as unknown as readonly PgStoredEvent[])
    } catch (err) {
      if ((err as { code?: string }).code === 'SESSION_OWNERSHIP_LOST') {
        throw new SessionOwnershipLostError(this.id)
      }
      throw err
    }
  }

  async flush(_options?: SessionHandleFlushOptions): Promise<void> {
    this.assertOpen('flush')
    if (this.access !== 'write') {
      throw new SessionReadOnlyError(this.id, 'flush')
    }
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
 * Cordis Service implementing `@deepseek-ai/dsh-session-persistence` on PostgreSQL 16.
 * Replaces JSONL/SQLite in `profiles/dsh-server/cordis.patch.yml` so concurrent
 * multi-user sessions use MVCC row-level writes with zero file-lock contention.
 */
export class PgSessionPersistenceService extends SessionPersistence {
  private readonly logStore: PgSessionLogStore

  constructor(
    ctx: Context,
    pool: pg.Pool,
    storeIdentityRoot: string,
  ) {
    super(ctx, { kind: 'postgres', root: storeIdentityRoot })
    this.logStore = new PgSessionLogStore(pool)
  }

  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    try {
      const created = await this.logStore.createSession(
        header as unknown as PgStoredSessionHeader,
        {
          inheritedEventCount: options?.inheritedEventCount as number | undefined,
          parentSource: options?.parentSource
            ? {
                sessionId: String(options.parentSource.sessionId),
                endSeq: Number(options.parentSource.endSeq),
                continuation: options.parentSource.continuation as unknown as readonly PgStoredEvent[],
              }
            : undefined,
        },
      )
      this.notifyFlushed(header.id)
      return new PgSessionHandleImpl(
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

  async open(
    id: SessionId,
    access: SessionAccess,
    _options?: SessionPersistenceOpenOptions,
  ): Promise<SessionHandle> {
    const snap = await this.logStore.statSession(String(id))
    if (!snap) {
      throw new SessionPersistenceNotFoundError(id)
    }
    if (access === 'write') {
      try {
        this.logStore.acquireWriter(String(id))
      } catch (err) {
        if ((err as { code?: string }).code === 'SESSION_ALREADY_OWNED') {
          throw new SessionAlreadyOwnedError(id)
        }
        throw err
      }
    }
    return new PgSessionHandleImpl(
      id,
      snap.header as unknown as SessionHeader,
      snap.inheritedEventCount as SessionLogOffset,
      access,
      this.logStore,
      (sid) => this.notifyFlushed(sid),
    )
  }

  async flush(): Promise<void> {
    await this.logStore.flushAll()
  }

  async stat(
    id: SessionId,
    _options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    const snap = await this.logStore.statSession(String(id))
    if (!snap) return undefined
    return {
      header: snap.header as unknown as SessionHeader,
      formatStatus: 'current',
      revision: SessionPersistenceRevision(snap.revision),
      eventCount: snap.eventCount,
    }
  }

  async list(
    _options?: SessionPersistenceListOptions,
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    const snaps = await this.logStore.listSessions()
    return snaps.map((snap) => ({
      header: snap.header as unknown as SessionHeader,
      formatStatus: 'current',
      revision: SessionPersistenceRevision(snap.revision),
      eventCount: snap.eventCount,
    }))
  }

  capabilities(): SessionPersistenceCapabilities {
    return { delete: true }
  }

  async reserveDeletion(
    id: SessionId,
    _options?: SessionPersistenceReserveDeletionOptions,
  ): Promise<SessionDeletionReservation> {
    try {
      this.logStore.acquireWriter(String(id))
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
      if (settled) throw new Error(`Deletion reservation for "${id}" already settled`)
      settled = true
      try {
        await this.logStore.deleteSession(String(id))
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
}

export async function apply(ctx: Context, config: PgSessionPersistenceConfig = {}): Promise<void> {
  const connectionString =
    config.connectionString ??
    process.env.DATABASE_URL ??
    'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'

  const pool = createPgPool({
    connectionString,
    max: config.poolMax ?? Number(process.env.PG_POOL_MAX ?? 40),
  })

  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const migrationsDir = config.migrationsDir ?? path.resolve(__dirname, '../../../sql/migrations')
  await runMigrations(pool, migrationsDir)

  // Mask password in store identity string
  const safeId = connectionString.replace(/\/\/[^@]+@/, '//***@')
  new PgSessionPersistenceService(ctx, pool, safeId)

  ctx.effect(() => () => {
    void pool.end()
  })
}

export default { name, apply }
