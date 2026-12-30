import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const src = path.resolve(__dirname, '../native/dsh-sandbox-proxy.c')
const outDir = path.resolve(__dirname, '../dist')
const out = path.resolve(outDir, 'dsh-sandbox-proxy')

fs.mkdirSync(outDir, { recursive: true })

const check = spawnSync('gcc', ['--version'], { stdio: 'ignore' })
if (check.status !== 0) {
  console.warn('[sandbox-runner] WARN gcc not found; skipping native dsh-sandbox-proxy compilation (will use JS fallback)')
  process.exit(0)
}

const res = spawnSync('gcc', ['-O2', '-Wall', '-Wextra', '-o', out, src], { stdio: 'inherit' })
if (res.status !== 0) {
  console.error('[sandbox-runner] ERROR failed compiling native dsh-sandbox-proxy.c')
  process.exit(res.status ?? 1)
}
fs.chmodSync(out, 0o755)
const size = fs.statSync(out).size
console.log(`[sandbox-runner] Built native C proxy: dist/dsh-sandbox-proxy (${size} bytes)`)
