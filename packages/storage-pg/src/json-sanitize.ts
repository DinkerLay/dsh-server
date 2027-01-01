const HEX_RE = /^[0-9a-fA-F]{4}$/

/**
 * Sanitize a JSON-encoded string so PostgreSQL `::jsonb` NEVER rejects it with:
 *   - `unsupported Unicode escape sequence` (`\u0000`)
 *   - `Unicode low surrogate must follow a high surrogate` (lone UTF-16 surrogate `\ud800`..`\udfff`)
 *
 * Design:
 * - Fast path (99.99% of events): uses native `indexOf('\\u')` and returns untouched in O(n) with zero allocations.
 * - Slow path: backslash-aware scanner preserves escaped backslashes (`\\u0000`, `\\ud83d`) verbatim,
 *   strips unescaped `\u0000`, preserves valid high+low surrogate pairs, and replaces any lone high or
 *   lone low surrogate escape with `\ufffd` (handles both object keys and string values).
 */
export function sanitizePgJsonString(json: string): string {
  let work = json
  const isWf = (work as unknown as { isWellFormed?: () => boolean }).isWellFormed
  if (typeof isWf === 'function' && !isWf.call(work)) {
    work = sanitizePgText(work)
  } else if (work.includes('\u0000')) {
    work = work.replace(/\u0000/g, '')
  }
  if (!work.includes('\\u')) {
    return work
  }
  let out = ''
  let lastFlushed = 0
  let i = 0
  const len = work.length

  while (i < len) {
    const slash = work.indexOf('\\', i)
    if (slash === -1 || slash + 1 >= len) break

    const next = work.charCodeAt(slash + 1)
    if (next === 0x5c) {
      // Escaped backslash `\\` -> skip both so `\\u0000` is NOT treated as `\u0000`
      i = slash + 2
      continue
    }

    if (next === 0x75 && slash + 6 <= len) {
      // `\uXXXX`
      const hex = work.slice(slash + 2, slash + 6)
      if (HEX_RE.test(hex)) {
        const code = parseInt(hex, 16)
        if (code === 0) {
          // Strip NUL escape (`\u0000`) forbidden by PostgreSQL jsonb/text
          out += work.slice(lastFlushed, slash)
          i = slash + 6
          lastFlushed = i
          continue
        }
        if (code >= 0xd800 && code <= 0xdbff) {
          // High surrogate: valid ONLY if immediately followed by `\uDC00`..`\uDFFF`
          if (slash + 12 <= len && work.charCodeAt(slash + 6) === 0x5c && work.charCodeAt(slash + 7) === 0x75) {
            const lowHex = work.slice(slash + 8, slash + 12)
            if (HEX_RE.test(lowHex)) {
              const lowCode = parseInt(lowHex, 16)
              if (lowCode >= 0xdc00 && lowCode <= 0xdfff) {
                i = slash + 12
                continue
              }
            }
          }
          // Lone high surrogate -> replace with Unicode replacement char escape
          out += work.slice(lastFlushed, slash) + '\\ufffd'
          i = slash + 6
          lastFlushed = i
          continue
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          // Unmatched lone low surrogate -> replace with Unicode replacement char escape
          out += work.slice(lastFlushed, slash) + '\\ufffd'
          i = slash + 6
          lastFlushed = i
          continue
        }
        i = slash + 6
        continue
      }
    }

    // Any other 2-char escape (`\"`, `\n`, `\t`, `\/`, etc.)
    i = slash + 2
  }

  if (lastFlushed === 0) return work
  return out + work.slice(lastFlushed)
}

/**
 * Serialize any value to PostgreSQL-safe JSON (`::jsonb`) using V8's fast-path
 * `JSON.stringify` without JS replacer overhead, then sanitizing only when `\u` is present.
 */
export function serializePgJson(value: unknown): string {
  const raw = JSON.stringify(value ?? null)
  return sanitizePgJsonString(raw ?? 'null')
}

/** Sanitize plain text for PostgreSQL UTF-8 `TEXT` columns (no NUL bytes, no lone surrogates). */
export function sanitizePgText(text: string): string {
  if (!text) return ''
  const fn = (text as unknown as { toWellFormed?: () => string }).toWellFormed
  const wellFormed = typeof fn === 'function' ? fn.call(text) : text
  return wellFormed.includes('\u0000') ? wellFormed.replace(/\u0000/g, '') : wellFormed
}
