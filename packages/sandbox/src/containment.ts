import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export class SandboxContainmentError extends Error {
  public readonly code = 'SANDBOX_CONTAINMENT_VIOLATION'
  constructor(
    message: string,
    public readonly targetPath: string,
    public readonly allowedRoot: string,
  ) {
    super(message)
    this.name = 'SandboxContainmentError'
  }
}

/**
 * Canonicalize a path even when the leaf (or trailing segments) do not yet exist
 * by resolving the deepest existing ancestor via `fs.realpathSync`.
 * Prevents symlink-traversal escapes before file creation or reads.
 */
export function canonicalizeWithAncestors(inputPath: string): string {
  if (inputPath.includes('\0')) {
    throw new Error('Path contains NUL byte')
  }
  const abs = path.resolve(inputPath)
  const missingSegments: string[] = []
  let current = abs

  while (true) {
    try {
      const real = fs.realpathSync(current)
      return missingSegments.length === 0
        ? real
        : path.join(real, ...missingSegments.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return abs
      }
      missingSegments.push(path.basename(current))
      current = parent
    }
  }
}

export function isPathStrictlyInside(targetPath: string, allowedRoot: string): boolean {
  try {
    const canonRoot = canonicalizeWithAncestors(allowedRoot)
    const canonTarget = canonicalizeWithAncestors(targetPath)
    return canonTarget === canonRoot || canonTarget.startsWith(canonRoot + path.sep)
  } catch {
    return false
  }
}

export function assertPathInsideRoot(targetPath: string, allowedRoot: string): string {
  const canonRoot = canonicalizeWithAncestors(allowedRoot)
  const canonTarget = canonicalizeWithAncestors(targetPath)
  if (canonTarget !== canonRoot && !canonTarget.startsWith(canonRoot + path.sep)) {
    throw new SandboxContainmentError(
      `Access denied: path "${targetPath}" escapes sandbox root "${canonRoot}"`,
      targetPath,
      canonRoot,
    )
  }
  return canonTarget
}

/**
 * Extract the `<usersRoot>/<userId>/workspace` root if `dirPath` lies inside `usersRoot`.
 */
export function resolveUserWorkspaceFromPath(dirPath: string, usersRoot: string): string | undefined {
  const canonUsers = canonicalizeWithAncestors(usersRoot)
  const canonPath = canonicalizeWithAncestors(dirPath)
  if (!canonPath.startsWith(canonUsers + path.sep)) return undefined
  const rel = canonPath.slice(canonUsers.length + 1)
  const firstSegment = rel.split(path.sep)[0]
  if (!firstSegment || firstSegment === '.' || firstSegment === '..') return undefined
  return path.join(canonUsers, firstSegment, 'workspace')
}

export async function calculateDirectorySizeBytes(
  dirPath: string,
  stopAtBytes = Number.MAX_SAFE_INTEGER,
): Promise<number> {
  let total = 0
  const stack: string[] = [dirPath]
  while (stack.length > 0 && total <= stopAtBytes) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = await fsp.stat(full)
          total += st.size
          if (total > stopAtBytes) return total
        } catch {
          // ignore race
        }
      }
    }
  }
  return total
}
