import type pg from 'pg'

export interface PgStoredSessionHeader {
  id: string
  version?: number
  createdAt?: number
  cwd?: string
  isSeeded?: boolean
  [key: string]: unknown
}

export interface PgStoredEvent {
  seq: number
  type: string
  timestamp?: number
  [key: string]: unknown
}

export interface PgSessionSnapshot {
  header: PgStoredSessionHeader
  revision: string
  eventCount: number
  inheritedEventCount: number
}

/**
 * High-concurrency PostgreSQL session event log engine.
 *
 * Uses MVCC row-level writes, batched unnest INSERTs on flush, and in-process
 * single-writer lease tracking so concurrent sessions never contend on a global
 * SQLite write lock.
 */
export class PgSessionLogStore {
  private readonly activeWriters = new Set<string>()
  private readonly pendingBuffers = new Map<string, PgStoredEvent[]>()
  private readonly flushing = new Map<string, Promise<void>>()

  constructor(private readonly pool: pg.Pool) {}

  async createSession(
    header: PgStoredSessionHeader,
    options?: {
      userId?: string | null
      inheritedEventCount?: number
      parentSource?: {
        sessionId: string
        endSeq: number
        continuation: readonly PgStoredEvent[]
      }
    },
  ): Promise<{ header: PgStoredSessionHeader; inheritedEventCount: number }> {
    const sessionId = header.id
    if (this.activeWriters.has(sessionId)) {
      throw Object.assign(new Error(`Session already owned: ${sessionId}`), {
        code: 'SESSION_ALREADY_OWNED',
      })
    }

    const inheritedCount = options?.inheritedEventCount ?? (options?.parentSource?.endSeq ?? 0)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const existing = await client.query('SELECT 1 FROM session_meta WHERE session_id = $1', [sessionId])
      if (existing.rowCount && existing.rowCount > 0) {
        throw Object.assign(new Error(`Session already exists: ${sessionId}`), {
          code: 'SESSION_ALREADY_EXISTS',
        })
      }

      if (options?.parentSource) {
        await this.flushSession(options.parentSource.sessionId)
        const { rows: parentRows } = await client.query<{ event_count: number }>(
          'SELECT event_count FROM session_meta WHERE session_id = $1',
          [options.parentSource.sessionId],
        )
        if (!parentRows[0]) {
          throw Object.assign(new Error(`Parent session not found: ${options.parentSource.sessionId}`), {
            code: 'SESSION_PERSISTENCE_NOT_FOUND',
          })
        }
        if (parentRows[0].event_count < options.parentSource.endSeq) {
          throw new Error(
            `Parent ${options.parentSource.sessionId} has ${parentRows[0].event_count} events < endSeq ${options.parentSource.endSeq}`,
          )
        }
      }

      const initialEventCount =
        (options?.parentSource?.endSeq ?? 0) + (options?.parentSource?.continuation.length ?? 0)

      await client.query(
        `INSERT INTO session_meta (
           session_id, user_id, parent_session_id, parent_end_seq, cwd,
           format_version, event_count, header_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          sessionId,
          options?.userId ?? null,
          options?.parentSource?.sessionId ?? null,
          options?.parentSource?.endSeq ?? null,
          typeof header.cwd === 'string' ? header.cwd : null,
          typeof header.version === 'number' ? header.version : 4,
          initialEventCount,
          JSON.stringify({ ...header, __inheritedEventCount: inheritedCount }),
        ],
      )

      if (options?.parentSource && options.parentSource.endSeq > 0) {
        await client.query(
          `INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload)
           SELECT $1, seq, event_type, ts_ms, payload
           FROM session_events
           WHERE session_id = $2 AND seq < $3
           ORDER BY seq ASC`,
          [sessionId, options.parentSource.sessionId, options.parentSource.endSeq],
        )
      }

      if (options?.parentSource && options.parentSource.continuation.length > 0) {
        await this.insertEventsTx(client, sessionId, options.parentSource.continuation)
      }

      await client.query('COMMIT')
      this.activeWriters.add(sessionId)
      return { header, inheritedEventCount: inheritedCount }
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  acquireWriter(sessionId: string): void {
    if (this.activeWriters.has(sessionId)) {
      throw Object.assign(new Error(`Session already owned: ${sessionId}`), {
        code: 'SESSION_ALREADY_OWNED',
      })
    }
    this.activeWriters.add(sessionId)
  }

  async releaseWriter(sessionId: string): Promise<void> {
    try {
      await this.flushSession(sessionId)
    } finally {
      this.activeWriters.delete(sessionId)
    }
  }

  isWriterHeld(sessionId: string): boolean {
    return this.activeWriters.has(sessionId)
  }

  async appendEvents(sessionId: string, events: readonly PgStoredEvent[]): Promise<void> {
    if (events.length === 0) return
    if (!this.activeWriters.has(sessionId)) {
      throw Object.assign(new Error(`Write ownership lost: ${sessionId}`), {
        code: 'SESSION_OWNERSHIP_LOST',
      })
    }
    let buf = this.pendingBuffers.get(sessionId)
    if (!buf) {
      buf = []
      this.pendingBuffers.set(sessionId, buf)
    }
    for (const ev of events) buf.push(ev)
    // DSH's SessionHandle.append() contract requires durability per batch so container
    // restarts never lose recent messages and RAM buffers never accumulate unboundedly.
    await this.flushSession(sessionId)
  }

  async flushSession(sessionId: string): Promise<void> {
    const existing = this.flushing.get(sessionId)
    if (existing) await existing

    const buf = this.pendingBuffers.get(sessionId)
    if (!buf || buf.length === 0) return
    const batch = buf.splice(0, buf.length)

    const p = (async () => {
      const seqs: number[] = []
      const types: string[] = []
      const timestamps: number[] = []
      const payloads: string[] = []
      const now = Date.now()
      for (const ev of batch) {
        seqs.push(ev.seq)
        types.push(String(ev.type ?? 'unknown'))
        timestamps.push(typeof ev.timestamp === 'number' ? ev.timestamp : now)
        // PostgreSQL jsonb rejects \u0000 NUL code points that can appear in raw tool output
        payloads.push(JSON.stringify(ev).replace(/\\u0000/g, ''))
      }
      const lastSeq = batch[batch.length - 1]!.seq
      try {
        // Single atomic PostgreSQL CTE statement: collapses 4 network round-trips
        // (BEGIN + INSERT + UPDATE + COMMIT) into 1 round-trip with full ACID atomicity.
        await this.pool.query(
          `WITH ins AS (
             INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload)
             SELECT $1, u.seq, u.event_type, u.ts_ms, u.payload::jsonb
             FROM UNNEST($2::int[], $3::text[], $4::bigint[], $5::text[])
               AS u(seq, event_type, ts_ms, payload)
             ON CONFLICT (session_id, seq) DO NOTHING
           )
           UPDATE session_meta
           SET event_count = GREATEST(event_count, $6),
               updated_at = NOW()
           WHERE session_id = $1`,
          [sessionId, seqs, types, timestamps, payloads, lastSeq + 1],
        )
      } catch (err) {
        // Re-prepend failed events so no acknowledged event is lost
        const cur = this.pendingBuffers.get(sessionId) ?? []
        this.pendingBuffers.set(sessionId, [...batch, ...cur])
        throw err
      }
    })()

    this.flushing.set(sessionId, p)
    try {
      await p
    } finally {
      if (this.flushing.get(sessionId) === p) this.flushing.delete(sessionId)
    }
  }

  async flushAll(): Promise<void> {
    const ids = [...this.pendingBuffers.keys()]
    await Promise.all(ids.map((id) => this.flushSession(id)))
  }

  async readEvents(sessionId: string, offset = 0, length?: number): Promise<PgStoredEvent[]> {
    // Ensure reads observe all acknowledged appends on this backend
    await this.flushSession(sessionId)
    const params: unknown[] = [sessionId, Math.max(0, offset)]
    let sql = `SELECT payload FROM session_events WHERE session_id = $1 AND seq >= $2 ORDER BY seq ASC`
    if (length !== undefined && Number.isFinite(length)) {
      sql += ` LIMIT $3`
      params.push(Math.max(0, length))
    }
    const { rows } = await this.pool.query<{ payload: PgStoredEvent }>(sql, params)
    return rows.map((r) => r.payload)
  }

  async statSession(sessionId: string): Promise<PgSessionSnapshot | undefined> {
    const pending = this.pendingBuffers.get(sessionId)?.length ?? 0
    const { rows } = await this.pool.query<{
      header_json: PgStoredSessionHeader
      event_count: number
      updated_at: Date
    }>('SELECT header_json, event_count, updated_at FROM session_meta WHERE session_id = $1', [sessionId])
    const row = rows[0]
    if (!row) return undefined
    const header = { ...row.header_json }
    const inheritedEventCount = Number(header.__inheritedEventCount ?? 0)
    delete header.__inheritedEventCount
    const totalCount = Number(row.event_count) + pending
    return {
      header,
      inheritedEventCount,
      eventCount: totalCount,
      revision: `${totalCount}:${new Date(row.updated_at).getTime()}`,
    }
  }

  async listSessions(): Promise<PgSessionSnapshot[]> {
    const { rows } = await this.pool.query<{
      session_id: string
      header_json: PgStoredSessionHeader
      event_count: number
      updated_at: Date
    }>('SELECT session_id, header_json, event_count, updated_at FROM session_meta ORDER BY updated_at DESC')

    return rows.map((row) => {
      const pending = this.pendingBuffers.get(row.session_id)?.length ?? 0
      const header = { ...row.header_json }
      const inheritedEventCount = Number(header.__inheritedEventCount ?? 0)
      delete header.__inheritedEventCount
      const totalCount = Number(row.event_count) + pending
      return {
        header,
        inheritedEventCount,
        eventCount: totalCount,
        revision: `${totalCount}:${new Date(row.updated_at).getTime()}`,
      }
    })
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.pendingBuffers.delete(sessionId)
    await this.pool.query('DELETE FROM session_meta WHERE session_id = $1', [sessionId])
  }

  private async insertEventsTx(
    client: pg.PoolClient,
    sessionId: string,
    events: readonly PgStoredEvent[],
  ): Promise<void> {
    const seqs: number[] = []
    const types: string[] = []
    const timestamps: number[] = []
    const payloads: string[] = []
    const now = Date.now()
    for (const ev of events) {
      seqs.push(ev.seq)
      types.push(String(ev.type ?? 'unknown'))
      timestamps.push(typeof ev.timestamp === 'number' ? ev.timestamp : now)
      payloads.push(JSON.stringify(ev))
    }
    await client.query(
      `INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload)
       SELECT $1, u.seq, u.event_type, u.ts_ms, u.payload::jsonb
       FROM UNNEST($2::int[], $3::text[], $4::bigint[], $5::text[]) AS u(seq, event_type, ts_ms, payload)
       ON CONFLICT (session_id, seq) DO NOTHING`,
      [sessionId, seqs, types, timestamps, payloads],
    )
  }
}
