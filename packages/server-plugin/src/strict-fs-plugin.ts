import type { Context } from '@deepseek-ai/cordis'
import { SandboxedFileSystem, type Config as SandboxFsConfig } from '@deepseek-ai/dsh-fs-sandbox'
import {
  FsError,
  type FsDeleteOutcome,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsInfo,
  type FsMoveOutcome,
  type FsPathInfo,
  type FsTarget,
  type FsVersion,
  type FsWriteBytesOutcome,
  type FsWriteIntent,
  type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import {
  assertPathInsideRoot,
  canonicalizeWithAncestors,
  resolveUserWorkspaceFromPath,
  SandboxContainmentError,
} from '@dsh-server/sandbox'
import path from 'node:path'

export const name = 'dsh-server-strict-fs'
export const inject = ['sandboxPolicy']

export interface StrictFsConfig extends SandboxFsConfig {
  usersRoot?: string
}

/**
 * Multi-user Strict-Read + Strict-Write FileSystem plugin for DSH 0.4.0.
 *
 * Extends official `@deepseek-ai/dsh-fs-sandbox`:
 * - Closes the native gap where reads/listings/stats pass through unrestricted.
 * - Enforces canonical ancestor containment (anti-symlink escape) on BOTH reads and writes
 *   for every user workspace under `DSH_USERS_ROOT`.
 * - Hard-blocks `danger-full-access` escalation on user workspaces.
 */
export class StrictUserSandboxedFileSystem extends SandboxedFileSystem {
  private readonly usersRoot: string

  constructor(ctx: Context, config: StrictFsConfig = {}) {
    const usersRoot = canonicalizeWithAncestors(
      config.usersRoot ?? process.env.DSH_USERS_ROOT ?? path.resolve(process.cwd(), '.dsh-data/users'),
    )
    super(ctx, {
      cwd: config.cwd ?? usersRoot,
      diffBasisMaxBytes: config.diffBasisMaxBytes ?? 10 * 1024 * 1024,
    })
    this.usersRoot = usersRoot
  }

  private enforceContainment(targetPath: string, sandboxPolicy?: SandboxExecutionPolicy): SandboxExecutionPolicy | undefined {
    const policyRoot = sandboxPolicy?.workspaceRoot ?? this.config.cwd
    const ownerWorkspace = resolveUserWorkspaceFromPath(policyRoot, this.usersRoot)

    // If the session operates inside a user's workspace, strictly fence BOTH reads & writes
    // and never permit `danger-full-access` to bypass the sandbox.
    if (ownerWorkspace) {
      const userTmp = path.resolve(path.dirname(ownerWorkspace), 'tmp')
      const canonTarget = canonicalizeWithAncestors(targetPath)
      const inWorkspace =
        canonTarget === ownerWorkspace || canonTarget.startsWith(ownerWorkspace + path.sep)
      const inUserTmp = canonTarget === userTmp || canonTarget.startsWith(userTmp + path.sep)

      if (!inWorkspace && !inUserTmp) {
        throw new FsError(
          `Strict multi-user sandbox denied access outside user workspace: ${targetPath}`,
          'FS_SANDBOX_DENIED',
        )
      }

      if (sandboxPolicy && sandboxPolicy.mode === 'danger-full-access') {
        return {
          ...sandboxPolicy,
          mode: 'workspace-write',
          workspaceRoot: ownerWorkspace,
        }
      }
      return sandboxPolicy
    }

    // Even without an explicit user cwd, forbid reading inside another user's directory or DSH server home
    const dshHome = process.env.DSH_HOME ? canonicalizeWithAncestors(process.env.DSH_HOME) : undefined
    const canonTarget = canonicalizeWithAncestors(targetPath)
    if (
      canonTarget.startsWith(this.usersRoot + path.sep) &&
      !policyRoot.startsWith(this.usersRoot + path.sep)
    ) {
      try {
        assertPathInsideRoot(targetPath, policyRoot)
      } catch (err) {
        if (err instanceof SandboxContainmentError) {
          throw new FsError(err.message, 'FS_SANDBOX_DENIED')
        }
        throw err
      }
    }
    if (dshHome && canonTarget.startsWith(dshHome + path.sep) && !canonTarget.startsWith(this.usersRoot + path.sep)) {
      throw new FsError(
        `Access to DSH server internal directory is prohibited: ${targetPath}`,
        'FS_SANDBOX_DENIED',
      )
    }

    return sandboxPolicy
  }

  private checkTarget(target: FsTarget, sandboxPolicy?: SandboxExecutionPolicy): SandboxExecutionPolicy | undefined {
    const p = this.processPath(target)
    return this.enforceContainment(p, sandboxPolicy)
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    this.checkTarget(target)
    return super.stat(target, signal)
  }

  override async lstat(
    filePath: string,
    opts?: { cwd?: string },
    signal?: AbortSignal,
  ): Promise<FsPathInfo | undefined> {
    const resolved = path.resolve(opts?.cwd ?? this.config.cwd, filePath)
    this.enforceContainment(resolved, opts?.cwd ? { mode: 'read-only', workspaceRoot: opts.cwd } : undefined)
    return super.lstat(filePath, opts, signal)
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.checkTarget(target)
    return super.readText(target, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.checkTarget(target)
    return super.streamText(target, signal)
  }

  override async readBytes(
    target: FsTarget,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    this.checkTarget(target)
    return super.readBytes(target, signal, maxBytes)
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.checkTarget(target)
    return super.readByteRange(target, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.checkTarget(target)
    return super.listDir(target, signal)
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const clamped = this.checkTarget(target, sandboxPolicy)
    return super.writeText(target, content, expected, signal, clamped)
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const clamped = this.checkTarget(target, sandboxPolicy)
    return super.writeBytes(target, data, expected, signal, clamped)
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const clamped = this.checkTarget(target, sandboxPolicy)
    return super.editText(target, edit, expected, signal, clamped)
  }

  override async patchText(
    target: FsTarget,
    hunks: Parameters<SandboxedFileSystem['patchText']>[1],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const clamped = this.checkTarget(target, sandboxPolicy)
    return super.patchText(target, hunks, expected, signal, clamped)
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const clamped = this.checkTarget(target, sandboxPolicy)
    return super.deleteFile(target, expected, signal, clamped)
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<SandboxedFileSystem['moveFile']>[2],
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    this.checkTarget(source, sandboxPolicy)
    const clamped = this.checkTarget(destination, sandboxPolicy)
    return super.moveFile(source, destination, options, signal, clamped)
  }
}

export function apply(ctx: Context, config: StrictFsConfig = {}): void {
  new StrictUserSandboxedFileSystem(ctx, config)
}

export default { name, inject, apply }
