import type pg from 'pg'
import { serializePgJson } from './json-sanitize.js'

export const GLOBAL_TABLE = '__global__'
export const GLOBAL_KEY = '__global__'

export interface LoadedKvUnit {
  tables: Record<string, Record<string, unknown>>
  global: unknown
  unitVersion: number | null
}

/**
 * Tenant-isolated PostgreSQL KV store backing DSH's `ctx.storage` (`storage-pg`).
 * Replaces local `storage-json` (`$DSH_HOME/storages/workspace.json`) so workspaces,
 * pinned/archived sessions, projection caches, and message feedback persist cleanly
 * across horizontally scaled Workers with strict `tenant_id` isolation.
 */
export class PgStorageRepository {
  constructor(private readonly pool: pg.Pool) {}

  async loadUnit(tenantId: string, unitName: string, declaredTables: readonly string[]): Promise<LoadedKvUnit> {
    const tables: Record<string, Record<string, unknown>> = {}
    for (const t of declaredTables) {
      tables[t] = {}
    }

    const { rows } = await this.pool.query<{
      table_name: string
      record_key: string
      unit_version: number
      value_json: unknown
    }>(
      `SELECT table_name, record_key, unit_version, value_json
       FROM storage_kv
       WHERE tenant_id = $1 AND unit_name = $2`,
      [tenantId, unitName],
    )

    let globalVal: unknown = null
    let unitVersion: number | null = null
    for (const row of rows) {
      if (unitVersion === null) unitVersion = row.unit_version
      if (row.table_name === GLOBAL_TABLE && row.record_key === GLOBAL_KEY) {
        globalVal = row.value_json
        continue
      }
      if (!tables[row.table_name]) {
        tables[row.table_name] = {}
      }
      tables[row.table_name]![row.record_key] = row.value_json
    }

    return { tables, global: globalVal, unitVersion }
  }

  async putRecordJson(
    tenantId: string,
    unitName: string,
    unitVersion: number,
    tableName: string,
    recordKey: string,
    preSerializedJson: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO storage_kv (tenant_id, unit_name, table_name, record_key, unit_version, value_json, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
       ON CONFLICT (tenant_id, unit_name, table_name, record_key)
       DO UPDATE SET value_json = EXCLUDED.value_json,
                     unit_version = EXCLUDED.unit_version,
                     updated_at = NOW()`,
      [tenantId, unitName, tableName, recordKey, unitVersion, preSerializedJson],
    )
  }

  async putRecord(
    tenantId: string,
    unitName: string,
    unitVersion: number,
    tableName: string,
    recordKey: string,
    value: unknown,
  ): Promise<void> {
    await this.putRecordJson(tenantId, unitName, unitVersion, tableName, recordKey, serializePgJson(value ?? null))
  }

  async deleteRecord(tenantId: string, unitName: string, tableName: string, recordKey: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM storage_kv
       WHERE tenant_id = $1 AND unit_name = $2 AND table_name = $3 AND record_key = $4`,
      [tenantId, unitName, tableName, recordKey],
    )
  }

  async deleteRecords(
    tenantId: string,
    unitName: string,
    tableName: string,
    recordKeys: readonly string[],
  ): Promise<void> {
    if (recordKeys.length === 0) return
    const deduped = [...new Set(recordKeys)]
    await this.pool.query(
      `DELETE FROM storage_kv
       WHERE tenant_id = $1 AND unit_name = $2 AND table_name = $3 AND record_key = ANY($4::text[])`,
      [tenantId, unitName, tableName, deduped],
    )
  }

  async setGlobal(tenantId: string, unitName: string, unitVersion: number, value: unknown): Promise<void> {
    await this.putRecord(tenantId, unitName, unitVersion, GLOBAL_TABLE, GLOBAL_KEY, value)
  }

  async deleteTenantStorage(tenantId: string): Promise<void> {
    await this.pool.query(`DELETE FROM storage_kv WHERE tenant_id = $1`, [tenantId])
  }
}
