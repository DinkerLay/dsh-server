import fs from 'node:fs/promises'
import path from 'node:path'
import pg from 'pg'

const { Pool } = pg

export interface DbConfig {
  connectionString: string
  max?: number
  idleTimeoutMillis?: number
  connectionTimeoutMillis?: number
}

export function createPgPool(config: DbConfig): pg.Pool {
  return new Pool({
    connectionString: config.connectionString,
    max: config.max ?? Number(process.env.PG_POOL_MAX ?? 40),
    idleTimeoutMillis: config.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 15_000),
    allowExitOnIdle: true,
  })
}

export async function runMigrations(pool: pg.Pool, migrationsDir: string): Promise<string[]> {
  const client = await pool.connect()
  const applied: string[] = []
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    const entries = (await fs.readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort()

    const { rows } = await client.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    )
    const existing = new Set(rows.map((r) => r.version))

    for (const file of entries) {
      if (existing.has(file)) continue
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file])
        await client.query('COMMIT')
        applied.push(file)
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      }
    }
    return applied
  } finally {
    client.release()
  }
}
