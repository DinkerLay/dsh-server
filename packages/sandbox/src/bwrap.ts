import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assertPathInsideRoot, canonicalizeWithAncestors } from './containment.js'

export const SANDBOX_RUNNER_FAILURE_SIGNATURES = ['bwrap: ', 'dsh-sandbox: '] as const

export interface HardenedBwrapOptions {
  /** User's dedicated workspace directory (the ONLY user path visible inside the sandbox). */
  userWorkspace: string
  /** Parent directory containing ALL users' workspaces (masked with empty tmpfs). */
  usersRoot: string
  /** DSH server home directory containing server data/logs/credentials (masked with empty tmpfs). */
  dshHome: string
  /** Sandbox mode: 'workspace-write' (RW on userWorkspace) or 'read-only' (RO on userWorkspace). */
  mode: 'read-only' | 'workspace-write'
  /** Working directory inside userWorkspace. Defaults to userWorkspace. */
  cwd?: string
  /** Allow outbound network inside sandbox. Defaults to false (--unshare-net). */
  allowNetwork?: boolean
  /** Max CPU seconds per command via prlimit. Defaults to 120. */
  maxCpuSec?: number
  /** Max processes/threads via prlimit. Defaults to 64. */
  maxProcs?: number
  /** Max single file size written in bytes via prlimit. Defaults to 256 MiB. */
  maxFileBytes?: number
  /** Max Node V8 heap inside sandbox in MiB. Defaults to 512. */
  nodeMaxOldSpaceMb?: number
  /** Command argv to execute inside the sandbox. */
  command: string[]
}

const SAFE_PATH = '/opt/nvm/versions/node/v24.24.0/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

function existsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * Build hardened Linux Bubblewrap (`bwrap`) arguments that enforce BOTH write AND
 * read isolation for multi-user execution on a shared DSH host:
 *
 * 1. Read-only system root (`--ro-bind / /`) so standard compilers/interpreters work.
 * 2. Masks `dshHome`, `usersRoot`, and `/tmp` with empty `--tmpfs` mounts, so user code
 *    CANNOT read other users' files, DSH server data, SQLite/PG configs, or host `/tmp`.
 * 3. Bind-mounts ONLY this user's own workspace (`--bind` in workspace-write, `--ro-bind` in read-only).
 * 4. Clears ALL host environment variables (`--clearenv`) so `DATABASE_URL`, `DEEPSEEK_API_KEY`,
 *    and cookie secrets never enter user code.
 * 5. Isolates PID namespace (`--unshare-pid`), optionally network (`--unshare-net`), and
 *    applies `prlimit` CPU/nproc/fsize caps against DoS & fork bombs.
 */
export function buildHardenedBwrapArgs(opts: HardenedBwrapOptions): string[] {
  if (opts.command.length === 0) {
    throw new Error('dsh-sandbox: empty command')
  }
  const canonUsersRoot = canonicalizeWithAncestors(opts.usersRoot)
  const canonDshHome = canonicalizeWithAncestors(opts.dshHome)
  const canonWorkspace = assertPathInsideRoot(opts.userWorkspace, canonUsersRoot)
  const canonCwd = opts.cwd ? assertPathInsideRoot(opts.cwd, canonWorkspace) : canonWorkspace

  if (!existsDir(canonWorkspace)) {
    throw new Error(`dsh-sandbox: user workspace does not exist: ${canonWorkspace}`)
  }

  const args: string[] = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--unshare-pid',
    '--proc', '/proc',
    '--die-with-parent',
    '--cap-drop', 'ALL',
    '--new-session',
  ]

  if (!opts.allowNetwork) {
    args.push('--unshare-net')
  }

  // Mask sensitive host directories BEFORE mounting this user's single workspace.
  // Order matters in bwrap: mount broader parent tmpfs first, then bind specific child dir!
  const maskDirs = new Set<string>(['/tmp'])
  if (existsDir(canonDshHome)) maskDirs.add(canonDshHome)
  if (existsDir(canonUsersRoot)) maskDirs.add(canonUsersRoot)

  // Sort masks shallowest-first so nested mounts (e.g. usersRoot inside dshHome) work cleanly
  const sortedMasks = [...maskDirs].sort((a, b) => a.length - b.length)
  for (const dir of sortedMasks) {
    args.push('--tmpfs', dir)
  }

  // Ensure parent dir of userWorkspace exists on the tmpfs overlay and mount ONLY this user's workspace
  const userDir = path.dirname(canonWorkspace)
  if (userDir !== canonUsersRoot) {
    args.push('--dir', userDir)
  }
  args.push('--dir', canonWorkspace)

  if (opts.mode === 'workspace-write') {
    args.push('--bind', canonWorkspace, canonWorkspace)
  } else {
    args.push('--ro-bind', canonWorkspace, canonWorkspace)
  }

  args.push('--chdir', canonCwd)

  // Strip ALL host secrets from child environment
  args.push(
    '--clearenv',
    '--setenv', 'PATH', SAFE_PATH,
    '--setenv', 'HOME', canonWorkspace,
    '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'LC_ALL', 'C.UTF-8',
    '--setenv', 'TERM', 'xterm-256color',
    '--setenv', 'DSH_SANDBOX_MODE', opts.mode,
    '--setenv', 'NODE_OPTIONS', `--max-old-space-size=${opts.nodeMaxOldSpaceMb ?? 512}`,
  )

  args.push('--')

  const cpuSec = opts.maxCpuSec ?? Number(process.env.DSH_SANDBOX_MAX_CPU_SEC ?? 120)
  const maxProcs = opts.maxProcs ?? Number(process.env.DSH_SANDBOX_MAX_PROCS ?? 64)
  const maxFileBytes = opts.maxFileBytes ?? 256 * 1024 * 1024

  // Apply kernel rlimits inside the sandbox via prlimit when available
  if (fs.existsSync('/usr/bin/prlimit')) {
    args.push(
      '/usr/bin/prlimit',
      `--cpu=${cpuSec}`,
      `--nproc=${maxProcs}`,
      `--fsize=${maxFileBytes}`,
      '--',
    )
  }

  args.push(...opts.command)
  return args
}

export function isBwrapAvailable(): boolean {
  const res = spawnSync(
    'bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--', 'true'],
    { stdio: 'ignore', timeout: 5000 },
  )
  return res.status === 0
}

export async function runInUserSandbox(
  opts: HardenedBwrapOptions & { timeoutMs?: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  const start = Date.now()
  const args = buildHardenedBwrapArgs(opts)
  const timeoutMs = opts.timeoutMs ?? 30_000

  return new Promise((resolve, reject) => {
    const child = spawn('bwrap', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 1_048_576) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 1_048_576) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - start,
      })
    })
  })
}
