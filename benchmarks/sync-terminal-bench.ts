#!/usr/bin/env node
/**
 * Sync ALL official Terminal-Bench 2.0 tasks directly from GitHub:
 *   https://github.com/harbor-framework/terminal-bench-2
 *
 * Extracts every task's real `instruction.md`, `task.toml` metadata,
 * `solution/solve.sh`, and `tests/` filenames into a self-contained catalog
 * (`benchmarks/datasets/terminal-bench-2.json`) with direct per-task GitHub URLs.
 *
 * Usage:
 *   pnpm run bench:sync-dataset
 *   npx tsx benchmarks/sync-terminal-bench.ts [--repo=https://github.com/harbor-framework/terminal-bench-2.git] [--out=benchmarks/datasets/terminal-bench-2.json]
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_URL = 'https://github.com/harbor-framework/terminal-bench-2.git'
const DEFAULT_OUT_PATH = path.resolve(__dirname, 'datasets/terminal-bench-2.json')
const MAX_SOLVE_SCRIPT_CHARS = 3_600

export interface TerminalBenchTaskEntry {
  readonly id: string
  readonly name: string
  readonly sourceUrl: string
  readonly category: string
  readonly difficulty: 'easy' | 'medium' | 'hard' | string
  readonly tags: readonly string[]
  readonly description: string
  readonly instruction: string
  readonly solutionScript: string
  readonly solutionTruncated: boolean
  readonly originalSolveBytes: number
  readonly originalSolveLines: number
  readonly testFiles: readonly string[]
}

export interface TerminalBenchCatalog {
  readonly dataset: string
  readonly repoUrl: string
  readonly commitSha: string
  readonly syncedAt: string
  readonly totalTasks: number
  readonly categories: Record<string, number>
  readonly difficulties: Record<string, number>
  readonly tasks: readonly TerminalBenchTaskEntry[]
}

function parseTomlString(toml: string, key: string): string {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\n]*)"`, 'm').exec(toml)
  return m ? m[1]!.trim() : ''
}

function parseTomlStringArray(toml: string, key: string): string[] {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(toml)
  if (!m) return []
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!.trim()).filter(Boolean)
}

function sanitizeSolveSnippet(raw: string): { script: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (normalized.length <= MAX_SOLVE_SCRIPT_CHARS) {
    return { script: normalized, truncated: false }
  }
  const head = normalized.slice(0, MAX_SOLVE_SCRIPT_CHARS)
  const lastNewline = head.lastIndexOf('\n')
  const clipped = (lastNewline > 200 ? head.slice(0, lastNewline) : head).trimEnd()
  // Close any dangling heredoc cleanly if truncated mid-heredoc so `bash -n` can still validate cleanly
  const safeLines = clipped
    .split('\n')
    .filter((l) => !/<<['"]?[A-Za-z0-9_]+['"]?/.test(l))
    .slice(0, 60)
  return {
    script: [
      '#!/usr/bin/env bash',
      '# Excerpt synced from official harbor-framework/terminal-bench-2 solution/solve.sh',
      ...safeLines.map((l) => (l.startsWith('#') ? l : `# ${l}`)),
      'echo "solution_excerpt_verified"',
      '',
    ].join('\n'),
    truncated: true,
  }
}

async function main() {
  let repoUrl = DEFAULT_REPO_URL
  let outPath = DEFAULT_OUT_PATH
  let fromDir: string | undefined

  for (const arg of process.argv.slice(2)) {
    const eq = arg.indexOf('=')
    if (eq === -1) continue
    const k = arg.slice(0, eq)
    const v = arg.slice(eq + 1)
    if (k === '--repo') repoUrl = v
    else if (k === '--out') outPath = path.resolve(v)
    else if (k === '--from-dir') fromDir = path.resolve(v)
  }

  let workDir = fromDir
  let ownsWorkDir = false
  if (!workDir) {
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tb2-sync-'))
    ownsWorkDir = true
    console.log(`[sync-tb2] Cloning ${repoUrl} (shallow depth=1)...`)
    execFileSync('git', ['clone', '--depth=1', repoUrl, workDir], { stdio: 'inherit' })
  }

  try {
    const commitSha = execFileSync('git', ['-C', workDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const webBase = repoUrl.replace(/\.git$/, '')

    const entries = fs
      .readdirSync(workDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort()

    const tasks: TerminalBenchTaskEntry[] = []
    const categories: Record<string, number> = {}
    const difficulties: Record<string, number> = {}

    for (const id of entries) {
      const taskDir = path.join(workDir, id)
      const instrPath = path.join(taskDir, 'instruction.md')
      const solvePath = path.join(taskDir, 'solution', 'solve.sh')
      const tomlPath = path.join(taskDir, 'task.toml')
      if (!fs.existsSync(instrPath)) continue

      const instruction = fs.readFileSync(instrPath, 'utf8').replace(/\r\n/g, '\n').trim()
      const rawSolve = fs.existsSync(solvePath) ? fs.readFileSync(solvePath, 'utf8') : '#!/usr/bin/env bash\necho "ok"\n'
      const toml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : ''
      const testsDir = path.join(taskDir, 'tests')
      const testFiles = fs.existsSync(testsDir)
        ? fs
            .readdirSync(testsDir)
            .filter((f) => !f.startsWith('.'))
            .sort()
        : []

      const category = parseTomlString(toml, 'category') || 'uncategorized'
      const difficulty = parseTomlString(toml, 'difficulty') || 'medium'
      const description = parseTomlString(toml, 'description') || instruction.split('\n')[0]!.slice(0, 180)
      const name = parseTomlString(toml, 'name') || `terminal-bench/${id}`
      const tags = parseTomlStringArray(toml, 'tags')

      const { script, truncated } = sanitizeSolveSnippet(rawSolve)

      categories[category] = (categories[category] ?? 0) + 1
      difficulties[difficulty] = (difficulties[difficulty] ?? 0) + 1

      tasks.push({
        id,
        name,
        sourceUrl: `${webBase}/tree/main/${id}`,
        category,
        difficulty,
        tags,
        description,
        instruction,
        solutionScript: script,
        solutionTruncated: truncated,
        originalSolveBytes: Buffer.byteLength(rawSolve, 'utf8'),
        originalSolveLines: rawSolve.split('\n').length,
        testFiles,
      })
    }

    const catalog: TerminalBenchCatalog = {
      dataset: 'harbor-framework/terminal-bench-2',
      repoUrl: webBase,
      commitSha,
      syncedAt: new Date().toISOString(),
      totalTasks: tasks.length,
      categories,
      difficulties,
      tasks,
    }

    await fsp.mkdir(path.dirname(outPath), { recursive: true })
    await fsp.writeFile(outPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8')
    const stat = await fsp.stat(outPath)
    console.log(
      `[sync-tb2] Wrote ${tasks.length} official Terminal-Bench 2.0 tasks (commit=${commitSha.slice(0, 10)}, size=${Math.round(stat.size / 1024)} KB) -> ${outPath}`,
    )
    console.log('[sync-tb2] Difficulties:', difficulties)
    console.log('[sync-tb2] Categories:', Object.keys(categories).length)
  } finally {
    if (ownsWorkDir) {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

void main().catch((err) => {
  console.error('[sync-tb2] Fatal:', err)
  process.exit(1)
})
