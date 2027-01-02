/**
 * Single authoritative Sandbox Tier (`light` vs `heavy`) contract & fail-closed classifier.
 *
 * First-principles design invariant (INV-2 / INV-4):
 *   - `light ⊂ heavy`: `heavy` sandboxes contain every tool/library in `light` PLUS full native
 *     toolchains (`gcc`/`g++`/`cmake`/`pytest`/`numpy`/`pandas`/`scipy`/`sklearn`/`matplotlib`/
 *     `vite`/`esbuild`/`tsc`/`poppler-utils`/`fonts-dejavu-core` + read-only `/opt/swe-repos`).
 *   - Routing a complex or ambiguous command to `'heavy'` is ALWAYS safe; routing a heavy or
 *     opaque command to `'light'` causes execution failure.
 *   - Therefore, this classifier is strictly **fail-closed (default `'heavy'`)**:
 *     a command is routed to `'light'` ONLY when:
 *       1. It is under `HEAVY_SCRIPT_BYTES_THRESHOLD` and matches zero `HEAVY_COMMAND_PATTERNS`;
 *       2. Top-level `argv` is either a direct non-shell, non-wrapper command OR the canonical
 *          non-interactive harness shell form (`[env?] (ba|da|z)?sh -c/-lc/... [--] <script>`);
 *       3. Every command segment in the script uses simple, statically verifiable shell syntax
 *          (no nested shells, no meta-wrappers like `env -S`/`timeout`/`nice`/`stdbuf`/`setsid`/
 *          `nohup`/`exec`/`builtin`/`source`/`eval`/`xargs`, no `BASH_ENV`/`ENV`/`--rcfile`,
 *          no process substitution `<(`/`>(`, no backticks, no ANSI-C `$'...'`, no unquoted
 *          heredocs, no `case`/`function`, no unbalanced quotes/parens, no quoted/glob/dynamic
 *          command names, and `python*`/`node` strictly limited to inline `-c`/`-e` or quoted
 *          heredoc execution).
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

// Compiled once: toolchains, libraries, or opaque artifacts that require `Dockerfile.sandbox-heavy`.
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
  // Heavy Python scientific / web / ML / imaging / Office / PDF stacks & transitive libs installed ONLY in heavy image
  /\b(?:numpy|pandas|scipy|sklearn|scikit-learn|matplotlib|seaborn|sympy|mpmath|xarray|torch|tensorflow|cv2|PIL|Pillow|faker|cryptography|bs4|BeautifulSoup|requests|pytz|openpyxl|et_xmlfile|python-docx|docx|python-pptx|pptx|reportlab|fitz|pymupdf|pypdf|pdfplumber|pdfminer|pypdfium2|flask|werkzeug|jinja2|itsdangerous|markupsafe|click|blinker|fastapi|starlette|pydantic|pydantic_core|anyio|sniffio|uvicorn|h11|httpx|httpcore|lxml)\b/,
  // Poppler PDF rendering / extraction utilities installed ONLY in heavy image (`poppler-utils`)
  /(?:^|[\s;|&`(=/"'])(?:pdftoppm|pdfinfo|pdftotext|pdftohtml|pdfimages|pdfseparate|pdfunite|pdftocairo|pdftops|pdffonts|pdfdetach|pdfattach|pdfsig)(?=$|[\s;|&`)"'])/,
  // DejaVu TrueType fonts installed ONLY in heavy image (`fonts-dejavu-core`)
  /\/usr\/share\/fonts\/truetype\/dejavu\b|\bDejaVu(?:Sans|Serif|SansMono)\b/,
  // Frontend bundlers, TypeScript compiler & package installers
  /(?:^|[\s;|&`(=/"'])(?:tsc|vite|esbuild|webpack|rollup)(?=$|[\s;|&`)"'])/,
  /\b(?:pnpm|npm|yarn)\s+(?:install|ci|run\s+build|build|test)\b/,
]

const HEAVY_SCRIPT_BYTES_THRESHOLD = 6_000
const STARTUP_ENV_HOOK_RE = /\b(?:BASH_ENV|ENV|PYTHONSTARTUP)\s*=/
const SIMPLE_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_BIN_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh$/
const HARNESS_ENV_BINS = new Set(['env', '/usr/bin/env', '/bin/env'])
const SIMPLE_SHELL_EXEC_FLAG_RE = /^-[leuc]+$/
const PYTHON_BIN_RE = /^python(?:\d+(?:\.\d+)*)?$/
const PYTHON_SAFE_BOOL_FLAG_RE = /^-[bBdEiIOPqRsSuvx]+$/
const PYTHON_INLINE_C_FLAG_RE = /^-[bBdEiIOPqRsSuvx]*c/
const PURE_REDIRECT_OP_RE = /^(?:\d+)?(?:>>?|>\||>&|<<?-?|<<<|<>|<&|&>>?)$/
const ATTACHED_REDIRECT_RE = /^(?:\d+)?(?:>>?[^\s]+|>\|[^\s]+|<>[^\s]+|&>>?[^\s]+|>&(?:\d+|-)|<&(?:\d+|-))$/

// Control keywords that can legally precede a command word in simple shell scripts (e.g. Rolling GC)
const SHELL_CONTROL_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'do',
  'done',
  'while',
  'until',
  '!',
  '{',
  '}',
])

// Any nested shell, sourcing builtin, dynamic evaluator, or wrapper binary fails closed to `'heavy'`
const OPAQUE_OR_META_BINS = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'source',
  '.',
  'eval',
  'exec',
  'builtin',
  'command',
  'env',
  'timeout',
  'nice',
  'stdbuf',
  'setsid',
  'nohup',
  'time',
  'xargs',
  'ionice',
  'taskset',
  'chrt',
  'strace',
  'ltrace',
  'su',
  'sudo',
  'chroot',
  'coproc',
  'trap',
  'alias',
  'shopt',
  'enable',
  'select',
  'perl',
  'ruby',
  'php',
  'lua',
  'deno',
  'bun',
])

interface ShellToken {
  text: string
  quoted: boolean
}

interface SimpleSegment {
  tokens: ShellToken[]
  pipedIn: boolean
  hasSingleInputRedirect: boolean
  hasQuotedHeredoc: boolean
}

function baseName(bin: string): string {
  const slash = bin.lastIndexOf('/')
  return slash === -1 ? bin : bin.slice(slash + 1)
}

function consumeRedirectionToken(rawTokens: readonly ShellToken[], idx: number): number {
  const tok = rawTokens[idx]!
  if (tok.quoted) return -1
  if (/^\d+$/.test(tok.text) && idx + 1 < rawTokens.length && !rawTokens[idx + 1]!.quoted && PURE_REDIRECT_OP_RE.test(rawTokens[idx + 1]!.text)) {
    return idx + 3
  }
  if (PURE_REDIRECT_OP_RE.test(tok.text)) {
    return idx + 2
  }
  if (ATTACHED_REDIRECT_RE.test(tok.text)) {
    return idx + 1
  }
  return -1
}

/**
 * Strictly O(N) fail-closed shell segmentizer for the safe light subset.
 * Returns `null` (forcing `'heavy'`) on ANY complex, dynamic, or malformed construct:
 *   - `BASH_ENV=`/`ENV=`/`PYTHONSTARTUP=`, process substitution `<(`/`>(`, backticks `` ` ``,
 *     ANSI-C `$'...'`, unquoted or unclosed heredocs, `case`/`function` keywords, or
 *     unbalanced quotes / `${...}` / `(...)`.
 */
function splitSimpleShellSegments(script: string): SimpleSegment[] | null {
  if (STARTUP_ENV_HOOK_RE.test(script)) return null
  if (script.includes('<(') || script.includes('>(')) return null

  const segments: SimpleSegment[] = []
  let tokens: ShellToken[] = []
  let current = ''
  let hasToken = false
  let currentWasQuoted = false
  let pipedIn = false
  let hasSingleInputRedirect = false
  let hasQuotedHeredoc = false
  let inSingle = false
  let inDouble = false
  let doubleParamStack: Array<{ inInnerDouble: boolean }> = []
  const subshellStack: Array<{ inDouble: boolean; doubleParamStack: Array<{ inInnerDouble: boolean }> }> = []
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = []

  const flushToken = (): boolean => {
    if (hasToken || current.length > 0) {
      const tok = current
      const quoted = currentWasQuoted
      tokens.push({ text: tok, quoted })
      current = ''
      hasToken = false
      currentWasQuoted = false
      if (!quoted) {
        const atCmdPos = tokens.length === 1 || SHELL_CONTROL_KEYWORDS.has(tokens[tokens.length - 2]!.text)
        if (atCmdPos && (tok === 'case' || tok === 'function')) {
          return false // fail closed on `case` / `function`
        }
      }
    }
    return true
  }

  const flushSegment = (nextPipedIn: boolean): boolean => {
    if (!flushToken()) return false
    if (tokens.length > 0) {
      segments.push({ tokens, pipedIn, hasSingleInputRedirect, hasQuotedHeredoc })
    }
    tokens = []
    pipedIn = nextPipedIn
    hasSingleInputRedirect = false
    hasQuotedHeredoc = false
    return true
  }

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!

    if (inSingle) {
      if (ch === "'") inSingle = false
      else current += ch
      continue
    }

    // POSIX line continuation (`\<LF>` / `\<CRLF>`): elided outside single quotes
    if (ch === '\\' && script[i + 1] === '\n') {
      i++
      continue
    }
    if (ch === '\\' && script[i + 1] === '\r' && script[i + 2] === '\n') {
      i += 2
      continue
    }
    if (ch === '\\' && i + 1 < script.length) {
      current += script[i + 1]!
      hasToken = true
      currentWasQuoted = true
      i++
      continue
    }

    if (inDouble) {
      if (ch === '`') {
        return null // fail closed on backticks
      }
      if (ch === '$' && script[i + 1] === '(') {
        if (!flushSegment(false)) return null
        subshellStack.push({ inDouble: true, doubleParamStack })
        inDouble = false
        doubleParamStack = []
        i++
        continue
      }
      if (ch === '$' && script[i + 1] === '{') {
        doubleParamStack.push({ inInnerDouble: false })
        current += '${'
        hasToken = true
        i++
        continue
      }
      if (doubleParamStack.length > 0) {
        const top = doubleParamStack[doubleParamStack.length - 1]!
        if (ch === '"') {
          top.inInnerDouble = !top.inInnerDouble
          current += ch
          continue
        }
        if (ch === '}' && !top.inInnerDouble) {
          doubleParamStack.pop()
          current += ch
          continue
        }
        current += ch
        continue
      }
      if (ch === '"') {
        inDouble = false
      } else {
        current += ch
      }
      continue
    }

    // Unquoted POSIX comment at token boundary
    if (ch === '#' && !hasToken && current.length === 0) {
      const nl = script.indexOf('\n', i + 1)
      if (nl === -1) break
      i = nl - 1
      continue
    }

    // Fail closed on backticks & ANSI-C `$'...'` quoting
    if (ch === '`' || (ch === '$' && script[i + 1] === "'")) {
      return null
    }
    if (ch === "'") {
      inSingle = true
      hasToken = true
      currentWasQuoted = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      hasToken = true
      currentWasQuoted = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (!flushToken()) return null
      continue
    }
    if (ch === '$' && script[i + 1] === '(') {
      if (!flushSegment(false)) return null
      subshellStack.push({ inDouble: false, doubleParamStack: [] })
      i++
      continue
    }
    if (ch === '(') {
      if (!flushSegment(false)) return null
      subshellStack.push({ inDouble: false, doubleParamStack: [] })
      continue
    }
    if (ch === ')') {
      if (!flushSegment(false)) return null
      if (subshellStack.length === 0) return null // unbalanced `)`
      const restored = subshellStack.pop()!
      inDouble = restored.inDouble
      doubleParamStack = restored.doubleParamStack
      continue
    }
    if (ch === ';') {
      if (!flushSegment(false)) return null
      continue
    }
    if (ch === '\n') {
      if (!flushSegment(false)) return null
      while (pendingHeredocs.length > 0) {
        const hd = pendingHeredocs.shift()!
        let pos = i + 1
        let matched = false
        while (pos < script.length) {
          const nl = script.indexOf('\n', pos)
          const lineEnd = nl === -1 ? script.length : nl
          let line = script.slice(pos, lineEnd)
          if (line.endsWith('\r')) line = line.slice(0, -1)
          if (hd.stripTabs) {
            let s = 0
            while (s < line.length && line[s] === '\t') s++
            line = line.slice(s)
          }
          pos = nl === -1 ? script.length : nl + 1
          if (line === hd.delimiter) {
            matched = true
            break
          }
        }
        if (!matched) return null // unclosed heredoc fails closed
        i = pos - 1
      }
      continue
    }
    if (ch === '&') {
      if (current.endsWith('>') || current.endsWith('<') || script[i + 1] === '>') {
        current += ch
        hasToken = true
        continue
      }
      if (script[i + 1] === '&') i++
      if (!flushSegment(false)) return null
      continue
    }
    if (ch === '|') {
      if (script[i + 1] === '|') {
        i++
        if (!flushSegment(false)) return null
      } else if (script[i + 1] === '&') {
        i++
        if (!flushSegment(true)) return null
      } else {
        if (!flushSegment(true)) return null
      }
      continue
    }
    if (ch === '>') {
      if (current.length > 0 && !/^\d+$/.test(current) && current !== '&') {
        if (!flushToken()) return null
      }
      current += '>'
      hasToken = true
      if (script[i + 1] === '>' || script[i + 1] === '|') {
        current += script[i + 1]!
        i++
      }
      continue
    }
    if (ch === '<') {
      if (script[i + 1] === '&') {
        if (current.length > 0 && !/^\d+$/.test(current)) {
          if (!flushToken()) return null
        }
        current += '<&'
        hasToken = true
        i++
        continue
      }
      if (script[i + 1] === '>') {
        if (current.length > 0 && !/^\d+$/.test(current)) {
          if (!flushToken()) return null
        }
        current += '<>'
        hasToken = true
        i++
        continue
      }
      if (script[i + 1] === '<') {
        if (!flushToken()) return null
        const third = script[i + 2]
        if (third === '<') {
          tokens.push({ text: '<<<', quoted: false })
          i += 2
          continue
        }
        const stripTabs = third === '-'
        const end = stripTabs ? i + 3 : i + 2
        tokens.push({ text: script.slice(i, end), quoted: false })
        let p = end
        while (p < script.length && (script[p] === ' ' || script[p] === '\t')) p++
        let delim = ''
        let quotedDelim = false
        while (p < script.length) {
          const pc = script[p]!
          if (
            pc === ' ' ||
            pc === '\t' ||
            pc === '\r' ||
            pc === '\n' ||
            pc === ';' ||
            pc === '&' ||
            pc === '|' ||
            pc === '>' ||
            pc === '<' ||
            pc === ')'
          ) {
            break
          }
          if (pc === "'" || pc === '"') {
            quotedDelim = true
            const q = pc
            p++
            while (p < script.length && script[p] !== q && script[p] !== '\n') {
              delim += script[p]!
              p++
            }
            if (p >= script.length || script[p] !== q) return null
            p++
            continue
          }
          if (pc === '\\' && p + 1 < script.length) {
            quotedDelim = true
            delim += script[p + 1]!
            p += 2
            continue
          }
          delim += pc
          p++
        }
        // Fail closed on unquoted or empty heredocs (unquoted heredocs expand `$(...)` & backticks)
        if (!quotedDelim || delim.length === 0) return null
        hasQuotedHeredoc = true
        pendingHeredocs.push({ delimiter: delim, stripTabs })
        i = end - 1
        continue
      }
      hasSingleInputRedirect = true
      if (!flushToken()) return null
      tokens.push({ text: '<', quoted: false })
      continue
    }

    current += ch
    hasToken = true
  }

  if (!flushSegment(false)) return null
  if (inSingle || inDouble || doubleParamStack.length > 0 || subshellStack.length > 0 || pendingHeredocs.length > 0) {
    return null // unbalanced syntax fails closed to `'heavy'`
  }
  return segments
}

/**
 * Positive allowlist for `python` / `python3`: ONLY inline `-c` (with safe boolean flags;
 * stdin is data, not code) or quoted-heredoc stdin (`python3 - ... <<'EOF'`, zero piped/file stdin).
 */
function isProvablyLightPythonTokens(
  tokens: readonly ShellToken[],
  startIdx: number,
  pipedIn: boolean,
  hasSingleInputRedirect: boolean,
  hasQuotedHeredoc: boolean,
): boolean {
  for (let j = startIdx + 1; j < tokens.length; j++) {
    const nextAfterRedir = consumeRedirectionToken(tokens, j)
    if (nextAfterRedir !== -1) {
      j = nextAfterRedir - 1
      continue
    }
    const tok = tokens[j]!.text
    if (PYTHON_SAFE_BOOL_FLAG_RE.test(tok)) {
      continue
    }
    if (PYTHON_INLINE_C_FLAG_RE.test(tok)) {
      return tok.endsWith('c') ? j + 1 < tokens.length : true
    }
    if (tok === '-' && hasQuotedHeredoc && !pipedIn && !hasSingleInputRedirect) {
      return true
    }
    // Any `.py` file, `-m`, `-W`, `-X`, `-Q`, `--...`, piped/redirected `-`, or unknown flag fails closed
    return false
  }
  return false // bare interactive or stdin-piped `python3` fails closed
}

/**
 * Positive allowlist for `node`: ONLY inline `-e`/`--eval`/`-p`/`--print` or `-v`/`--version`
 * (stdin is data, not code; bare `node`, `.js`/`.mjs` files, `--test`, `-r`/`--import` fail closed).
 */
function isProvablyLightNodeTokens(tokens: readonly ShellToken[], startIdx: number): boolean {
  for (let j = startIdx + 1; j < tokens.length; j++) {
    const nextAfterRedir = consumeRedirectionToken(tokens, j)
    if (nextAfterRedir !== -1) {
      j = nextAfterRedir - 1
      continue
    }
    const tok = tokens[j]!.text
    if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print') {
      return j + 1 < tokens.length
    }
    if (tok === '-v' || tok === '--version') {
      return true
    }
    return false
  }
  return false
}

function isProvablyLightSegment(seg: SimpleSegment): boolean {
  const rawTokens = seg.tokens
  if (rawTokens.length === 0) return true

  let tIdx = 0
  while (tIdx < rawTokens.length) {
    const tok = rawTokens[tIdx]!
    if (!tok.quoted && SHELL_CONTROL_KEYWORDS.has(tok.text)) {
      tIdx++
      continue
    }
    const nextAfterRedir = consumeRedirectionToken(rawTokens, tIdx)
    if (nextAfterRedir !== -1) {
      tIdx = nextAfterRedir
      continue
    }
    if (SIMPLE_ENV_ASSIGN_RE.test(tok.text)) {
      if (STARTUP_ENV_HOOK_RE.test(tok.text)) return false
      tIdx++
      continue
    }
    break
  }
  if (tIdx >= rawTokens.length) return true

  const cmdTok = rawTokens[tIdx]!
  const cmd = cmdTok.text

  // Fail closed on quoted/escaped command names (`\g\+\+`, `'py'test`), dynamic `$cmd`, or globbed binaries (`/bin/[b]ash`)
  if (cmdTok.quoted || cmd.length === 0) return false
  if (cmd !== '[' && cmd !== '[[' && /[*?[\]$`!]/.test(cmd)) return false

  // Direct `.py` or `.sh` script invocation fails closed
  if (cmd.endsWith('.py') || cmd.endsWith('.sh')) return false

  const base = baseName(cmd)
  if (OPAQUE_OR_META_BINS.has(base)) return false

  if (PYTHON_BIN_RE.test(base)) {
    return isProvablyLightPythonTokens(rawTokens, tIdx, seg.pipedIn, seg.hasSingleInputRedirect, seg.hasQuotedHeredoc)
  }
  if (base === 'node' || base === 'nodejs') {
    return isProvablyLightNodeTokens(rawTokens, tIdx)
  }
  if (base === 'find') {
    for (let j = tIdx + 1; j < rawTokens.length; j++) {
      const arg = rawTokens[j]!.text
      if (arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir') return false
    }
  }
  if (base === 'git') {
    for (let j = tIdx + 1; j < rawTokens.length; j++) {
      const arg = rawTokens[j]!.text
      if (arg === '-c' || arg === '--config-env' || arg.startsWith('--config-env=')) return false
    }
  }

  return true
}

/**
 * Unwraps ONLY the canonical non-interactive harness shell `argv` (`[env?] (ba|da|z)?sh -c/-lc <script>`)
 * or passes through a direct non-shell, non-wrapper `argv`. Every bare interactive shell, wrapper
 * (`timeout`, `nice`, `stdbuf`, `setsid`, `nohup`, `env -S`, etc.), and exotic shell flag fails closed.
 */
function unwrapTopLevelArgv(
  argv: readonly string[],
): { kind: 'script'; script: string } | { kind: 'direct'; argv: readonly string[] } | { kind: 'heavy' } {
  let idx = 0
  if (HARNESS_ENV_BINS.has(argv[0]!)) {
    // Only unwrap bare `env <shell> ...` (zero flags/assignments on `env`; anything else fails closed)
    if (argv.length < 3 || !SHELL_BIN_RE.test(argv[1]!)) {
      return { kind: 'heavy' }
    }
    idx = 1
  }

  const bin = argv[idx]
  if (!bin) return { kind: 'heavy' }

  if (SHELL_BIN_RE.test(bin)) {
    let sawExecFlag = false
    for (let i = idx + 1; i < argv.length; i++) {
      const a = argv[i]!
      if (!sawExecFlag) {
        if (a === '--norc' || a === '--noprofile') continue
        if (SIMPLE_SHELL_EXEC_FLAG_RE.test(a)) {
          if (a.includes('c')) sawExecFlag = true
          continue
        }
        return { kind: 'heavy' }
      }
      if (a === '--') {
        if (i + 1 === argv.length - 1) {
          return { kind: 'script', script: argv[i + 1]! }
        }
        return { kind: 'heavy' }
      }
      if (i === argv.length - 1) {
        return { kind: 'script', script: a }
      }
      return { kind: 'heavy' }
    }
    return { kind: 'heavy' } // bare interactive shell or missing `-c` script
  }

  if (OPAQUE_OR_META_BINS.has(baseName(bin))) {
    return { kind: 'heavy' }
  }
  return { kind: 'direct', argv: argv.slice(idx) }
}

export interface ClassifySandboxProfileOptions {
  mode?: 'read-only' | 'workspace-write' | string
  forceProfile?: string
}

/**
 * Classifies a confined command `argv` into `'light'` or `'heavy'`.
 *
 * Strictly fail-closed toward `'heavy'`: only simple, statically verified light commands
 * route to `'light'`; any heavy toolchain/package, opaque script, wrapper, bare shell, or
 * complex shell syntax routes conservatively to `'heavy'`.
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

  const joined = argv.join(' ')
  if (joined.length >= HEAVY_SCRIPT_BYTES_THRESHOLD) {
    return 'heavy'
  }

  for (const re of HEAVY_COMMAND_PATTERNS) {
    if (re.test(joined)) {
      return 'heavy'
    }
  }

  const unwrapped = unwrapTopLevelArgv(argv)
  if (unwrapped.kind === 'heavy') {
    return 'heavy'
  }

  if (unwrapped.kind === 'direct') {
    const directSeg: SimpleSegment = {
      tokens: unwrapped.argv.map((text) => ({ text, quoted: false })),
      pipedIn: false,
      hasSingleInputRedirect: false,
      hasQuotedHeredoc: false,
    }
    return isProvablyLightSegment(directSeg) ? 'light' : 'heavy'
  }

  const segments = splitSimpleShellSegments(unwrapped.script)
  if (!segments) {
    return 'heavy'
  }
  for (const seg of segments) {
    if (!isProvablyLightSegment(seg)) {
      return 'heavy'
    }
  }
  return 'light'
}
