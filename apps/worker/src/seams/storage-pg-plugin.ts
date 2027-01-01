import type { Context } from '@deepseek-ai/cordis'
import {
  StorageError,
  UNIT_NAME_RE,
  storageBackendServiceKey,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
} from '@deepseek-ai/dsh-storage'
import { GLOBAL_KEY, GLOBAL_TABLE, serializePgJson, type PgStorageRepository } from '@dsh-server/storage-pg'

function resolveKvDebounceMs(): number {
  const raw = Number(process.env.DSH_STORAGE_KV_DEBOUNCE_MS ?? 0)
  if (!Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(2_000, Math.floor(raw)))
}

interface PendingKvWrite {
  table: string
  key: string
  json: string
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>
}

/**
 * Tenant-bound PostgreSQL implementation of DSH's `StorageBackend` (`ctx.storage`).
 *
 * Mounted inside each Per-User `UserHost` Cordis context under backend name `'json'`
 * so every native DSH storage domain (`workspace`, `session_projcache`, `message_feedback`)
 * persists directly to PostgreSQL `storage_kv` strictly partitioned by `tenant_id = userId`.
 * Eliminates `$DSH_HOME/storages/workspace.json` completely and coalesces rapid overwrites
 * of the same `(table, key)` (same-tick microtask + in-flight coalescing by default, with zero
 * trailing-edge timer stall on sequential `await putRecord` calls) with strict linearizable ordering.
 */
export class TenantPgStorageBackend implements StorageBackend {
  private readonly openUnits = new Map<string, KvUnit>()
  private readonly debounceMs: number
  private closed = false

  constructor(
    private readonly repo: PgStorageRepository,
    private readonly tenantId: string,
    opts?: { debounceMs?: number },
  ) {
    this.debounceMs = opts?.debounceMs !== undefined ? Math.max(0, Math.floor(opts.debounceMs)) : resolveKvDebounceMs()
  }

  readonly kv: KvFacet = {
    open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
      if (this.closed) throw new StorageError('closed', 'storage-pg backend is closed')
      if (!UNIT_NAME_RE.test(descriptor.name)) {
        throw new StorageError('malformed-medium', `invalid unit name '${descriptor.name}'`)
      }
      for (const t of descriptor.tables) {
        if (!UNIT_NAME_RE.test(t)) {
          throw new StorageError('malformed-medium', `invalid table name '${t}' in unit '${descriptor.name}'`)
        }
      }
      if (this.openUnits.has(descriptor.name)) {
        throw new Error(`unit '${descriptor.name}' is already open for tenant '${this.tenantId}'`)
      }

      let unitClosed = false
      let closingPromise: Promise<void> | null = null
      const pending = new Map<string, PendingKvWrite>()
      let flushTimer: NodeJS.Timeout | null = null
      let microtaskScheduled = false
      let inFlightOps = 0
      let flushChain: Promise<void> = Promise.resolve()

      const makeCompoundKey = (table: string, key: string): string => `${table}\u0000${key}`

      const ensureOpen = () => {
        if (unitClosed || this.closed) {
          throw new StorageError('closed', `unit '${descriptor.name}' is closed`)
        }
      }

      const scheduleMicrotaskDrain = (): void => {
        if (microtaskScheduled || pending.size === 0) return
        microtaskScheduled = true
        queueMicrotask(() => {
          microtaskScheduled = false
          if (pending.size > 0) {
            void flushSnapshot()
          }
        })
      }

      const enqueueChainOp = <T>(op: () => Promise<T>): Promise<T> => {
        inFlightOps += 1
        const run = flushChain.then(op)
        flushChain = run.then(
          () => undefined,
          () => undefined,
        )
        void flushChain.finally(() => {
          inFlightOps -= 1
          if (inFlightOps === 0 && pending.size > 0 && this.debounceMs === 0) {
            scheduleMicrotaskDrain()
          }
        })
        return run
      }

      /**
       * Flush ONLY the snapshot of `pending` captured synchronously when called,
       * serialized on `flushChain` so later deletes/puts strictly preserve call order (P0-2).
       */
      const flushSnapshot = (): Promise<void> => {
        if (flushTimer) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        if (pending.size === 0) return flushChain
        const batch = [...pending.values()]
        pending.clear()
        const useFastJson = typeof this.repo.putRecordJson === 'function'
        return enqueueChainOp(async () => {
          await Promise.all(
            batch.map(async (item) => {
              try {
                if (useFastJson) {
                  await this.repo.putRecordJson(
                    this.tenantId,
                    descriptor.name,
                    descriptor.version,
                    item.table,
                    item.key,
                    item.json,
                  )
                } else {
                  await this.repo.putRecord(
                    this.tenantId,
                    descriptor.name,
                    descriptor.version,
                    item.table,
                    item.key,
                    JSON.parse(item.json),
                  )
                }
                for (const w of item.waiters) w.resolve()
              } catch (err) {
                for (const w of item.waiters) w.reject(err)
              }
            }),
          )
        })
      }

      const flushAllPending = async (): Promise<void> => {
        while (pending.size > 0) {
          await flushSnapshot()
        }
        await flushChain
      }

      const enqueuePut = (table: string, key: string, value: unknown): Promise<void> => {
        const json = serializePgJson(value ?? null)
        return new Promise<void>((resolve, reject) => {
          const ck = makeCompoundKey(table, key)
          const existing = pending.get(ck)
          if (existing) {
            existing.json = json
            existing.waiters.push({ resolve, reject })
          } else {
            pending.set(ck, { table, key, json, waiters: [{ resolve, reject }] })
          }
          if (this.debounceMs === 0) {
            // Leading-edge microtask + in-flight coalescing: zero 200ms timer stall on sequential awaits,
            // while still coalescing synchronous bursts and any overwrites arriving during an in-flight PG write.
            if (inFlightOps === 0) {
              scheduleMicrotaskDrain()
            }
          } else if (!flushTimer) {
            flushTimer = setTimeout(() => {
              flushTimer = null
              void flushSnapshot()
            }, this.debounceMs)
            flushTimer.unref()
          }
        })
      }

      const cancelPendingKeys = (table: string, keys: readonly string[]): void => {
        for (const k of keys) {
          const ck = makeCompoundKey(table, k)
          const superseded = pending.get(ck)
          if (superseded) {
            pending.delete(ck)
            for (const w of superseded.waiters) w.resolve()
          }
        }
      }

      const unit: KvUnit = {
        loadAll: async () => {
          ensureOpen()
          await flushAllPending()
          const loaded = await this.repo.loadUnit(this.tenantId, descriptor.name, descriptor.tables)
          return { tables: loaded.tables, global: loaded.global }
        },
        putRecord: async (table: string, key: string, value: unknown) => {
          ensureOpen()
          await enqueuePut(table, key, value)
        },
        deleteRecord: async (table: string, key: string) => {
          ensureOpen()
          cancelPendingKeys(table, [key])
          await enqueueChainOp(() => this.repo.deleteRecord(this.tenantId, descriptor.name, table, key))
        },
        deleteRecords: async (table: string, keys: readonly string[]) => {
          ensureOpen()
          cancelPendingKeys(table, keys)
          const keysCopy = [...keys]
          await enqueueChainOp(() => this.repo.deleteRecords(this.tenantId, descriptor.name, table, keysCopy))
        },
        setGlobal: async (value: unknown) => {
          ensureOpen()
          await enqueuePut(GLOBAL_TABLE, GLOBAL_KEY, value)
        },
        close: async () => {
          if (closingPromise) return closingPromise
          unitClosed = true
          this.openUnits.delete(descriptor.name)
          closingPromise = flushAllPending()
          await closingPromise
        },
      }

      this.openUnits.set(descriptor.name, unit)
      return unit
    },
  }

  async close(): Promise<void> {
    this.closed = true
    const units = [...this.openUnits.values()]
    this.openUnits.clear()
    for (const unit of units) {
      await unit.close()
    }
  }
}

export function mountTenantPgStorage(ctx: Context, repo: PgStorageRepository, tenantId: string): void {
  ctx.inject(['storage'], (storageCtx) => {
    const backend = new TenantPgStorageBackend(repo, tenantId)
    storageCtx.effect(() => {
      const unregister = storageCtx.storage.backend.register('json', backend)
      return async () => {
        unregister()
        await backend.close()
      }
    }, 'storage-pg: register json backend')
    storageCtx.provide(storageBackendServiceKey('json'), backend)
  })
}
