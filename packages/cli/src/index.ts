import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPgPool, runMigrations } from '@dsh-server/storage-pg'

export interface LaunchOptions {
  host?: string
  port?: number
  trustedHosts?: string[]
  databaseUrl?: string
  dshHome?: string
  usersRoot?: string
  extraArgs?: string[]
}

/**
 * DSH 0.4.0 rejects wildcard bind addresses (`0.0.0.0` / `::`) at load time and requires
 * a concrete local interface IP. When running inside Docker bridge containers or cloud VMs,
 * `DSH_SERVER_HOST=auto` (or `0.0.0.0`) resolves the primary non-loopback IPv4 address.
 */
export function resolveBindHost(rawHost?: string): string {
  const trimmed = (rawHost ?? '127.0.0.1').trim()
  if (trimmed && trimmed !== 'auto' && trimmed !== '0.0.0.0' && trimmed !== '::') {
    return trimmed
  }
  const nets = os.networkInterfaces()
  for (const entries of Object.values(nets)) {
    if (!entries) continue
    for (const addr of entries) {
      if (addr.family === 'IPv4' && !addr.internal && addr.address) {
        return addr.address
      }
    }
  }
  return '127.0.0.1'
}

function loadDotEnvIfPresent(repoRoot: string): void {
  const envPath = path.join(repoRoot, '.env')
  if (!fs.existsSync(envPath)) return
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val
    }
  }
}

export function resolveRepoRoot(): string {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  // Works from both packages/cli/src and packages/cli/dist
  return path.resolve(__dirname, '../../..')
}

export async function launchDshServer(options: LaunchOptions = {}): Promise<ChildProcess> {
  const repoRoot = resolveRepoRoot()
  loadDotEnvIfPresent(repoRoot)

  const host = resolveBindHost(options.host ?? process.env.DSH_SERVER_HOST ?? '127.0.0.1')
  const port = options.port ?? Number(process.env.DSH_SERVER_PORT ?? 3080)
  const databaseUrl =
    options.databaseUrl ??
    process.env.DATABASE_URL ??
    'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'
  const dshHome = path.resolve(
    options.dshHome ?? process.env.DSH_HOME ?? path.join(repoRoot, '.dsh-data'),
  )
  const usersRoot = path.resolve(
    options.usersRoot ?? process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users'),
  )
  const trustedHosts =
    options.trustedHosts ??
    (process.env.DSH_SERVER_TRUSTED_HOSTS ?? 'localhost,127.0.0.1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  await fsp.mkdir(dshHome, { recursive: true, mode: 0o750 })
  await fsp.mkdir(usersRoot, { recursive: true, mode: 0o750 })

  // Ensure PostgreSQL migrations are applied before booting DSH 0.4.0
  const pool = createPgPool({ connectionString: databaseUrl, max: 4 })
  try {
    const applied = await runMigrations(pool, path.join(repoRoot, 'sql/migrations'))
    if (applied.length > 0) {
      console.log(`[dsh-server] Applied PostgreSQL migrations: ${applied.join(', ')}`)
    }
  } finally {
    await pool.end()
  }

  const patchPath = path.join(repoRoot, 'profiles/dsh-server/cordis.patch.yml')
  const shRunnerPath = path.join(repoRoot, 'packages/sandbox/scripts/bwrap-runner.sh')
  const jsRunnerPath = path.join(repoRoot, 'packages/sandbox/dist/bwrap-runner.js')
  const runnerPath =
    process.platform === 'linux' && fs.existsSync(shRunnerPath) ? shRunnerPath : jsRunnerPath
  const dshBin = path.join(repoRoot, 'node_modules/.bin/dsh')

  if (!fs.existsSync(dshBin)) {
    throw new Error(`DSH binary not found at ${dshBin}. Run pnpm install first.`)
  }
  if (!fs.existsSync(runnerPath)) {
    throw new Error(`Sandbox runner not found at ${runnerPath}. Run pnpm run build first.`)
  }

  const args: string[] = [
    'web',
    '--patch',
    patchPath,
    '--no-open',
    '--host',
    host,
    '--port',
    String(port),
  ]

  for (const th of trustedHosts) {
    if (th && th !== '127.0.0.1' && th !== 'localhost') {
      args.push('--trusted-host', th)
    }
  }

  if (options.extraArgs?.length) {
    args.push(...options.extraArgs)
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    DSH_HOME: dshHome,
    DSH_USERS_ROOT: usersRoot,
    DSH_SERVER_APP_DIR: repoRoot,
    DSH_SANDBOX_RUNNER: runnerPath,
    NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=4096',
  }

  console.log(`[dsh-server] Booting DeepSeek Harness 0.4.0-rc.2 multi-user server`)
  console.log(`[dsh-server] Listen: http://${host}:${port} | Admin: http://${host}:${port}/admin`)
  console.log(`[dsh-server] DSH_HOME: ${dshHome} | USERS_ROOT: ${usersRoot}`)

  const child = spawn(dshBin, args, {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  })

  return child
}
