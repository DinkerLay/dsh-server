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
  time?: number
  timestamp?: number
  [key: string]: unknown
}

export interface PgSessionSnapshot {
  header: PgStoredSessionHeader
  revision: string
  eventCount: number
  inheritedEventCount: number
  ownerNodeId?: string | null
  ownerFence?: number
}

export interface PgSessionSearchHit {
  sessionId: string
  cwd: string | null
  createdAt: number
  seq: number
  eventType: string
  tsMs: number
  snippet: string
}

/** Extract searchable plain text from a raw DSH session event for PG FTS / CJK search. */
export function extractSearchText(ev: PgStoredEvent): string {
  const parts: string[] = []
  const visit = (val: unknown, depth: number): void => {
    if (depth > 6 || val === null || val === undefined) return
    if (typeof val === 'string') {
      if (val.length > 0 && val.length <= 20_000) parts.push(val)
      return
    }
    if (Array.isArray(val)) {
      for (const item of val.slice(0, 32)) visit(item, depth + 1)
      return
    }
    if (typeof val === 'object') {
      const rec = val as Record<string, unknown>
      for (const key of [
        'data',
        'parts',
        'text',
        'content',
        'delta',
        'reasoning',
        'prompt',
        'title',
        'summary',
        'output',
        'result',
        'command',
        'args',
        'stdout',
        'stderr',
        'thinking',
        'message',
      ]) {
        if (key in rec) visit(rec[key], depth + 1)
      }
    }
  }
  visit(ev, 0)
  return parts.join(' ').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, 16_000)
}

/**
 * High-concurrency, multi-node PostgreSQL session event log engine.
 *
 * v2 guarantees:
 * 1. DB-level fencing (`owner_node_id`, `owner_fence`, `lease_expires_at`) on `session_meta`
 *    prevents split-brain writes when a Worker crashes or freezes and another Worker takes over.
 * 2. Every batch flushes durably via a single atomic PostgreSQL CTE (zero restart loss).
 * 3. Extracts `search_text` into `session_events` so full-text & CJK substring search runs
 *    directly in PostgreSQL without per-user in-memory SQLite FTS indexes.
 */
export class PgSessionLogStore {
  private readonly activeWriters = new Set<string>()
  private readonly activeFences = new Map<string, number>()
  private readonly pendingBuffers = new Map<string, PgStoredEvent[]>()
  private readonly flushing = new Map<string, Promise<void>>()
  private readonly nodeId: string
  private readonly leaseMs: number

  constructor(
    private readonly pool: pg.Pool,
    options?: { nodeId?: string; leaseMs?: number },
  ) {
    this.nodeId = options?.nodeId ?? process.env.DSH_NODE_ID ?? 'node-local'
    this.leaseMs = options?.leaseMs ?? 90_000
  }

  get currentNodeId(): string {
    return this.nodeId
  }

  getHeldFence(sessionId: string): number | undefined {
    return this.activeFences.get(sessionId)
  }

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
  ): Promise<{ header: PgStoredSessionHeader; inheritedEventCount: number; ownerFence: number }> {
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
           format_version, event_count, header_json,
           owner_node_id, owner_fence, lease_expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, NOW() + ($10::bigint * INTERVAL '1 millisecond'))`,
        [
          sessionId,
          options?.userId ?? null,
          options?.parentSource?.sessionId ?? null,
          options?.parentSource?.endSeq ?? null,
          typeof header.cwd === 'string' ? header.cwd : null,
          typeof header.version === 'number' ? header.version : 4,
          initialEventCount,
          JSON.stringify({ ...header, __inheritedEventCount: inheritedCount }),
          this.nodeId,
          this.leaseMs,
        ],
      )

      if (options?.parentSource && options.parentSource.endSeq > 0) {
        await client.query(
          `INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload, search_text)
           SELECT $1, seq, event_type, ts_ms, payload, search_text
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
      this.activeFences.set(sessionId, 1)
      return { header, inheritedEventCount: inheritedCount, ownerFence: 1 }
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  private readonly acquiringWriters = new Set<string>()

  /**
   * Synchronous in-process writer reservation (backwards-compatible with single-node callers),
   * paired with async DB fencing via `acquireFence()` for multi-worker failover safety.
   */
  acquireWriter(sessionId: string): void {
    if (this.activeWriters.has(sessionId) || this.acquiringWriters.has(sessionId)) {
      throw Object.assign(new Error(`Session already owned: ${sessionId}`), {
        code: 'SESSION_ALREADY_OWNED',
      })
    }
    this.activeWriters.add(sessionId)
  }

  /**
   * Atomically claim or take over DB-level write ownership on a session by incrementing
   * `owner_fence`.
   *
   * State-machine invariants:
   * 1. Rejects synchronous AND concurrent duplicate local open on the same Worker (`SESSION_ALREADY_OWNED`).
   * 2. Defaults to `forceTakeover = false`: only acquires when unowned or remote lease expired.
   * 3. `forceTakeover = true` supports atomic CAS (`expectedOwnerNodeId`, `expectedFence`) so a
   *    failover racer can NEVER steal a lease that another live Worker already acquired in the meantime.
   */
  async acquireFence(
    sessionId: string,
    options?: { forceTakeover?: boolean; expectedOwnerNodeId?: string; expectedFence?: number },
  ): Promise<number> {
    if (this.activeWriters.has(sessionId) || this.acquiringWriters.has(sessionId)) {
      throw Object.assign(new Error(`Session already owned by this worker: ${sessionId}`), {
        code: 'SESSION_ALREADY_OWNED',
      })
    }
    this.acquiringWriters.add(sessionId)
    try {
      const force = options?.forceTakeover ?? false
      let sql: string
      let params: unknown[]

      if (force) {
        if (options?.expectedOwnerNodeId !== undefined && options?.expectedFence !== undefined) {
          sql = `UPDATE session_meta
                 SET owner_node_id = $2,
                     owner_fence = owner_fence + 1,
                     lease_expires_at = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                     updated_at = NOW()
                 WHERE session_id = $1
                   AND owner_node_id = $4
                   AND owner_fence = $5
                 RETURNING owner_fence::text`
          params = [sessionId, this.nodeId, this.leaseMs, options.expectedOwnerNodeId, options.expectedFence]
        } else {
          sql = `UPDATE session_meta
                 SET owner_node_id = $2,
                     owner_fence = owner_fence + 1,
                     lease_expires_at = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                     updated_at = NOW()
                 WHERE session_id = $1
                 RETURNING owner_fence::text`
          params = [sessionId, this.nodeId, this.leaseMs]
        }
      } else {
        sql = `UPDATE session_meta
               SET owner_node_id = $2,
                   owner_fence = owner_fence + 1,
                   lease_expires_at = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                   updated_at = NOW()
               WHERE session_id = $1
                 AND (owner_node_id IS NULL OR owner_node_id = $2 OR lease_expires_at IS NULL OR lease_expires_at < NOW())
               RETURNING owner_fence::text`
        params = [sessionId, this.nodeId, this.leaseMs]
      }

      const { rows } = await this.pool.query<{ owner_fence: string }>(sql, params)
      if (!rows[0]) {
        throw Object.assign(new Error(`Session fenced by another active worker: ${sessionId}`), {
          code: 'SESSION_ALREADY_OWNED',
        })
      }
      const fence = Number(rows[0].owner_fence)
      this.activeWriters.add(sessionId)
      this.activeFences.set(sessionId, fence)
      return fence
    } finally {
      this.acquiringWriters.delete(sessionId)
    }
  }

  /**
   * Renew leases strictly for sessions whose `(owner_node_id, owner_fence)` still match PG.
   * Any session whose fence was superseded by another Worker is immediately evicted from local
   * writer maps and returned in `lostSessionIds`.
   */
  async renewLeases(): Promise<{ renewed: number; lostSessionIds: string[] }> {
    if (this.activeFences.size === 0) return { renewed: 0, lostSessionIds: [] }
    const entries = [...this.activeFences.entries()]
    const ids = entries.map(([sid]) => sid)
    const fences = entries.map(([, fence]) => fence)
    const { rows } = await this.pool.query<{ session_id: string }>(
      `UPDATE session_meta m
       SET lease_expires_at = NOW() + ($3::bigint * INTERVAL '1 millisecond')
       FROM UNNEST($1::text[], $2::bigint[]) AS u(session_id, expected_fence)
       WHERE m.session_id = u.session_id
         AND m.owner_node_id = $4
         AND m.owner_fence = u.expected_fence
       RETURNING m.session_id`,
      [ids, fences, this.leaseMs, this.nodeId],
    )
    const renewedSet = new Set(rows.map((r) => r.session_id))
    const lostSessionIds: string[] = []
    for (const [sid, expectedFence] of entries) {
      if (!renewedSet.has(sid) && this.activeFences.get(sid) === expectedFence) {
        this.activeWriters.delete(sid)
        this.activeFences.delete(sid)
        lostSessionIds.push(sid)
      }
    }
    return { renewed: renewedSet.size, lostSessionIds }
  }

  async releaseWriter(sessionId: string): Promise<void> {
    const fence = this.activeFences.get(sessionId)
    try {
      await this.flushSession(sessionId)
    } finally {
      this.activeWriters.delete(sessionId)
      this.activeFences.delete(sessionId)
      if (fence !== undefined) {
        await this.pool
          .query(
            `UPDATE session_meta
             SET owner_node_id = NULL, lease_expires_at = NULL
             WHERE session_id = $1 AND owner_node_id = $2 AND owner_fence = $3`,
            [sessionId, this.nodeId, fence],
          )
          .catch((err) => {
            console.warn(
              `[storage-pg] Failed releasing writer lease session=${sessionId} node=${this.nodeId} fence=${fence}:`,
              err instanceof Error ? err.message : String(err),
            )
          })
      }
    }
  }

  async releaseAllWritersForNode(): Promise<void> {
    const ids = [...this.activeWriters]
    await Promise.allSettled(ids.map((id) => this.releaseWriter(id)))
  }

  isWriterHeld(sessionId: string): boolean {
    return this.activeWriters.has(sessionId) || this.acquiringWriters.has(sessionId)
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
    await this.flushSession(sessionId)
  }

  async flushSession(sessionId: string): Promise<void> {
    const existing = this.flushing.get(sessionId)
    if (existing) await existing

    const buf = this.pendingBuffers.get(sessionId)
    if (!buf || buf.length === 0) return
    const batch = buf.splice(0, buf.length)

    const heldFence = this.activeFences.get(sessionId)

    const p = (async () => {
      const seqs: number[] = []
      const types: string[] = []
      const timestamps: number[] = []
      const payloads: string[] = []
      const searchTexts: string[] = []
      const now = Date.now()
      let maxSeq = 0
      for (const ev of batch) {
        seqs.push(ev.seq)
        if (ev.seq > maxSeq) maxSeq = ev.seq
        types.push(String(ev.type ?? 'unknown'))
        timestamps.push(typeof ev.time === 'number' ? ev.time : typeof ev.timestamp === 'number' ? ev.timestamp : now)
        payloads.push(JSON.stringify(ev).replace(/\\u0000/g, ''))
        searchTexts.push(extractSearchText(ev))
      }
      const nextEventCount = maxSeq + 1
      try {
        if (heldFence !== undefined) {
          // Fenced atomic CTE: only inserts events if this Worker still holds the latest owner_fence!
          const { rowCount } = await this.pool.query(
            `WITH guard AS (
               UPDATE session_meta
               SET event_count = GREATEST(event_count, $6),
                   lease_expires_at = NOW() + ($8::bigint * INTERVAL '1 millisecond'),
                   updated_at = NOW()
               WHERE session_id = $1 AND owner_fence = $7
               RETURNING session_id
             ),
             ins AS (
               INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload, search_text)
               SELECT g.session_id, u.seq, u.event_type, u.ts_ms, u.payload::jsonb, u.search_text
               FROM guard g
               CROSS JOIN UNNEST($2::int[], $3::text[], $4::bigint[], $5::text[], $9::text[])
                 AS u(seq, event_type, ts_ms, payload, search_text)
               ON CONFLICT (session_id, seq) DO NOTHING
             )
             SELECT session_id FROM guard`,
            [sessionId, seqs, types, timestamps, payloads, nextEventCount, heldFence, this.leaseMs, searchTexts],
          )
          if (!rowCount || rowCount === 0) {
            this.activeWriters.delete(sessionId)
            this.activeFences.delete(sessionId)
            throw Object.assign(new Error(`Session write fence stale for ${sessionId} (fence=${heldFence})`), {
              code: 'SESSION_FENCE_STALE',
            })
          }
        } else {
          await this.pool.query(
            `WITH ins AS (
               INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload, search_text)
               SELECT $1, u.seq, u.event_type, u.ts_ms, u.payload::jsonb, u.search_text
               FROM UNNEST($2::int[], $3::text[], $4::bigint[], $5::text[], $7::text[])
                 AS u(seq, event_type, ts_ms, payload, search_text)
               ON CONFLICT (session_id, seq) DO NOTHING
             )
             UPDATE session_meta
             SET event_count = GREATEST(event_count, $6),
                 updated_at = NOW()
             WHERE session_id = $1`,
            [sessionId, seqs, types, timestamps, payloads, nextEventCount, searchTexts],
          )
        }
      } catch (err) {
        if ((err as { code?: string })?.code !== 'SESSION_FENCE_STALE') {
          const cur = this.pendingBuffers.get(sessionId) ?? []
          this.pendingBuffers.set(sessionId, [...batch, ...cur])
        }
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

  async statSession(sessionId: string, userId?: string): Promise<PgSessionSnapshot | undefined> {
    const pending = this.pendingBuffers.get(sessionId)?.length ?? 0
    const params: unknown[] = [sessionId]
    let sql = `SELECT header_json, event_count, updated_at, owner_node_id, owner_fence
               FROM session_meta WHERE session_id = $1`
    if (userId) {
      sql += ` AND user_id = $2`
      params.push(userId)
    }
    const { rows } = await this.pool.query<{
      header_json: PgStoredSessionHeader
      event_count: number
      updated_at: Date
      owner_node_id: string | null
      owner_fence: string
    }>(sql, params)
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
      ownerNodeId: row.owner_node_id,
      ownerFence: Number(row.owner_fence ?? 0),
    }
  }

  async listSessions(userId?: string): Promise<PgSessionSnapshot[]> {
    const { rows } = await this.pool.query<{
      session_id: string
      header_json: PgStoredSessionHeader
      event_count: number
      updated_at: Date
      owner_node_id: string | null
      owner_fence: string
    }>(
      userId
        ? `SELECT session_id, header_json, event_count, updated_at, owner_node_id, owner_fence
           FROM session_meta WHERE user_id = $1 ORDER BY updated_at DESC`
        : `SELECT session_id, header_json, event_count, updated_at, owner_node_id, owner_fence
           FROM session_meta ORDER BY updated_at DESC`,
      userId ? [userId] : [],
    )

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
        ownerNodeId: row.owner_node_id,
        ownerFence: Number(row.owner_fence ?? 0),
      }
    })
  }

  /**
   * Tenant-isolated PostgreSQL full-text + CJK substring search over session events.
   * Replaces per-user in-memory SQLite FTS indexes (`session-search-sqlite`).
   */
  async searchSessions(opts: {
    userId?: string
    query: string
    workspacePaths?: readonly string[]
    sessionId?: string
    limit?: number
  }): Promise<PgSessionSearchHit[]> {
    const q = opts.query.trim()
    if (!q) return []
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100))
    const params: unknown[] = [`%${q}%`, q, limit]
    const conds: string[] = [
      `(COALESCE(e.search_text, '') ILIKE $1 OR to_tsvector('simple', COALESCE(e.search_text, '')) @@ plainto_tsquery('simple', $2))`,
    ]
    if (opts.userId) {
      params.push(opts.userId)
      conds.push(`m.user_id = $${params.length}`)
    }
    if (opts.sessionId) {
      params.push(opts.sessionId)
      conds.push(`m.session_id = $${params.length}`)
    }
    if (opts.workspacePaths && opts.workspacePaths.length > 0) {
      params.push([...opts.workspacePaths])
      conds.push(`m.cwd = ANY($${params.length}::text[])`)
    }

    const { rows } = await this.pool.query<{
      session_id: string
      cwd: string | null
      created_at: Date
      seq: number
      event_type: string
      ts_ms: string
      search_text: string
    }>(
      `SELECT DISTINCT ON (m.session_id)
         m.session_id, m.cwd, m.created_at, e.seq, e.event_type, e.ts_ms::text, COALESCE(e.search_text, '') AS search_text
       FROM session_events e
       JOIN session_meta m ON m.session_id = e.session_id
       WHERE ${conds.join(' AND ')}
       ORDER BY m.session_id, e.ts_ms DESC
       LIMIT $3`,
      params,
    )

    return rows.map((r) => {
      const idx = r.search_text.toLowerCase().indexOf(q.toLowerCase())
      const start = Math.max(0, idx >= 0 ? idx - 40 : 0)
      const snippet = r.search_text.slice(start, start + 180)
      return {
        sessionId: r.session_id,
        cwd: r.cwd,
        createdAt: r.created_at.getTime(),
        seq: r.seq,
        eventType: r.event_type,
        tsMs: Number(r.ts_ms),
        snippet,
      }
    })
  }

  async deleteSession(sessionId: string, userId?: string): Promise<void> {
    this.pendingBuffers.delete(sessionId)
    this.activeWriters.delete(sessionId)
    this.activeFences.delete(sessionId)
    if (userId) {
      await this.pool.query('DELETE FROM session_meta WHERE session_id = $1 AND user_id = $2', [sessionId, userId])
    } else {
      await this.pool.query('DELETE FROM session_meta WHERE session_id = $1', [sessionId])
    }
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
    const searchTexts: string[] = []
    const now = Date.now()
    for (const ev of events) {
      seqs.push(ev.seq)
      types.push(String(ev.type ?? 'unknown'))
      timestamps.push(typeof ev.time === 'number' ? ev.time : typeof ev.timestamp === 'number' ? ev.timestamp : now)
      payloads.push(JSON.stringify(ev).replace(/\\u0000/g, ''))
      searchTexts.push(extractSearchText(ev))
    }
    await client.query(
      `INSERT INTO session_events (session_id, seq, event_type, ts_ms, payload, search_text)
       SELECT $1, u.seq, u.event_type, u.ts_ms, u.payload::jsonb, u.search_text
       FROM UNNEST($2::int[], $3::text[], $4::bigint[], $5::text[], $6::text[]) AS u(seq, event_type, ts_ms, payload, search_text)
       ON CONFLICT (session_id, seq) DO NOTHING`,
      [sessionId, seqs, types, timestamps, payloads, searchTexts],
    )
  }
}
