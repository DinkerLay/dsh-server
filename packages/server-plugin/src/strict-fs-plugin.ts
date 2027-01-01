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
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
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
  /** TTL (ms) before cached workspace byte count refreshes from disk. Default: 30_000ms. */
  dirSizeTtlMs?: number
  /** Optional directory byte-size scanner override (defaults to `calculateDirectorySizeBytes`). */
  sizeScanner?: (rootDir: string) => Promise<number>
}

interface QuotaWriteLease {
  readonly quotaKey: string
  readonly reservedBytes: number
  /** Post-scan sum of replaced bytes (min of pre-scan and post-scan per path) for drift-free cache accounting. */
  readonly effectiveReplacedBytes: number
  /** Post-scan effective replaced bytes per target in caller order. */
  readonly effectiveReplacedByPath: readonly number[]
}

interface ActiveScanEntry {
  promise: Promise<number>
  readonly startedAt: number
  positiveDelta: number
}

const DEFAULT_DIR_SIZE_TTL_MS = 30_000
const FRESH_SCAN_COALESCE_MS = 200
const QUOTA_RESCAN_UTILIZATION_RATIO = 0.85
const QUOTA_LARGE_WRITE_RATIO = 0.15
const LSTAT_BATCH_CONCURRENCY = 8
const MAX_DIR_SIZE_CACHE_ENTRIES = 10_000
const DEFAULT_MAX_SCAN_ENTRIES = 50_000
const MAX_TEXT_INSPECT_BYTES = 16 * 1024 * 1024

/** Matches `@deepseek-ai/dsh-util-file-operations` `crlfOf` detection on the leading 4 KiB sample. */
function detectCrlf(raw: string): boolean {
  const sample = raw.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  return crlf > sample.split('\n').length - 1 - crlf
}

function countNewlines(text: string): number {
  let count = 0
  let idx = 0
  while ((idx = text.indexOf('\n', idx)) !== -1) {
    count += 1
    idx += 1
  }
  return count
}

function countNonOverlapping(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
}

/**
 * Safely compute total regular-file byte usage across one or more roots without following symlinks.
 *
 * Security invariants:
 * - Falls back to `lstat` when `readdir({ withFileTypes: true })` yields `DT_UNKNOWN` (e.g. NFS).
 * - Fails CLOSED (`FS_TOO_LARGE`) if total entries exceed `maxEntries`, preventing entry-flooding
 *   quota bypasses where unvisited subtrees would otherwise be counted as 0 bytes.
 */
async function calculateRootsSizeBytes(
  roots: readonly string[],
  maxEntries = DEFAULT_MAX_SCAN_ENTRIES,
): Promise<number> {
  let total = 0
  let visited = 0
  const seenRoots = new Set<string>()
  const stack: string[] = []
  for (const r of roots) {
    if (!seenRoots.has(r)) {
      seenRoots.add(r)
      stack.push(r)
    }
  }

  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const filesToStat: string[] = []
    const unknownToStat: string[] = []
    for (const entry of entries) {
      visited += 1
      if (visited > maxEntries) {
        throw new FsError(
          `Workspace entry limit exceeded (>${maxEntries} entries); cannot verify disk quota safely`,
          'FS_TOO_LARGE',
        )
      }
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        filesToStat.push(full)
      } else if (
        !entry.isFIFO() &&
        !entry.isSocket() &&
        !entry.isCharacterDevice() &&
        !entry.isBlockDevice()
      ) {
        // DT_UNKNOWN (e.g. certain NFSv4/XFS exports): fall back to lstat so files/dirs are never skipped.
        unknownToStat.push(full)
      }
    }

    for (let i = 0; i < filesToStat.length; i += LSTAT_BATCH_CONCURRENCY) {
      const batch = filesToStat.slice(i, i + LSTAT_BATCH_CONCURRENCY)
      const sizes = await Promise.all(
        batch.map(async (filePath) => {
          try {
            const st = await fsp.lstat(filePath)
            return st.isFile() ? st.size : 0
          } catch {
            // ignore racing unlink
            return 0
          }
        }),
      )
      for (const sz of sizes) total += sz
    }

    for (let i = 0; i < unknownToStat.length; i += LSTAT_BATCH_CONCURRENCY) {
      const batch = unknownToStat.slice(i, i + LSTAT_BATCH_CONCURRENCY)
      const stats = await Promise.all(
        batch.map(async (fullPath) => {
          try {
            const st = await fsp.lstat(fullPath)
            return { fullPath, st }
          } catch {
            return null
          }
        }),
      )
      for (const item of stats) {
        if (!item || item.st.isSymbolicLink()) continue
        if (item.st.isDirectory()) stack.push(item.fullPath)
        else if (item.st.isFile()) total += item.st.size
      }
    }
  }
  return total
}

/**
 * Safely compute total regular-file byte usage under `rootDir` without following symlinks.
 */
export async function calculateDirectorySizeBytes(
  rootDir: string,
  maxEntries = DEFAULT_MAX_SCAN_ENTRIES,
): Promise<number> {
  return calculateRootsSizeBytes([rootDir], maxEntries)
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
 * - Enforces per-user `workspaceQuotaMb` disk quota uniformly across `workspace` + sibling `tmp`
 *   with per-path serialization, singleflight deduplicated scans, torn-free `dirSizeCache + inFlightWriteBytes`
 *   accounting, multi-scan concurrent delta preservation, CRLF-aware edit/patch/move sizing, and
 *   fail-closed entry-cap/rescan guards.
 * - Hard-blocks `danger-full-access` escalation on user workspaces.
 */
export class StrictUserSandboxedFileSystem extends SandboxedFileSystem {
  private readonly usersRoot: string
  private readonly fixedWorkspaceRoot?: string
  private readonly dirSizeTtlMs: number
  private readonly customSizeScanner?: (rootDir: string) => Promise<number>
  private readonly dirSizeCache = new Map<string, { bytes: number; ts: number }>()
  private readonly latestPendingScan = new Map<string, ActiveScanEntry>()
  private readonly activeScans = new Map<string, Set<ActiveScanEntry>>()
  private readonly inFlightWriteBytes = new Map<string, number>()
  private readonly pathLocks = new Map<string, Promise<void>>()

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
    this.dirSizeTtlMs =
      typeof config.dirSizeTtlMs === 'number' && Number.isFinite(config.dirSizeTtlMs) && config.dirSizeTtlMs > 0
        ? config.dirSizeTtlMs
        : DEFAULT_DIR_SIZE_TTL_MS
    this.customSizeScanner = config.sizeScanner
  }

  /**
   * Deadlock-free FIFO per-canonical-path mutex. Serializes quota admission, mutation,
   * and incremental cache adjustment on identical target paths so concurrent writes/edits/moves
   * can never race `existingFileBytes`, double-subtract on shrink, or suffer TOCTOU drift.
   */
  private async withPathLocks<T>(rawKeys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const keys = Array.from(new Set(rawKeys)).sort()
    const releases: Array<() => void> = []
    try {
      for (const key of keys) {
        const prev = this.pathLocks.get(key)
        let release!: () => void
        const next = new Promise<void>((resolve) => {
          release = resolve
        })
        const tail = prev ? prev.then(() => next) : next
        this.pathLocks.set(key, tail)
        releases.push(() => {
          release()
          if (this.pathLocks.get(key) === tail) {
            this.pathLocks.delete(key)
          }
        })
        if (prev) await prev
      }
      return await fn()
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        releases[i]!()
      }
    }
  }

  private resolveUserQuotaRoots(workspaceRoot: string): { workspace: string; userTmp: string } {
    const workspace = canonicalizeWithAncestors(workspaceRoot)
    const userTmp = canonicalizeWithAncestors(path.resolve(path.dirname(workspace), 'tmp'))
    return { workspace, userTmp }
  }

  private async scanQuotaRoots(workspace: string, userTmp: string): Promise<number> {
    const userEnv = canonicalizeWithAncestors(path.resolve(path.dirname(workspace), 'env'))
    if (this.customSizeScanner) {
      let total = await this.customSizeScanner(workspace)
      if (userTmp !== workspace) {
        total += await calculateDirectorySizeBytes(userTmp)
      }
      if (userEnv !== workspace && userEnv !== userTmp) {
        total += await calculateDirectorySizeBytes(userEnv)
      }
      return total
    }
    return calculateRootsSizeBytes([workspace, userTmp, userEnv])
  }

  private setDirSizeCacheEntry(quotaKey: string, bytes: number, ts: number): void {
    if (!this.dirSizeCache.has(quotaKey) && this.dirSizeCache.size >= MAX_DIR_SIZE_CACHE_ENTRIES) {
      const now = Date.now()
      for (const [k, v] of this.dirSizeCache) {
        if (now - v.ts >= this.dirSizeTtlMs) this.dirSizeCache.delete(k)
      }
      while (this.dirSizeCache.size >= MAX_DIR_SIZE_CACHE_ENTRIES) {
        const oldestKey = this.dirSizeCache.keys().next().value
        if (oldestKey === undefined) break
        this.dirSizeCache.delete(oldestKey)
      }
    }
    this.dirSizeCache.set(quotaKey, { bytes, ts })
  }

  private async getWorkspaceSize(
    workspace: string,
    userTmp: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<{ bytes: number; fresh: boolean }> {
    const now = Date.now()
    const forceRefresh = opts?.forceRefresh === true

    if (!forceRefresh) {
      const cached = this.dirSizeCache.get(workspace)
      if (cached && now - cached.ts < this.dirSizeTtlMs) {
        return { bytes: cached.bytes, fresh: false }
      }
      const inflight = this.latestPendingScan.get(workspace)
      if (inflight) {
        return { bytes: await inflight.promise, fresh: true }
      }
    } else {
      const inflight = this.latestPendingScan.get(workspace)
      if (inflight && now - inflight.startedAt < FRESH_SCAN_COALESCE_MS) {
        return { bytes: await inflight.promise, fresh: true }
      }
    }

    const startedAt = Date.now()
    const entry: ActiveScanEntry = {
      promise: Promise.resolve(0),
      startedAt,
      positiveDelta: 0,
    }

    let scanSet = this.activeScans.get(workspace)
    if (!scanSet) {
      scanSet = new Set()
      this.activeScans.set(workspace, scanSet)
    }
    scanSet.add(entry)

    const scanPromise = this.scanQuotaRoots(workspace, userTmp).then((bytes) => {
      // Preserve positive deltas from writes that completed while this scan was in flight
      // (conservative fail-closed: never silently drop concurrent growth even when superseded).
      const conservativeBytes = bytes + entry.positiveDelta
      const existing = this.dirSizeCache.get(workspace)
      if (!existing || existing.ts <= startedAt) {
        this.setDirSizeCacheEntry(workspace, conservativeBytes, startedAt)
      }
      return conservativeBytes
    })
    entry.promise = scanPromise
    this.latestPendingScan.set(workspace, entry)

    try {
      return { bytes: await scanPromise, fresh: true }
    } finally {
      scanSet.delete(entry)
      if (scanSet.size === 0) {
        this.activeScans.delete(workspace)
      }
      if (this.latestPendingScan.get(workspace) === entry) {
        this.latestPendingScan.delete(workspace)
      }
    }
  }

  private adjustWorkspaceSize(quotaKey: string | undefined, deltaBytes: number): void {
    if (!quotaKey || deltaBytes === 0) return
    if (deltaBytes > 0) {
      const scans = this.activeScans.get(quotaKey)
      if (scans) {
        for (const scan of scans) {
          scan.positiveDelta += deltaBytes
        }
      }
    }
    const cached = this.dirSizeCache.get(quotaKey)
    if (!cached) return
    // Keep original `cached.ts` unchanged so periodic TTL refresh still reconciles external `bash` disk writes.
    cached.bytes = Math.max(0, cached.bytes + deltaBytes)
  }

  private async readFileSizeSafe(filePath: string): Promise<number> {
    try {
      const st = await fsp.lstat(filePath)
      return st.isFile() ? st.size : 0
    } catch {
      return 0
    }
  }

  private async readPathTreeSizeSafe(targetPath: string): Promise<number> {
    try {
      const st = await fsp.lstat(targetPath)
      if (st.isFile()) return st.size
      if (st.isDirectory()) {
        return this.customSizeScanner
          ? await this.customSizeScanner(targetPath)
          : await calculateDirectorySizeBytes(targetPath)
      }
      return 0
    } catch {
      return 0
    }
  }

  /**
   * Compute the exact/conservative resulting byte length of `editText` accounting for:
   * - `replaceAll: true` multi-match amplification
   * - `@deepseek-ai/dsh-util-file-operations` `crlfOf` + `restore` full-file LF -> CRLF expansion
   */
  private async estimateEditResultBytes(
    canonPath: string,
    edit: FsEditRequest,
    existingBytes: number,
    maxQuotaBytes: number,
  ): Promise<number> {
    const inspectLimit = Math.min(MAX_TEXT_INSPECT_BYTES, Math.max(maxQuotaBytes, 1024 * 1024))
    if (existingBytes > inspectLimit) {
      // File already exceeds inspect cap: compute fail-closed worst-case growth without OOMing.
      const normOld = (edit.oldString ?? '').replaceAll('\r\n', '\n')
      const normNew = (edit.newString ?? '').replaceAll('\r\n', '\n')
      const oldBytes = Buffer.byteLength(normOld, 'utf8')
      const maxNewBytes = Buffer.byteLength(normNew.replaceAll('\n', '\r\n'), 'utf8')
      const unitDelta = Math.max(0, maxNewBytes - oldBytes)
      const mult = edit.replaceAll && oldBytes > 0 ? Math.floor(existingBytes / oldBytes) : 1
      return existingBytes * 2 + mult * unitDelta
    }
    try {
      const raw = await fsp.readFile(canonPath, 'utf8')
      const crlf = detectCrlf(raw)
      const norm = raw.replaceAll('\r\n', '\n')
      const baseRestoredBytes = Buffer.byteLength(norm, 'utf8') + (crlf ? countNewlines(norm) : 0)
      const normOld = (edit.oldString ?? '').replaceAll('\r\n', '\n')
      const normNew = (edit.newString ?? '').replaceAll('\r\n', '\n')
      const outOldBytes = Buffer.byteLength(normOld, 'utf8') + (crlf ? countNewlines(normOld) : 0)
      const outNewBytes = Buffer.byteLength(normNew, 'utf8') + (crlf ? countNewlines(normNew) : 0)
      const matches = !normOld
        ? 0
        : edit.replaceAll
          ? countNonOverlapping(norm, normOld)
          : norm.includes(normOld)
            ? 1
            : 0
      return Math.max(0, baseRestoredBytes + matches * (outNewBytes - outOldBytes))
    } catch {
      const normOld = (edit.oldString ?? '').replaceAll('\r\n', '\n')
      const normNew = (edit.newString ?? '').replaceAll('\r\n', '\n')
      const maxDelta = Math.max(
        0,
        Buffer.byteLength(normNew.replaceAll('\n', '\r\n'), 'utf8') - Buffer.byteLength(normOld, 'utf8'),
      )
      return existingBytes + maxDelta
    }
  }

  /**
   * Compute exact byte length of applying `hunks` (or plain CRLF-restoring `moveFile` when
   * `hunks` is empty) using `@deepseek-ai/dsh-fs-patch`'s real `applyHunks` + exact `crlfOf`/`restore`
   * parity, preventing `trimWhitespace`, `normalizePunctuation`, embedded-LF, overlapping EOF hunks,
   * and no-hunk CRLF `moveFile` quota bypasses while never falsely rejecting shrinking patches.
   */
  private async estimatePatchResultBytes(
    canonPath: string,
    hunks: readonly PatchHunk[],
    existingBytes: number,
    maxQuotaBytes: number,
  ): Promise<number> {
    const computeConservativeAddedBytes = (): number => {
      let added = 0
      for (const hunk of hunks) {
        for (const line of hunk.newLines ?? []) {
          const normLine = line.replaceAll('\r\n', '\n')
          added += Buffer.byteLength(normLine, 'utf8') + countNewlines(normLine) + 2
        }
        added += 2
      }
      return added
    }

    const inspectLimit = Math.min(MAX_TEXT_INSPECT_BYTES, Math.max(maxQuotaBytes, 1024 * 1024))
    if (existingBytes > inspectLimit) {
      // Fail-closed: NEVER subtract untrusted `oldLines` when the file exceeds inspect cap.
      return existingBytes * 2 + computeConservativeAddedBytes()
    }
    try {
      const st = await fsp.lstat(canonPath)
      if (!st.isFile()) return existingBytes
      const raw = await fsp.readFile(canonPath, 'utf8')
      const crlf = detectCrlf(raw)
      const norm = raw.replaceAll('\r\n', '\n')
      if (hunks.length === 0) {
        return Buffer.byteLength(norm, 'utf8') + (crlf ? countNewlines(norm) : 0)
      }
      const applied = applyHunks(norm, hunks)
      if (!applied.ok) {
        // Under per-path lock, `super.patchText`/`super.moveFile` will deterministically throw FS_PATCH_MISMATCH.
        return existingBytes
      }
      const normAfter = applied.after.replaceAll('\r\n', '\n')
      return Buffer.byteLength(normAfter, 'utf8') + (crlf ? countNewlines(normAfter) : 0)
    } catch {
      return existingBytes * 2 + computeConservativeAddedBytes()
    }
  }

  /**
   * Reserve quota atomically for a mutation that replaces `replacedTargets` on disk with
   * `incomingBytes` inside the user's quota roots (`workspace + userTmp`).
   *
   * Must be called INSIDE `withPathLocks` for the affected canonical target path(s).
   * Eliminates torn reads between `dirSizeCache` and `inFlightWriteBytes` by re-reading both
   * synchronously in the same turn immediately before reservation, and exposes post-scan
   * `effectiveReplacedByPath` on the lease so cache adjustments never subtract stale pre-scan bytes.
   */
  private async beginQuotaMutation(opts: {
    replacedTargets: ReadonlyArray<{ path: string; bytesBefore: number }>
    incomingBytes: number
    forceRefresh?: boolean
  }): Promise<QuotaWriteLease | undefined> {
    const reqCtx = getCurrentUserContext()
    if (!reqCtx || reqCtx.user.role === 'admin') return undefined
    const quotaMb = reqCtx.quota.workspaceQuotaMb
    if (!quotaMb || quotaMb <= 0) return undefined

    const { workspace, userTmp } = this.resolveUserQuotaRoots(reqCtx.user.sandboxRoot)
    const maxBytes = quotaMb * 1024 * 1024
    const safeIncoming = Math.max(0, opts.incomingBytes)
    const effectiveReplacedByPath = opts.replacedTargets.map((t) => Math.max(0, t.bytesBefore))
    let safeReplaced = effectiveReplacedByPath.reduce((acc, b) => acc + b, 0)

    // Step 1: Ensure we have a populated size baseline (sequential AFTER caller read `bytesBefore`).
    const initial = await this.getWorkspaceSize(workspace, userTmp, {
      forceRefresh: opts.forceRefresh === true,
    })

    // Step 2: Check whether a fail-closed fresh rescan is required using live synchronous state.
    const liveCached1 = this.dirSizeCache.get(workspace)
    const bytesBeforeCheck = liveCached1 ? liveCached1.bytes : initial.bytes
    const inFlight1 = this.inFlightWriteBytes.get(workspace) ?? 0
    const netIncoming1 = Math.max(0, safeIncoming - safeReplaced)
    const initialProjected = Math.max(0, bytesBeforeCheck - safeReplaced) + inFlight1 + safeIncoming
    const cacheAgeMs = liveCached1 ? Date.now() - liveCached1.ts : Infinity

    const needsFreshCheck =
      !initial.fresh &&
      (initialProjected > maxBytes ||
        netIncoming1 >= maxBytes * QUOTA_LARGE_WRITE_RATIO ||
        (cacheAgeMs >= FRESH_SCAN_COALESCE_MS && initialProjected >= maxBytes * QUOTA_RESCAN_UTILIZATION_RATIO))

    let scannedBytes = initial.bytes
    if (needsFreshCheck) {
      scannedBytes = (await this.getWorkspaceSize(workspace, userTmp, { forceRefresh: true })).bytes
    }

    // If a full disk scan ran, guard against external out-of-band deletions/modifications of
    // replacedTargets during the scan by clamping each entry to `min(beforeScan, afterScan)`.
    if (initial.fresh || needsFreshCheck) {
      safeReplaced = 0
      for (let i = 0; i < opts.replacedTargets.length; i += 1) {
        const after = await this.readPathTreeSizeSafe(opts.replacedTargets[i]!.path)
        const clamped = Math.min(effectiveReplacedByPath[i]!, after)
        effectiveReplacedByPath[i] = clamped
        safeReplaced += clamped
      }
    }

    // Step 3: Torn-free atomic check + reservation in a SINGLE synchronous turn (ZERO `await`s!).
    const liveCachedNow = this.dirSizeCache.get(workspace)
    const currentBytesNow = liveCachedNow ? liveCachedNow.bytes : scannedBytes
    const inFlightNow = this.inFlightWriteBytes.get(workspace) ?? 0
    const netIncoming = Math.max(0, safeIncoming - safeReplaced)
    const projected = Math.max(0, currentBytesNow - safeReplaced) + inFlightNow + safeIncoming

    if (projected > maxBytes) {
      throw new FsError(
        `Workspace disk quota exceeded (${(projected / (1024 * 1024)).toFixed(2)} MB / ${quotaMb} MB)`,
        'FS_TOO_LARGE',
      )
    }

    if (netIncoming > 0) {
      this.inFlightWriteBytes.set(workspace, inFlightNow + netIncoming)
    }
    return {
      quotaKey: workspace,
      reservedBytes: netIncoming,
      effectiveReplacedBytes: safeReplaced,
      effectiveReplacedByPath,
    }
  }

  private finishQuotaMutation(lease: QuotaWriteLease | undefined, actualNetDeltaBytes: number | null): void {
    if (!lease) return
    // Synchronous conservation-of-mass handoff (ZERO `await` between decrement and cache update):
    if (lease.reservedBytes > 0) {
      const remaining = (this.inFlightWriteBytes.get(lease.quotaKey) ?? 0) - lease.reservedBytes
      if (remaining <= 0) this.inFlightWriteBytes.delete(lease.quotaKey)
      else this.inFlightWriteBytes.set(lease.quotaKey, remaining)
    }
    if (actualNetDeltaBytes !== null) {
      this.adjustWorkspaceSize(lease.quotaKey, actualNetDeltaBytes)
    }
  }

  private enforceContainment(
    targetPath: string,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): SandboxExecutionPolicy | undefined {
    const reqCtx = getCurrentUserContext()
    const canonTarget = canonicalizeWithAncestors(targetPath)

    // Priority 1: Active AsyncLocalStorage user request context strictly locks non-admin users
    // to their own sandboxRoot + sibling tmp regardless of caller-supplied cwd/policyRoot.
    if (reqCtx && reqCtx.user.role !== 'admin') {
      const { workspace: userWorkspace, userTmp } = this.resolveUserQuotaRoots(reqCtx.user.sandboxRoot)
      const inWorkspace = this.isPathInsideRoot(canonTarget, userWorkspace)
      const inUserTmp = this.isPathInsideRoot(canonTarget, userTmp)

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
      const { workspace: canonOwner, userTmp } = this.resolveUserQuotaRoots(ownerWorkspace)
      const inWorkspace = this.isPathInsideRoot(canonTarget, canonOwner)
      const inUserTmp = this.isPathInsideRoot(canonTarget, userTmp)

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
          workspaceRoot: canonOwner,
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

  private isPathInsideRoot(canonPath: string, root: string): boolean {
    return canonPath === root || canonPath.startsWith(root + path.sep)
  }

  private checkTarget(
    target: FsTarget,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): {
    resolvedPath: string
    canonPath: string
    clamped?: SandboxExecutionPolicy
  } {
    const resolvedPath = this.processPath(target)
    const canonPath = canonicalizeWithAncestors(resolvedPath)
    const clamped = this.enforceContainment(resolvedPath, sandboxPolicy)
    return { resolvedPath, canonPath, clamped }
  }

  /**
   * Re-resolve `target.displayPath` to eliminate targetKey-vs-displayPath symlink repointing
   * mismatches with `SandboxedFileSystem.checkedTarget`, returning a canonical target whose
   * `displayPath === canonPath` so downstream `super.*` mutates the exact locked path.
   */
  private async resolveCanonicalTarget(
    target: FsTarget,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<{
    lockedTarget: FsTarget
    canonPath: string
    clamped?: SandboxExecutionPolicy
  }> {
    // Defense-in-depth: original targetKey must also be contained.
    this.checkTarget(target, sandboxPolicy)
    const fresh = await this.resolve(target.displayPath)
    const freshPath = this.processPath(fresh)
    const canonPath = canonicalizeWithAncestors(freshPath)
    const clamped = this.enforceContainment(canonPath, sandboxPolicy)
    const lockedTarget: FsTarget = {
      targetKey: fresh.targetKey,
      displayPath: canonPath,
    }
    return { lockedTarget, canonPath, clamped }
  }

  /**
   * Acquire per-canonical-path lock(s) while defending against symlink repointing between
   * resolution and lock acquisition (retries up to 3 times if target canonical path shifts).
   */
  private async withLockedTarget<T>(
    target: FsTarget,
    sandboxPolicy: SandboxExecutionPolicy | undefined,
    fn: (resolved: { lockedTarget: FsTarget; canonPath: string; clamped?: SandboxExecutionPolicy }) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pre = await this.resolveCanonicalTarget(target, sandboxPolicy)
      let drifted = false
      const result = await this.withPathLocks([pre.canonPath], async () => {
        const post = await this.resolveCanonicalTarget(target, sandboxPolicy)
        if (post.canonPath !== pre.canonPath) {
          drifted = true
          return undefined as T
        }
        return await fn(post)
      })
      if (!drifted) return result
    }
    throw new FsError(`Target path shifted concurrently while acquiring lock: ${target.displayPath}`, 'FS_STALE_VERSION')
  }

  private async withLockedTargetPair<T>(
    source: FsTarget,
    destination: FsTarget,
    sandboxPolicy: SandboxExecutionPolicy | undefined,
    fn: (resolved: {
      src: { lockedTarget: FsTarget; canonPath: string; clamped?: SandboxExecutionPolicy }
      dst: { lockedTarget: FsTarget; canonPath: string; clamped?: SandboxExecutionPolicy }
    }) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const preSrc = await this.resolveCanonicalTarget(source, sandboxPolicy)
      const preDst = await this.resolveCanonicalTarget(destination, sandboxPolicy)
      let drifted = false
      const result = await this.withPathLocks([preSrc.canonPath, preDst.canonPath], async () => {
        const postSrc = await this.resolveCanonicalTarget(source, sandboxPolicy)
        const postDst = await this.resolveCanonicalTarget(destination, sandboxPolicy)
        if (postSrc.canonPath !== preSrc.canonPath || postDst.canonPath !== preDst.canonPath) {
          drifted = true
          return undefined as T
        }
        return await fn({ src: postSrc, dst: postDst })
      })
      if (!drifted) return result
    }
    throw new FsError(
      `Move targets shifted concurrently while acquiring locks: ${source.displayPath} -> ${destination.displayPath}`,
      'FS_STALE_VERSION',
    )
  }

  private getActiveUserQuotaBytes(): number {
    const reqCtx = getCurrentUserContext()
    if (!reqCtx || reqCtx.user.role === 'admin' || !reqCtx.quota.workspaceQuotaMb || reqCtx.quota.workspaceQuotaMb <= 0) {
      return Infinity
    }
    return reqCtx.quota.workspaceQuotaMb * 1024 * 1024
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
    const byteLen = Buffer.byteLength(content, 'utf8')
    return this.withLockedTarget(target, sandboxPolicy, async ({ lockedTarget, canonPath, clamped }) => {
      const existingBytes = await this.readFileSizeSafe(canonPath)
      const lease = await this.beginQuotaMutation({
        replacedTargets: [{ path: canonPath, bytesBefore: existingBytes }],
        incomingBytes: byteLen,
      })
      let actualNetDelta: number | null = null
      try {
        const outcome = await super.writeText(lockedTarget, content, expected, signal, clamped)
        actualNetDelta = lease ? byteLen - lease.effectiveReplacedBytes : null
        return outcome
      } finally {
        this.finishQuotaMutation(lease, actualNetDelta)
      }
    })
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const byteLen = data.byteLength
    return this.withLockedTarget(target, sandboxPolicy, async ({ lockedTarget, canonPath, clamped }) => {
      const existingBytes = await this.readFileSizeSafe(canonPath)
      const lease = await this.beginQuotaMutation({
        replacedTargets: [{ path: canonPath, bytesBefore: existingBytes }],
        incomingBytes: byteLen,
      })
      let actualNetDelta: number | null = null
      try {
        const outcome = await super.writeBytes(lockedTarget, data, expected, signal, clamped)
        actualNetDelta = lease ? byteLen - lease.effectiveReplacedBytes : null
        return outcome
      } finally {
        this.finishQuotaMutation(lease, actualNetDelta)
      }
    })
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const maxQuotaBytes = this.getActiveUserQuotaBytes()
    return this.withLockedTarget(target, sandboxPolicy, async ({ lockedTarget, canonPath, clamped }) => {
      const existingBytes = await this.readFileSizeSafe(canonPath)
      const predictedBytes = await this.estimateEditResultBytes(canonPath, edit, existingBytes, maxQuotaBytes)
      const lease = await this.beginQuotaMutation({
        replacedTargets: [{ path: canonPath, bytesBefore: existingBytes }],
        incomingBytes: predictedBytes,
      })
      let actualNetDelta: number | null = null
      try {
        const outcome = await super.editText(lockedTarget, edit, expected, signal, clamped)
        if (lease) {
          const afterBytes = await this.readFileSizeSafe(canonPath)
          actualNetDelta = afterBytes - lease.effectiveReplacedBytes
        }
        return outcome
      } finally {
        this.finishQuotaMutation(lease, actualNetDelta)
      }
    })
  }

  override async patchText(
    target: FsTarget,
    hunks: Parameters<SandboxedFileSystem['patchText']>[1],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const maxQuotaBytes = this.getActiveUserQuotaBytes()
    return this.withLockedTarget(target, sandboxPolicy, async ({ lockedTarget, canonPath, clamped }) => {
      const existingBytes = await this.readFileSizeSafe(canonPath)
      const predictedBytes = await this.estimatePatchResultBytes(canonPath, hunks ?? [], existingBytes, maxQuotaBytes)
      const lease = await this.beginQuotaMutation({
        replacedTargets: [{ path: canonPath, bytesBefore: existingBytes }],
        incomingBytes: predictedBytes,
      })
      let actualNetDelta: number | null = null
      try {
        const outcome = await super.patchText(lockedTarget, hunks, expected, signal, clamped)
        if (lease) {
          const afterBytes = await this.readFileSizeSafe(canonPath)
          actualNetDelta = afterBytes - lease.effectiveReplacedBytes
        }
        return outcome
      } finally {
        this.finishQuotaMutation(lease, actualNetDelta)
      }
    })
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    return this.withLockedTarget(target, sandboxPolicy, async ({ lockedTarget, canonPath, clamped }) => {
      const reqCtx = getCurrentUserContext()
      const quotaKey =
        reqCtx && reqCtx.user.role !== 'admin' ? canonicalizeWithAncestors(reqCtx.user.sandboxRoot) : undefined
      const deletedBytes = quotaKey ? await this.readFileSizeSafe(canonPath) : 0
      const outcome = await super.deleteFile(lockedTarget, expected, signal, clamped)
      if (quotaKey && deletedBytes > 0) {
        this.adjustWorkspaceSize(quotaKey, -deletedBytes)
      }
      return outcome
    })
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<SandboxedFileSystem['moveFile']>[2],
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const maxQuotaBytes = this.getActiveUserQuotaBytes()
    return this.withLockedTargetPair(source, destination, sandboxPolicy, async ({ src, dst }) => {
      const reqCtx = getCurrentUserContext()
      const roots =
        reqCtx && reqCtx.user.role !== 'admin' ? this.resolveUserQuotaRoots(reqCtx.user.sandboxRoot) : undefined
      const srcInWs = Boolean(roots && this.isPathInsideRoot(src.canonPath, roots.workspace))
      const dstInWs = Boolean(roots && this.isPathInsideRoot(dst.canonPath, roots.workspace))
      const crossRootFromTmp = Boolean(roots && !srcInWs && dstInWs)

      const srcBytes = await this.readPathTreeSizeSafe(src.canonPath)
      const samePath = src.canonPath === dst.canonPath
      const dstExisting = samePath ? 0 : await this.readPathTreeSizeSafe(dst.canonPath)
      const hunks = Array.isArray(options?.hunks) ? options.hunks : []
      // Always inspect CRLF restoration even when `hunks` is empty (`dsh-util-file-operations` runs `restore`).
      const predictedDstBytes = await this.estimatePatchResultBytes(src.canonPath, hunks, srcBytes, maxQuotaBytes)

      const replacedTargets = samePath
        ? [{ path: src.canonPath, bytesBefore: srcBytes }]
        : [
            { path: src.canonPath, bytesBefore: srcBytes },
            { path: dst.canonPath, bytesBefore: dstExisting },
          ]
      const lease = await this.beginQuotaMutation({
        replacedTargets,
        incomingBytes: predictedDstBytes,
        // Moving out-of-band `bwrap` TMPDIR artifacts from userTmp into workspace always verifies fresh disk truth.
        forceRefresh: crossRootFromTmp,
      })

      let actualNetDelta: number | null = null
      try {
        const outcome = await super.moveFile(src.lockedTarget, dst.lockedTarget, options, signal, dst.clamped)
        if (lease) {
          const actualDstBytes = await this.readPathTreeSizeSafe(dst.canonPath)
          if (samePath) {
            actualNetDelta = actualDstBytes - lease.effectiveReplacedBytes
          } else {
            const effectiveSrc = lease.effectiveReplacedByPath[0] ?? 0
            const effectiveDst = lease.effectiveReplacedByPath[1] ?? 0
            if (outcome.sourceDeleted) {
              actualNetDelta = actualDstBytes - effectiveDst - effectiveSrc
            } else {
              // Source was retained on disk: only destination net change applies (never undercount retained source!).
              actualNetDelta = actualDstBytes - effectiveDst
            }
          }
        }
        return outcome
      } finally {
        this.finishQuotaMutation(lease, actualNetDelta)
      }
    })
  }
}

export function apply(ctx: Context, config: StrictFsConfig = {}): void {
  new StrictUserSandboxedFileSystem(ctx, config)
}

export default { name, inject, apply }
