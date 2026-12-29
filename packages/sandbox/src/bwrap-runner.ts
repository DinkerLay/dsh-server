#!/usr/bin/env node
/**
 * Custom runnerCommand entrypoint for `@deepseek-ai/dsh-sandbox-local`.
 *
 * DSH invokes this binary with bwrap-compatible args:
 *   node bwrap-runner.js --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent [--tmpfs /tmp --bind <ws> <ws>] -- <cmd...>
 *
 * This wrapper intercepts the invocation, verifies workspace containment under
 * `DSH_USERS_ROOT`, masks `DSH_HOME` and all sibling users' directories, clears
 * host secrets from the child env, applies `prlimit` caps, and execs `bwrap`.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { buildHardenedBwrapArgs } from './bwrap.js'
import { resolveUserWorkspaceFromPath } from './containment.js'

function parseDshBwrapInvocation(argv: string[]): {
  mode: 'read-only' | 'workspace-write'
  writableRoots: string[]
  command: string[]
} {
  const sepIdx = argv.indexOf('--')
  if (sepIdx === -1 || sepIdx === argv.length - 1) {
    throw new Error('dsh-sandbox: missing command after -- separator')
  }
  const profileArgs = argv.slice(0, sepIdx)
  const command = argv.slice(sepIdx + 1)

  const writableRoots: string[] = []
  for (let i = 0; i < profileArgs.length; i++) {
    if (profileArgs[i] === '--bind' && i + 2 < profileArgs.length) {
      writableRoots.push(profileArgs[i + 1]!)
      i += 2
    }
  }

  return {
    mode: writableRoots.length > 0 ? 'workspace-write' : 'read-only',
    writableRoots,
    command,
  }
}

function main(): void {
  const usersRoot = process.env.DSH_USERS_ROOT
  const dshHome = process.env.DSH_HOME

  if (!usersRoot || !dshHome) {
    process.stderr.write('dsh-sandbox: DSH_USERS_ROOT and DSH_HOME must be set\n')
    process.exit(126)
  }

  try {
    const parsed = parseDshBwrapInvocation(process.argv.slice(2))

    // Resolve the owning user's workspace from the bind root (workspace-write) or cwd (read-only)
    const candidatePath = parsed.writableRoots[0] ?? process.cwd()
    const userWorkspace = resolveUserWorkspaceFromPath(candidatePath, usersRoot)

    if (!userWorkspace) {
      // Fail closed for non-user host paths unless explicitly running probe `true`
      if (parsed.command.length === 1 && parsed.command[0] === 'true') {
        process.exit(0)
      }
      process.stderr.write(
        `dsh-sandbox: refusing execution outside user sandbox root (${path.resolve(candidatePath)})\n`,
      )
      process.exit(126)
    }

    // Reject any attempt to bind multiple workspaces or a sibling user's workspace
    for (const root of parsed.writableRoots) {
      const ownerWs = resolveUserWorkspaceFromPath(root, usersRoot)
      if (ownerWs !== userWorkspace) {
        process.stderr.write(`dsh-sandbox: cross-user writable root rejected (${root})\n`)
        process.exit(126)
      }
    }

    const args = buildHardenedBwrapArgs({
      userWorkspace,
      usersRoot,
      dshHome,
      mode: parsed.mode,
      cwd: process.cwd().startsWith(userWorkspace) ? process.cwd() : userWorkspace,
      allowNetwork: process.env.DSH_SANDBOX_ALLOW_NETWORK === 'true',
      command: parsed.command,
    })

    const child = spawn('bwrap', args, { stdio: 'inherit' })
    child.on('error', (err) => {
      process.stderr.write(`bwrap: failed to spawn: ${err.message}\n`)
      process.exit(127)
    })
    child.on('exit', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal)
      } else {
        process.exit(code ?? 1)
      }
    })
  } catch (err) {
    process.stderr.write(`dsh-sandbox: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(126)
  }
}

main()
