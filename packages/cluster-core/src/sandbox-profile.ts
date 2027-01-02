/**
 * Single authoritative Sandbox Tier (`light` vs `heavy`) contract & compute-cost classifier.
 *
 * Design invariants (INV-2 / INV-4 / INV-S3):
 *   - Both `light` and `heavy` tiers run the unified `dsh-sandbox-heavy:v2` image and mount the
 *     exact same VPC NFSv4.2 `/var/lib/dsh-server/users/<uid>/{workspace,tmp,env}`.
 *   - Classification is therefore governed by **real compute cost**, NOT missing-package fear:
 *       - `light`: isolated physical cores (`0-1`, `0.75C / 512M` per-exec cgroup v2 + 3s MLFQ demotion)
 *         for fast filesystem, text/JSON/HTML/SQLite checks, git metadata, `--version`/`--help`/`which`
 *         probes, and lightweight inline Python/Node checks.
 *       - `heavy`: isolated physical cores (`2-6`, `1.0C / 1024M` per-exec cgroup v2) for true
 *         compilers/linkers (`g++`/`gcc`/`make`/`cmake`/`cargo`), frontend bundlers (`esbuild`/`vite`/`tsc`),
 *         test suites (`pytest`/`node --test`), opaque `.py`/`.sh` compute scripts, and heavy
 *         numerical/scientific/ML inline computation (`numpy`/`pandas`/`scipy`/`sklearn`/`matplotlib`).
 *   - Heavy commands MUST NEVER route to `light` sandboxes (fail closed if no heavy node is online).
 *   - Light commands stay strictly on `light` sandboxes when online (no spillover pollution into Heavy),
 *     falling back to `heavy` ONLY when the cluster has zero online `light` nodes or explicit opt-in.
 */

export type SandboxProfile = 'light' | 'heavy' | 'unified'

export const ALL_SANDBOX_PROFILES: readonly SandboxProfile[] = ['light', 'heavy', 'unified'] as const

/**
 * Execution class inside a `unified` 7-core sandbox-runner (3-slice Linux cgroup v2 hierarchy):
 *   - `fast`: interactive low-latency lane (`/exec/fast`, group `cpu.weight=1000`); default for unknown commands.
 *   - `batch`: high-confidence CPU-bound compute (`/exec/batch`, group `cpu.weight=150`, `cpu.max=600%`).
 *   - `background`: explicit background jobs, bare interactive shells & pure wait commands (`/exec/background`, `cpu.weight=25`).
 */
export type SandboxExecClass = 'fast' | 'batch' | 'background'

export const ALL_SANDBOX_EXEC_CLASSES: readonly SandboxExecClass[] = ['fast', 'batch', 'background'] as const

export function parseSandboxProfile(raw: unknown): SandboxProfile {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid SandboxProfile: expected "light", "heavy", or "unified", got ${String(raw)}`)
  }
  const norm = raw.trim().toLowerCase()
  if (norm === 'light' || norm === 'heavy' || norm === 'unified') return norm
  throw new Error(`Invalid SandboxProfile "${raw}": expected "light", "heavy", or "unified"`)
}

/**
 * Normalizes a node's advertised profile (defaults to `'heavy'` for backward
 * compatibility with older sandbox-runner nodes that omit the field).
 */
export function normalizeSandboxProfile(raw: unknown, fallback: SandboxProfile = 'heavy'): SandboxProfile {
  if (raw === undefined || raw === null || raw === '') return fallback
  const norm = String(raw).trim().toLowerCase()
  if (norm === 'light' || norm === 'heavy' || norm === 'unified') return norm
  return fallback
}

export function parseSandboxExecClass(
  raw: unknown,
  fallback: SandboxExecClass = 'fast',
): SandboxExecClass {
  if (typeof raw !== 'string') return fallback
  const norm = raw.trim().toLowerCase()
  if (norm === 'fast' || norm === 'batch' || norm === 'background') return norm
  return fallback
}

/**
 * Extracts `sandboxProfile` from a heartbeat-like object (supports top-level
 * `sandboxProfile` as well as `metadata.sandboxProfile`).
 */
export function readNodeSandboxProfile(node: {
  sandboxProfile?: unknown
  metadata?: Record<string, unknown>
}): SandboxProfile {
  if (node.sandboxProfile !== undefined) {
    return normalizeSandboxProfile(node.sandboxProfile, 'heavy')
  }
  if (node.metadata && node.metadata.sandboxProfile !== undefined) {
    return normalizeSandboxProfile(node.metadata.sandboxProfile, 'heavy')
  }
  return 'heavy'
}

// Empirically measured on single-core VM-2 (`dsh-sandbox-heavy:v2`):
//   pandas+seaborn+docx+pptx (2180ms), sklearn+pandas+numpy (1954ms), pytest --version (1722ms),
//   numpy+pandas+scipy+reportlab+fitz (1363ms), sqlite3+sklearn (1323ms), scipy+sympy (1052ms),
//   fitz+openpyxl (710ms), fastapi+httpx (633ms), openpyxl (566ms), docx+pptx (325ms).
// Routing these >=300ms / 150-250 MiB cold-import stacks to `heavy` keeps `light` (2 cores)
// strictly for genuinely fast (<250ms) commands (`python3 --version` 3ms, stdlib json 34ms,
// PIL.Image 52ms, bs4 221ms, mkdir/ls/cat/rg/sqlite3/jq/git).
const HEAVY_PYTHON_IMPORT_STACKS_RE =
  /\b(?:numpy|pandas|scipy|sklearn|scikit-learn|matplotlib|seaborn|sympy|mpmath|xarray|torch|tensorflow|keras|jax|cv2|reportlab|openpyxl|fitz|pymupdf|pypdf|pdfplumber|pdfminer|pypdfium2|docx|pptx|flask|werkzeug|jinja2|fastapi|uvicorn|starlette|pydantic|pydantic_core|django|pytest)\b/

// Fast-path version/help/existence probe patterns: never route trivial metadata probes to Heavy!
// Matches individual sub-commands separated by `&&`, `||`, `;`, `|`.
// NOTE: Only allows standalone `-v` for runtimes where `-v` is strictly version (`node`/`npm`/`pnpm`/`yarn`)
// and disallows positional args after `--version`/`-V`/`--help` so `pytest -v tests/` always routes HEAVY.
// `pytest --version` is explicitly excluded by `isTrivialProbeCommand` (measured 1,722ms CPU plugin scan).
const TRIVIAL_PROBE_SUBCMD_RE =
  /^\s*(?:mkdir\b[^;&|]*|cd\b[^;&|]*|pwd\b|ls\b[^;&|]*|head\b[^;&|]*|tail\b[^;&|]*|echo\b[^;&|]*|true\b|which\b[^;&|]*|command\s+-v\b[^;&|]*|type\b[^;&|]*|(?:\/[^\s;&|]+\/)?(?:node|npm|pnpm|yarn|gcc|g\+\+|clang|clang\+\+)\s+-v\s*(?:2>&1)?\s*|(?:\/[^\s;&|]+\/)?[a-zA-Z0-9_.+-]+\s+(?:--version|-V|--help)\s*(?:2>&1)?\s*)$/

const PYTHON_INLINE_IMPORT_PROBE_DQ_RE =
  /^\s*(?:\/[^\s;&|]+\/)?python3?\s+-c\s+"(?:import|from)\s+[^";\n]+;\s*print\([^"\n]{0,200}\)"\s*$/
const PYTHON_INLINE_IMPORT_PROBE_SQ_RE =
  /^\s*(?:\/[^\s;&|]+\/)?python3?\s+-c\s+'(?:import|from)\s+[^';\n]+;\s*print\([^'\n]{0,200}\)'\s*$/

const HEAVY_NUMERIC_OPS_RE =
  /(?:\.fit\(|\.transform\(|\.predict\(|\.zeros\(|\.ones\(|\.random\.|\.svd\(|\.solve\(|linalg|savefig\(|pyplot|RandomForest|GradientBoosting|LogisticRegression|MonteCarlo|multiprocessing|ProcessPoolExecutor|ThreadPoolExecutor|\bos\.system\s*\(|\bsubprocess\b|\bexec\s*\(|\beval\s*\(|__import__\s*\(|\bfor\s+\w+\s+in\b|\bwhile\s+)/

// Compiled once: genuine compute-heavy compilers, bundlers, test suites, SWE repos, and opaque scripts.
// NOTE: Leading boundary class `(?:^|[\s;|&`(=/"'])` already includes `/`, so path-prefixed
// binaries like `/usr/bin/g++` or `./node_modules/.bin/tsc` match in strict O(N) time with zero ReDoS.
const HEAVY_COMMAND_PATTERNS: readonly RegExp[] = [
  // Native C/C++/Rust/Go/Java build toolchains (including path prefixes & env assignments like CC=gcc)
  /(?:^|[\s;|&`(=/"'])(?:g\+\+|gcc|cc|c\+\+|clang\+\+|clang|cmake|make|ninja|gdb|cargo|rustc|javac|mvn|gradle)(?=$|[\s;|&`)"'=])/,
  /(?:^|[\s;|&`(=/"'])go\s+(?:build|test)\b/,
  // Python test runners, pip, & SWE-bench repositories
  /(?:^|[\s;|&`(=/"'])(?:pytest|pip3?)(?=$|[\s;|&`)"'])/,
  /(?:^|[\s;|&`(=/"'])-[bBdEhiIOPqRsStuvVx]*m\s*(?:pytest|pip)\b/,
  /\/opt\/swe-repos\b/,
  /\.swe_fix\.patch\b/,
  /\bgit\s+(?:-c\s+\S+\s+)*clone\b/,
  /\bcatch2(?:_main\.o|\.hpp)?\b/i,
  // Opaque Python / Shell script files whose internal compute cost is unbounded (supports `-W ignore`, `-RW ignore`, `-X dev`, `-u`, `--`, `python3.12`, etc.)
  /(?:^|[\s;|&`(=/"'])python(?:\d+(?:\.\d+)*)?\b(?:\s+(?:-[bBdEhiIOPqRsStuvVx]*[WXQ]\s+\S+|-(?!c\b)[a-zA-Z]+|--))*\s+["']?[^\s"'`;&|()-][^\s"'`;&|()]*\.py\b/,
  /(?:^|[\s;|&`(=/"'])(?:ba|da|z)?sh\b(?:\s+(?:-[oO]\s+\S+|-(?!c\b|lc\b|cl\b)[a-zA-Z]+|--))*\s+["']?[^\s"'`;&|()-][^\s"'`;&|()]*\.sh\b/,
  // Shell startup-script hooks & `find -exec` opaque command dispatch
  /\b(?:BASH_ENV|PYTHONSTARTUP)\s*=/,
  /(?:^|[\s;|&`(])find\b[^;\n|&]*\s-(?:exec|execdir|ok|okdir)\b/,
  // Heavy scientific / ML / PDF / Office / web-framework Python stacks (>=300ms cold import)
  HEAVY_PYTHON_IMPORT_STACKS_RE,
  // Frontend bundlers, TypeScript compiler & package installers/test suites
  /(?:^|[\s;|&`(=/"'])(?:tsc|vite|esbuild|webpack|rollup)(?=$|[\s;|&`)"'])/,
  /\bnode\s+--test\b/,
  /\b(?:pnpm|npm|yarn)\s+(?:install|ci|run\s+build|build|test)\b/,
]

const HEAVY_SCRIPT_BYTES_THRESHOLD = 6_000
const INTERACTIVE_SHELL_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/
const ENV_BIN_RE = /^(?:\/(?:usr\/)?bin\/)?env$/

function isBareInteractiveShell(argv: readonly string[]): boolean {
  let idx = 0
  if (argv[0] && ENV_BIN_RE.test(argv[0])) idx = 1
  const bin = argv[idx]
  if (!bin || !INTERACTIVE_SHELL_RE.test(bin)) return false
  for (let i = idx + 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-c' || arg === '-lc' || arg === '-cl' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
      return false
    }
  }
  return true
}

/** Extract the inner command string if argv is a shell `-c`/`-lc` wrapper, otherwise join argv. */
function extractCommandBody(argv: readonly string[]): string {
  let idx = 0
  if (argv[0] && ENV_BIN_RE.test(argv[0])) idx = 1
  const bin = argv[idx]
  if (bin && INTERACTIVE_SHELL_RE.test(bin)) {
    for (let i = idx + 1; i < argv.length - 1; i++) {
      const arg = argv[i]!
      if (arg === '-c' || arg === '-lc' || arg === '-cl' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        return argv.slice(i + 1).join(' ')
      }
    }
  }
  return argv.join(' ')
}

/**
 * Strips non-executed heredoc data payloads written by `cat > file << 'DELIM' ... DELIM`,
 * `cat << 'DELIM' > file ... DELIM`, or `tee file << 'DELIM' ... DELIM` so writing a
 * Python/C++ source file to disk is never misclassified as executing heavy compute.
 * Preserves unquoted `$(...)` / backtick command substitutions and matches POSIX exact delimiters
 * (stripping leading tabs only for `<<-`). Executes in strict linear O(N) time.
 */
function stripPassiveFileWriteHeredocs(cmd: string): string {
  if (!cmd.includes('<<') || !cmd.includes('\n')) return cmd
  const lines = cmd.split('\n')
  const out: string[] = []
  let activeDelim: string | null = null
  let activeQuoted = false
  let activeStripTabs = false
  for (const line of lines) {
    if (activeDelim !== null) {
      const candidate = activeStripTabs ? line.replace(/^\t+/, '') : line
      if (candidate === activeDelim) {
        activeDelim = null
        activeQuoted = false
        activeStripTabs = false
      } else if (!activeQuoted && (line.includes('$(') || line.includes('`'))) {
        // Preserve unquoted heredoc lines containing shell command substitution so heavy
        // commands cannot bypass classification inside `cat << EOF ... $(g++ ...) ... EOF`.
        out.push(line)
      }
      continue
    }
    const m =
      /^\s*(?:cat\s+>>?\s*\S+\s+<<(-?)\s*(['"]?)([A-Za-z0-9_]+)\2|cat\s+<<(-?)\s*(['"]?)([A-Za-z0-9_]+)\5\s+>>?\s*\S+|tee\s+(?:-a\s+)?\S+\s+<<(-?)\s*(['"]?)([A-Za-z0-9_]+)\8)\s*$/.exec(
        line,
      )
    if (m) {
      const stripTabs = Boolean(m[1] || m[4] || m[7])
      const q = m[2] || m[5] || m[8] || ''
      const d = m[3] || m[6] || m[9] || ''
      if (d) {
        activeDelim = d
        activeQuoted = q.length > 0
        activeStripTabs = stripTabs
      }
      out.push(line)
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Returns true if the entire command consists strictly of trivial version/help/mkdir/ls/which probes
 * (e.g. `mkdir -p work && g++ --version | head -n 1 && make --version | head -n 1`).
 * Excludes `pytest --version` (empirically measured 1,722ms single-core plugin autoload).
 */
function isTrivialProbeCommand(cmd: string): boolean {
  if (
    !cmd ||
    cmd.length > 512 ||
    cmd.includes('\n') ||
    cmd.includes('`') ||
    cmd.includes('$(') ||
    cmd.includes('<(') ||
    cmd.includes('>(') ||
    /\bpytest\b/.test(cmd)
  ) {
    return false
  }
  const parts = cmd.split(/&&|\|\||;|\|/)
  if (parts.length === 0 || parts.length > 12) return false
  for (const part of parts) {
    if (!part.trim()) continue
    if (!TRIVIAL_PROBE_SUBCMD_RE.test(part)) return false
  }
  return true
}

/**
 * Returns true for genuinely fast (<250ms) inline Python stdlib/lightweight import probes like
 * `python3 -c "import json, sqlite3; print('OK')"` while excluding >=300ms C-extension stacks
 * (`pandas`, `numpy`, `scipy`, `matplotlib`, `sklearn`, `openpyxl`, `fitz`, `fastapi`, etc.).
 */
function isTrivialPythonImportProbe(cmd: string): boolean {
  if (
    !cmd ||
    cmd.length > 480 ||
    cmd.includes('\n') ||
    cmd.includes('`') ||
    cmd.includes('$(') ||
    cmd.includes('<(') ||
    cmd.includes('>(')
  ) {
    return false
  }
  if (HEAVY_NUMERIC_OPS_RE.test(cmd) || HEAVY_PYTHON_IMPORT_STACKS_RE.test(cmd)) return false
  const parts = cmd.split(/&&|\|\|/)
  if (parts.length === 0 || parts.length > 6) return false
  let sawPyProbe = false
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (PYTHON_INLINE_IMPORT_PROBE_DQ_RE.test(trimmed) || PYTHON_INLINE_IMPORT_PROBE_SQ_RE.test(trimmed)) {
      sawPyProbe = true
      continue
    }
    if (TRIVIAL_PROBE_SUBCMD_RE.test(trimmed)) continue
    return false
  }
  return sawPyProbe
}

export interface ClassifySandboxProfileOptions {
  mode?: 'read-only' | 'workspace-write' | string
  forceProfile?: string
}

/**
 * Classifies a confined command argv into `'light'` or `'heavy'` by genuine compute cost (`INV-S3`).
 */
export function classifySandboxProfile(
  argv: readonly string[],
  opts?: ClassifySandboxProfileOptions,
): SandboxProfile {
  const forced = opts?.forceProfile?.trim().toLowerCase()
  if (forced === 'light' || forced === 'heavy' || forced === 'unified') {
    return forced
  }

  if (!Array.isArray(argv) || argv.length === 0) return 'light'

  // Bare interactive shells (e.g. persistent PTY `['/bin/bash', '--norc']`) can run
  // arbitrary commands later over STDIN -> route conservatively to heavy.
  if (isBareInteractiveShell(argv)) {
    return 'heavy'
  }

  const body = extractCommandBody(argv)
  // Hard safety ceiling for enormous payloads (e.g. >512 KiB) to guarantee bounded scan latency
  if (body.length >= 512 * 1024) {
    return 'heavy'
  }

  // Fast-path: trivial version/help/mkdir probes and non-compute Python import probes ALWAYS stay light!
  if (isTrivialProbeCommand(body) || isTrivialPythonImportProbe(body)) {
    return 'light'
  }

  const scanTarget = stripPassiveFileWriteHeredocs(body)
  if (scanTarget.length >= HEAVY_SCRIPT_BYTES_THRESHOLD) {
    return 'heavy'
  }

  for (const re of HEAVY_COMMAND_PATTERNS) {
    if (re.test(scanTarget)) {
      return 'heavy'
    }
  }

  return 'light'
}

export interface ClassifySandboxExecClassOptions {
  mode?: 'read-only' | 'workspace-write' | string
  isBackgroundJob?: boolean
  forceClass?: string
}

// Slim high-confidence direct-to-batch hints ONLY (NOT a security boundary — runtime 500ms CPU MLFQ
// automatically demotes any opaque script that actually burns CPU in-place: `cpu.weight 1000->10`, `cpu.max 200%->100%`).
const HIGH_CONFIDENCE_BATCH_HINT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;|&`(=/"'])(?:g\+\+|gcc|cc|c\+\+|clang\+\+|clang|cmake|make|ninja|gdb|cargo|rustc|javac|mvn|gradle)(?=$|[\s;|&`)"'=])/,
  /(?:^|[\s;|&`(=/"'])go\s+(?:build|test)\b/,
  /(?:^|[\s;|&`(=/"'])(?:pytest|pip3?)(?=$|[\s;|&`)"'])/,
  /(?:^|[\s;|&`(=/"'])-[bBdEhiIOPqRsStuvVx]*m\s*(?:pytest|pip)\b/,
  /(?:^|[\s;|&`(=/"'])(?:tsc|vite|esbuild|webpack|rollup)(?=$|[\s;|&`)"'])/,
  /\bnode\s+--test\b/,
  /\b(?:pnpm|npm|yarn)\s+(?:install|ci|run\s+build|build|test)\b/,
  HEAVY_PYTHON_IMPORT_STACKS_RE,
]

// Pure wait / tail / watch / standalone local static HTTP server commands that idle at ~0% CPU
// and belong in `/exec/background`. Strictly linear O(N) (no overlapping whitespace quantifiers)
// and single-command anchored (rejects `;`, `&&`, `||`, `|`, `&`, `\n`, `$(...)`, backticks so
// compound verification scripts like `python3 -m http.server & sleep 1 && curl ... && kill $!` stay `fast`).
const PURE_BACKGROUND_WAIT_RE =
  /^(?:sleep[ \t]+\d+(?:\.\d+)?[smhd]?|tail[ \t]+-[a-zA-Z]*[fF]\b[^;&|\n]*|watch[ \t]+[^\s;&|\n][^;&|\n]*|(?:\/[^\s;&|\n]+\/)?python(?:\d+(?:\.\d+)*)?(?:[ \t]+-[a-zA-Z]+){0,4}[ \t]+-m[ \t]+http\.server(?:[ \t]+[^\s;&|\n][^;&|\n]*)?|(?:\/[^\s;&|\n]+\/)?npx[ \t]+(?:(?:-y|--yes)[ \t]+)?(?:http-server|serve)(?:[ \t]+[^\s;&|\n][^;&|\n]*)?)$/
const WATCH_HELP_OR_VERSION_RE = /^watch[ \t]+(?:--help|--version|-h|-v)(?=[ \t]|$)/
const HELP_OR_VERSION_FLAG_RE = /(?:^|[ \t])(?:--help|--version|-h|-V)(?=[ \t]|$)/

function isPureBackgroundWaitCommand(body: string): boolean {
  const trimmed = body.trim()
  if (
    !trimmed ||
    trimmed.includes('$(') ||
    trimmed.includes('`') ||
    trimmed.includes('<(') ||
    trimmed.includes('>(')
  ) {
    return false
  }
  if (!PURE_BACKGROUND_WAIT_RE.test(trimmed)) return false
  if (trimmed.startsWith('watch')) {
    return !WATCH_HELP_OR_VERSION_RE.test(trimmed)
  }
  return !HELP_OR_VERSION_FLAG_RE.test(trimmed)
}

/**
 * Slim 3-class execution hint classifier for the `unified` 7-core MLFQ sandbox runner (`INV-U4`).
 * Unlike legacy dual-container routing, opaque scripts (`python3 my_script.py`, `bash run.sh`)
 * default to `'fast'` and rely on runtime `cgroup v2 cpu.stat` (`>500ms` real CPU) pure in-place
 * kernel-weight MLFQ demotion (`cpu.weight 1000->10`, `cpu.max 200%->100%`).
 */
export function classifySandboxExecClass(
  argv: readonly string[],
  opts?: ClassifySandboxExecClassOptions,
): SandboxExecClass {
  const forced = opts?.forceClass?.trim().toLowerCase()
  if (forced === 'fast' || forced === 'batch' || forced === 'background') {
    return forced
  }
  if (opts?.isBackgroundJob) {
    return 'background'
  }
  if (!Array.isArray(argv) || argv.length === 0) return 'fast'
  if (isBareInteractiveShell(argv)) {
    return 'background'
  }

  const body = extractCommandBody(argv)
  if (body.length >= 512 * 1024) {
    return 'batch'
  }
  if (isPureBackgroundWaitCommand(body)) {
    return 'background'
  }
  if (isTrivialProbeCommand(body) || isTrivialPythonImportProbe(body)) {
    return 'fast'
  }

  const scanTarget = stripPassiveFileWriteHeredocs(body)
  for (const re of HIGH_CONFIDENCE_BATCH_HINT_PATTERNS) {
    if (re.test(scanTarget)) {
      return 'batch'
    }
  }
  return 'fast'
}
