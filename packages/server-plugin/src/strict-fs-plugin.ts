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
import fsp from 'node:fs/promises'
import path from 'node:path'
import { getCurrentUserContext } from './user-context.js'

export const name = 'dsh-server-strict-fs'
export const inject = ['sandboxPolicy']

export interface StrictFsConfig extends SandboxFsConfig {
  usersRoot?: string
  fallbackWorkspaceRoot?: string
}

/**
 * Safely compute total regular-file byte usage under `rootDir` without following symlinks.
 */
export async function calculateDirectorySizeBytes(rootDir: string, maxEntries = 50_000): Promise<number> {
  let total = 0
  let visited = 0
  const stack: string[] = [rootDir]

  while (stack.length > 0 && visited < maxEntries) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited += 1
      if (visited > maxEntries) break
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = await fsp.lstat(full)
          total += st.size
        } catch {
          // ignore racing unlink
        }
      }
    }
  }
  return total
}

/**
 * Multi-user Strict-Read + Strict-Write FileSystem plugin for DSH 0.4.0.
 *
 * Extends official `@deepseek-ai/dsh-fs-sandbox`:
 * - Closes the native gap where reads/listings/stats pass through unrestricted.
 * - Binds active `AsyncLocalStorage` user context so non-admin users can NEVER cross into
 *   another user's workspace even when a caller omits `sandboxPolicy.workspaceRoot`.
 * - Enforces canonical ancestor containment (anti-symlink escape) on BOTH reads and writes
 *   for every user workspace under `DSH_USERS_ROOT`.
 * - Enforces per-user `workspaceQuotaMb` disk quota on file writes, edits, and patches.
 * - Hard-blocks `danger-full-access` escalation on user workspaces.
 */
export class StrictUserSandboxedFileSystem extends SandboxedFileSystem {
  private readonly usersRoot: string
  private readonly fixedWorkspaceRoot?: string
  private readonly dirSizeCache = new Map<string, { bytes: number; ts: number }>()

  constructor(ctx: Context, config: StrictFsConfig = {}) {
    const usersRoot = canonicalizeWithAncestors(
      config.usersRoot ?? process.env.DSH_USERS_ROOT ?? path.resolve(process.cwd(), '.dsh-data/users'),
    )
    super(ctx, {
      cwd: config.cwd ?? config.fallbackWorkspaceRoot ?? usersRoot,
      diffBasisMaxBytes: config.diffBasisMaxBytes ?? 10 * 1024 * 1024,
    })
    this.usersRoot = usersRoot
    this.fixedWorkspaceRoot = config.fallbackWorkspaceRoot
      ? canonicalizeWithAncestors(config.fallbackWorkspaceRoot)
      : undefined
  }

  private async getWorkspaceSizeCached(workspace: string): Promise<number> {
    const cached = this.dirSizeCache.get(workspace)
    if (cached && Date.now() - cached.ts < 5_000) {
      return cached.bytes
    }
    const bytes = await calculateDirectorySizeBytes(workspace)
    this.dirSizeCache.set(workspace, { bytes, ts: Date.now() })
    return bytes
  }

  private invalidateWorkspaceSize(workspace?: string): void {
    if (workspace) this.dirSizeCache.delete(workspace)
  }

  private async enforceWorkspaceQuota(targetPath: string, incomingBytes: number): Promise<string | undefined> {
    const reqCtx = getCurrentUserContext()
    if (!reqCtx || reqCtx.user.role === 'admin') return undefined
    const quotaMb = reqCtx.quota.workspaceQuotaMb
    if (!quotaMb || quotaMb <= 0) return undefined

    const workspace = canonicalizeWithAncestors(reqCtx.user.sandboxRoot)
    const maxBytes = quotaMb * 1024 * 1024
    const currentBytes = await this.getWorkspaceSizeCached(workspace)

    let existingFileBytes = 0
    try {
      const st = await fsp.lstat(targetPath)
      if (st.isFile()) existingFileBytes = st.size
    } catch {
      // new file
    }

    const projected = Math.max(0, currentBytes - existingFileBytes) + Math.max(0, incomingBytes)
    if (projected > maxBytes) {
      throw new FsError(
        `Workspace disk quota exceeded (${(projected / (1024 * 1024)).toFixed(2)} MB / ${quotaMb} MB)`,
        'FS_TOO_LARGE',
      )
    }
    return workspace
  }

  private enforceContainment(targetPath: string, sandboxPolicy?: SandboxExecutionPolicy): SandboxExecutionPolicy | undefined {
    const reqCtx = getCurrentUserContext()
    const canonTarget = canonicalizeWithAncestors(targetPath)

    // Priority 1: Active AsyncLocalStorage user request context strictly locks non-admin users
    // to their own sandboxRoot + sibling tmp regardless of caller-supplied cwd/policyRoot.
    if (reqCtx && reqCtx.user.role !== 'admin') {
      const userWorkspace = canonicalizeWithAncestors(reqCtx.user.sandboxRoot)
      const userTmp = path.resolve(path.dirname(userWorkspace), 'tmp')
      const inWorkspace =
        canonTarget === userWorkspace || canonTarget.startsWith(userWorkspace + path.sep)
      const inUserTmp = canonTarget === userTmp || canonTarget.startsWith(userTmp + path.sep)

      if (!inWorkspace && !inUserTmp) {
        throw new FsError(
          `Strict multi-user sandbox denied access outside authenticated user workspace: ${targetPath}`,
          'FS_SANDBOX_DENIED',
        )
      }

      if (sandboxPolicy) {
        return {
          ...sandboxPolicy,
          mode: sandboxPolicy.mode === 'danger-full-access' ? 'workspace-write' : sandboxPolicy.mode,
          workspaceRoot: userWorkspace,
        }
      }
      return sandboxPolicy
    }

    const policyRoot = this.fixedWorkspaceRoot ?? sandboxPolicy?.workspaceRoot ?? this.config.cwd
    const ownerWorkspace = this.fixedWorkspaceRoot ?? resolveUserWorkspaceFromPath(policyRoot, this.usersRoot)

    // If the session operates inside a user's workspace, strictly fence BOTH reads & writes
    // and never permit `danger-full-access` to bypass the sandbox.
    if (ownerWorkspace) {
      const userTmp = path.resolve(path.dirname(ownerWorkspace), 'tmp')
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

  private checkTarget(target: FsTarget, sandboxPolicy?: SandboxExecutionPolicy): {
    resolvedPath: string
    clamped?: SandboxExecutionPolicy
  } {
    const resolvedPath = this.processPath(target)
    const clamped = this.enforceContainment(resolvedPath, sandboxPolicy)
    return { resolvedPath, clamped }
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    try {
      this.checkTarget(target)
    } catch (err) {
      // Returning `undefined` for out-of-sandbox stat probes both hides host file existence
      // (zero info leak) and prevents DSH's upward `.git` / `AGENTS.md` / `~/.dsh` walks
      // from crashing the agent turn.
      if (err instanceof FsError && err.code === 'FS_SANDBOX_DENIED') {
        return undefined
      }
      throw err
    }
    return super.stat(target, signal)
  }

  override async lstat(
    filePath: string,
    opts?: { cwd?: string },
    signal?: AbortSignal,
  ): Promise<FsPathInfo | undefined> {
    const resolved = path.resolve(opts?.cwd ?? this.config.cwd, filePath)
    try {
      this.enforceContainment(resolved, opts?.cwd ? { mode: 'read-only', workspaceRoot: opts.cwd } : undefined)
    } catch (err) {
      if (err instanceof FsError && err.code === 'FS_SANDBOX_DENIED') {
        return undefined
      }
      throw err
    }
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
    try {
      this.checkTarget(target)
    } catch (err) {
      if (err instanceof FsError && err.code === 'FS_SANDBOX_DENIED') {
        // DSH skill discovery scans host-global `~/.dsh/skills` & `~/.agents/skills` via listDir;
        // report them as absent (`FS_NOT_FOUND`) for sandboxed users so turn startup succeeds cleanly
        // without exposing host skills or triggering warnings.
        const resolved = this.processPath(target)
        const norm = resolved.replace(/\\/g, '/')
        if (
          !resolved.startsWith(this.usersRoot + path.sep) &&
          (norm.endsWith('/.dsh/skills') ||
            norm.endsWith('/.agents/skills') ||
            norm.endsWith('/.codex/skills') ||
            norm.endsWith('/.claude/skills'))
        ) {
          throw new FsError(`Directory not found: ${resolved}`, 'FS_NOT_FOUND')
        }
      }
      throw err
    }
    return super.listDir(target, signal)
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const { resolvedPath, clamped } = this.checkTarget(target, sandboxPolicy)
    const ws = await this.enforceWorkspaceQuota(resolvedPath, Buffer.byteLength(content, 'utf8'))
    const outcome = await super.writeText(target, content, expected, signal, clamped)
    this.invalidateWorkspaceSize(ws)
    return outcome
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const { resolvedPath, clamped } = this.checkTarget(target, sandboxPolicy)
    const ws = await this.enforceWorkspaceQuota(resolvedPath, data.byteLength)
    const outcome = await super.writeBytes(target, data, expected, signal, clamped)
    this.invalidateWorkspaceSize(ws)
    return outcome
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const { resolvedPath, clamped } = this.checkTarget(target, sandboxPolicy)
    const delta = Math.max(0, Buffer.byteLength(edit.newString ?? '', 'utf8') - Buffer.byteLength(edit.oldString ?? '', 'utf8'))
    let existing = 0
    try {
      const st = await fsp.lstat(resolvedPath)
      existing = st.size
    } catch {
      // ignore
    }
    const ws = await this.enforceWorkspaceQuota(resolvedPath, existing + delta)
    const outcome = await super.editText(target, edit, expected, signal, clamped)
    this.invalidateWorkspaceSize(ws)
    return outcome
  }

  override async patchText(
    target: FsTarget,
    hunks: Parameters<SandboxedFileSystem['patchText']>[1],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const { resolvedPath, clamped } = this.checkTarget(target, sandboxPolicy)
    const estBytes = Buffer.byteLength(JSON.stringify(hunks ?? []), 'utf8')
    let existing = 0
    try {
      const st = await fsp.lstat(resolvedPath)
      existing = st.size
    } catch {
      // ignore
    }
    const ws = await this.enforceWorkspaceQuota(resolvedPath, existing + estBytes)
    const outcome = await super.patchText(target, hunks, expected, signal, clamped)
    this.invalidateWorkspaceSize(ws)
    return outcome
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const { clamped } = this.checkTarget(target, sandboxPolicy)
    const outcome = await super.deleteFile(target, expected, signal, clamped)
    const reqCtx = getCurrentUserContext()
    if (reqCtx) this.invalidateWorkspaceSize(canonicalizeWithAncestors(reqCtx.user.sandboxRoot))
    return outcome
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<SandboxedFileSystem['moveFile']>[2],
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    this.checkTarget(source, sandboxPolicy)
    const { clamped } = this.checkTarget(destination, sandboxPolicy)
    const outcome = await super.moveFile(source, destination, options, signal, clamped)
    const reqCtx = getCurrentUserContext()
    if (reqCtx) this.invalidateWorkspaceSize(canonicalizeWithAncestors(reqCtx.user.sandboxRoot))
    return outcome
  }
}

export function apply(ctx: Context, config: StrictFsConfig = {}): void {
  new StrictUserSandboxedFileSystem(ctx, config)
}

export default { name, inject, apply }
