import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPgPool, runMigrations } from './db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(__dirname, '../../../sql/migrations')
const connectionString =
  process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'

const pool = createPgPool({ connectionString, max: 4 })
try {
  const applied = await runMigrations(pool, migrationsDir)
  console.log(
    applied.length > 0
      ? `[db:migrate] Applied migrations: ${applied.join(', ')}`
      : '[db:migrate] Database is already up to date.',
  )
} finally {
  await pool.end()
}
