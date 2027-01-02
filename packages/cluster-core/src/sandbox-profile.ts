/**
 * Single authoritative Sandbox Tier (`light` vs `heavy`) contract & command classifier.
 *
 * Design invariants (INV-2 / INV-4):
 *   - `light` sandboxes run lean, high-concurrency containers for fast filesystem,
 *     text/JSON, git metadata, stdlib Python/Node, finance arithmetic, and research
 *     synthesis steps without being blocked behind heavy compilers or test suites.
 *   - `heavy` sandboxes run full toolchains (`gcc`/`g++`/`catch2`/`cmake`/`pytest`/
 *     `numpy`/`pandas`/`scipy`/`sklearn`/`matplotlib`/`seaborn`/`vite`/`esbuild`/
 *     `tsc` + read-only `/opt/swe-repos`) with larger memory budgets.
 *   - Heavy commands MUST NEVER route to `light` sandboxes (fail closed if no heavy
 *     node is available).
 *   - Light commands prefer `light` sandboxes and gracefully spill over to `heavy`
 *     sandboxes whenever `light` nodes are absent or saturated.
 *   - Both tiers mount the exact same VPC NFSv4.2 `/var/lib/dsh-server/users/<uid>/workspace`,
 *     so sequential light -> heavy commands for the same user see the exact same directory.
 */

export type SandboxProfile = 'light' | 'heavy'

export const ALL_SANDBOX_PROFILES: readonly SandboxProfile[] = ['light', 'heavy'] as const

export function parseSandboxProfile(raw: unknown): SandboxProfile {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid SandboxProfile: expected "light" or "heavy", got ${String(raw)}`)
  }
  const norm = raw.trim().toLowerCase()
  if (norm === 'light' || norm === 'heavy') return norm
  throw new Error(`Invalid SandboxProfile "${raw}": expected "light" or "heavy"`)
}

/**
 * Normalizes a node's advertised profile (defaults to `'heavy'` for backward
 * compatibility with older sandbox-runner nodes that omit the field).
 */
export function normalizeSandboxProfile(raw: unknown, fallback: SandboxProfile = 'heavy'): SandboxProfile {
  if (raw === undefined || raw === null || raw === '') return fallback
  const norm = String(raw).trim().toLowerCase()
  if (norm === 'light' || norm === 'heavy') return norm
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

// Compiled once: toolchains, libraries, or opaque scripts that require the heavy image or `/opt/swe-repos`.
// NOTE: Leading boundary class `(?:^|[\s;|&`(=/"'])` already includes `/`, so path-prefixed
// binaries like `/usr/bin/g++` or `./node_modules/.bin/tsc` match in strict O(N) time with zero ReDoS.
const HEAVY_COMMAND_PATTERNS: readonly RegExp[] = [
  // Native C/C++/Rust/Go/Java build toolchains (including path prefixes & env assignments like CC=gcc)
  /(?:^|[\s;|&`(=/"'])(?:g\+\+|gcc|cc|c\+\+|clang\+\+|clang|cmake|make|ninja|gdb|cargo|rustc|javac|mvn|gradle)(?=$|[\s;|&`)"'=])/,
  /(?:^|[\s;|&`(=/"'])go\s+(?:build|test)\b/,
  // Python test runners, pip, & SWE-bench repositories
  /(?:^|[\s;|&`(=/"'])(?:pytest|pip3?)(?=$|[\s;|&`)"'])/,
  /-m\s+(?:pytest|pip)\b/,
  /\/opt\/swe-repos\b/,
  /\.swe_fix\.patch\b/,
  /\bgit\s+(?:-c\s+\S+\s+)*clone\b/,
  /\bcatch2(?:_main\.o|\.hpp)?\b/i,
  // Opaque Python / Shell script files whose internal imports/tools are not visible in argv
  // (inline `python3 -c "..."` and `python3 - <<'EOF'` stay eligible for `light` unless they reference heavy libs)
  /(?:^|[\s;|&`(=/"'])python3?\b(?:\s+-(?!c\b)[a-zA-Z]+)*\s+["']?[^\s"'`;&|()-][^\s"'`;&|()]*\.py\b/,
  /(?:^|[\s;|&`(=/"'])(?:ba|da|z)?sh\b(?:\s+-(?!c\b|lc\b|cl\b)[a-zA-Z]+)*\s+["']?[^\s"'`;&|()-][^\s"'`;&|()]*\.sh\b/,
  // Heavy Python scientific / web / ML / imaging / Office / PDF stacks & transitive heavy libs installed ONLY in Dockerfile.sandbox-heavy
  /\b(?:numpy|pandas|scipy|sklearn|scikit-learn|matplotlib|seaborn|sympy|mpmath|xarray|torch|tensorflow|cv2|PIL|Pillow|faker|cryptography|bs4|BeautifulSoup|requests|pytz|openpyxl|python-docx|docx|python-pptx|pptx|reportlab|fitz|pymupdf|pypdf|pdfplumber|pdfminer|pypdfium2|flask|werkzeug|jinja2|fastapi|starlette|pydantic|anyio|uvicorn|httpx|httpcore|lxml)\b/,
  // Poppler PDF rendering / extraction utilities installed ONLY in Dockerfile.sandbox-heavy (`poppler-utils`)
  /(?:^|[\s;|&`(=/"'])(?:pdftoppm|pdfinfo|pdftotext|pdftohtml|pdfimages|pdfseparate|pdfunite|pdftocairo|pdftops|pdffonts|pdfdetach|pdfattach|pdfsig)(?=$|[\s;|&`)"'])/,
  // DejaVu TrueType fonts installed ONLY in Dockerfile.sandbox-heavy (`fonts-dejavu-core`)
  /\/usr\/share\/fonts\/truetype\/dejavu\b|\bDejaVu(?:Sans|Serif|SansMono)\b/,
  // Frontend bundlers, TypeScript compiler & package installers (including ./node_modules/.bin/tsc)
  /(?:^|[\s;|&`(=/"'])(?:tsc|vite|esbuild|webpack|rollup)(?=$|[\s;|&`)"'])/,
  /\b(?:pnpm|npm|yarn)\s+(?:install|ci|run\s+build|build|test)\b/,
]

const HEAVY_SCRIPT_BYTES_THRESHOLD = 6_000
const INTERACTIVE_SHELL_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/

function isBareInteractiveShell(argv: readonly string[]): boolean {
  let idx = 0
  if (argv[0] === '/usr/bin/env' || argv[0] === 'env') idx = 1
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

export interface ClassifySandboxProfileOptions {
  mode?: 'read-only' | 'workspace-write' | string
  forceProfile?: string
}

/**
 * Classifies a confined command argv into `'light'` or `'heavy'`.
 *
 * Conservative toward correctness: if a command touches any heavy toolchain,
 * scientific Python package, SWE-bench mirror, bare interactive PTY shell (whose
 * future STDIN commands are unknown), or large fixture unpacking script, it is
 * routed to `'heavy'` so it never fails with missing binary/package errors.
 */
export function classifySandboxProfile(
  argv: readonly string[],
  opts?: ClassifySandboxProfileOptions,
): SandboxProfile {
  const forced = opts?.forceProfile?.trim().toLowerCase()
  if (forced === 'light' || forced === 'heavy') {
    return forced
  }

  if (!Array.isArray(argv) || argv.length === 0) return 'light'

  // Bare interactive shells (e.g. persistent PTY `['/bin/bash', '--norc']`) can run
  // arbitrary commands later over STDIN -> route conservatively to heavy.
  if (isBareInteractiveShell(argv)) {
    return 'heavy'
  }

  // Fast-path: pure single-binary probes or read-only metadata checks without heavy invocations
  const joined = argv.join(' ')
  if (joined.length >= HEAVY_SCRIPT_BYTES_THRESHOLD) {
    return 'heavy'
  }

  for (const re of HEAVY_COMMAND_PATTERNS) {
    if (re.test(joined)) {
      return 'heavy'
    }
  }

  return 'light'
}
