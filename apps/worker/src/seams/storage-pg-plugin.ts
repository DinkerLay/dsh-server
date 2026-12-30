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
import type { PgStorageRepository } from '@dsh-server/storage-pg'

/**
 * Tenant-bound PostgreSQL implementation of DSH's `StorageBackend` (`ctx.storage`).
 *
 * Mounted inside each Per-User `UserHost` Cordis context under backend name `'json'`
 * so every native DSH storage domain (`workspace`, `session_projcache`, `message_feedback`)
 * persists directly to PostgreSQL `storage_kv` strictly partitioned by `tenant_id = userId`.
 * Eliminates `$DSH_HOME/storages/workspace.json` completely.
 */
export class TenantPgStorageBackend implements StorageBackend {
  private readonly openUnits = new Map<string, KvUnit>()
  private closed = false

  constructor(
    private readonly repo: PgStorageRepository,
    private readonly tenantId: string,
  ) {}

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
      const ensureOpen = () => {
        if (unitClosed || this.closed) {
          throw new StorageError('closed', `unit '${descriptor.name}' is closed`)
        }
      }

      const unit: KvUnit = {
        loadAll: async () => {
          ensureOpen()
          const loaded = await this.repo.loadUnit(this.tenantId, descriptor.name, descriptor.tables)
          return { tables: loaded.tables, global: loaded.global }
        },
        putRecord: async (table: string, key: string, value: unknown) => {
          ensureOpen()
          await this.repo.putRecord(this.tenantId, descriptor.name, descriptor.version, table, key, value)
        },
        deleteRecord: async (table: string, key: string) => {
          ensureOpen()
          await this.repo.deleteRecord(this.tenantId, descriptor.name, table, key)
        },
        deleteRecords: async (table: string, keys: readonly string[]) => {
          ensureOpen()
          await this.repo.deleteRecords(this.tenantId, descriptor.name, table, keys)
        },
        setGlobal: async (value: unknown) => {
          ensureOpen()
          await this.repo.setGlobal(this.tenantId, descriptor.name, descriptor.version, value)
        },
        close: async () => {
          unitClosed = true
          this.openUnits.delete(descriptor.name)
        },
      }

      this.openUnits.set(descriptor.name, unit)
      return unit
    },
  }

  async close(): Promise<void> {
    this.closed = true
    for (const unit of [...this.openUnits.values()]) {
      await unit.close()
    }
    this.openUnits.clear()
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
