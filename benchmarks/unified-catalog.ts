import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATASETS_DIR = path.resolve(__dirname, 'datasets')
const MANIFEST_PATH = path.join(DATASETS_DIR, 'catalog-manifest.json')
const VERIFIED_GZ_PATH = path.join(DATASETS_DIR, 'verified-native.json.gz')

export type BenchmarkSuiteId =
  | 'terminal-bench-pro'
  | 'terminal-bench-3.0'
  | 'terminal-bench-2.0'
  | 'humaneval-plus'
  | 'mbpp-plus'
  | 'aider-polyglot'
  | 'bigcodebench'
  | 'swe-bench-verified'

export interface EncodedFileEntry {
  readonly enc: 'utf8' | 'b64'
  readonly data: string
}

export interface VerifiedNativeTaskRecord {
  readonly id: string
  readonly officialId: string
  readonly suite: BenchmarkSuiteId
  readonly sourceUrl: string
  readonly category: string
  readonly difficulty: string
  readonly language: string
  readonly title: string
  readonly instruction: string
  readonly execTier: 'verified-native'
  readonly verifierType: 'terminal-bench-pytest' | 'python-evalplus' | 'python-unittest' | 'polyglot-python' | 'polyglot-javascript'
  readonly verifiedDurationMs: number
  readonly workdir?: string
  readonly testPyFiles?: readonly string[]
  readonly envFiles?: Record<string, EncodedFileEntry>
  readonly solutionFiles: Record<string, EncodedFileEntry>
  readonly testFiles: Record<string, EncodedFileEntry>
  readonly verifierCmd?: string
}

export interface UnifiedCatalogManifest {
  readonly schemaVersion: number
  readonly generatedAt: string
  readonly totalOfficialTasks: number
  readonly totalVerifiedNative: number
  readonly totalRequiresHeavySandbox: number
  readonly sources: Record<string, Record<string, string>>
  readonly suites: Record<
    string,
    {
      readonly total: number
      readonly verifiedNative: number
      readonly requiresHeavySandbox: number
    }
  >
  readonly falsificationC5: ReadonlyArray<{
    readonly suite: string
    readonly taskId: string
    readonly corruptedExitCode: number
    readonly falsificationPassed: boolean
  }>
}

interface VerifiedNativeBundle {
  readonly manifest: UnifiedCatalogManifest
  readonly tasks: readonly VerifiedNativeTaskRecord[]
}

export function loadUnifiedManifest(): UnifiedCatalogManifest {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as UnifiedCatalogManifest
}

export function loadVerifiedNativeTasks(): readonly VerifiedNativeTaskRecord[] {
  const gz = fs.readFileSync(VERIFIED_GZ_PATH)
  const raw = zlib.gunzipSync(gz).toString('utf8')
  const parsed = JSON.parse(raw) as VerifiedNativeBundle
  return parsed.tasks
}

export function compressFileMapBase64(files: Record<string, EncodedFileEntry>): string {
  const json = JSON.stringify(files)
  return zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64')
}

export function buildUnpackPythonHeredoc(
  targetDir: string,
  payloadB64: string,
  extraAfter?: string,
): string {
  // Uses a quoted heredoc so even 100KB+ fixtures never hit Linux MAX_ARG_STRLEN
  const lines = [
    'set -euo pipefail',
    `mkdir -p "${targetDir}"`,
    `python3 - "${targetDir}" << 'DSH_BUNDLE_EOF'`,
    'import base64, gzip, json, os, sys',
    'dest = sys.argv[1]',
    `b64 = """${payloadB64}"""`,
    'data = json.loads(gzip.decompress(base64.b64decode(b64)).decode("utf-8"))',
    'for rel, spec in data.items():',
    '    out = os.path.join(dest, rel)',
    '    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)',
    '    if spec["enc"] == "b64":',
    '        open(out, "wb").write(base64.b64decode(spec["data"]))',
    '    else:',
    '        open(out, "w", encoding="utf-8").write(spec["data"])',
    'print(f"UNPACKED {len(data)} file(s) -> {dest}")',
    'DSH_BUNDLE_EOF',
  ]
  if (extraAfter) lines.push(extraAfter)
  return lines.join('\n')
}

export const UNIFIED_MANIFEST: UnifiedCatalogManifest = loadUnifiedManifest()
export const VERIFIED_NATIVE_RECORDS: readonly VerifiedNativeTaskRecord[] = loadVerifiedNativeTasks()
