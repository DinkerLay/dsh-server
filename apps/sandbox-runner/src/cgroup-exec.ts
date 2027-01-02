import { execFile as execFileCb } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  ALL_SANDBOX_EXEC_CLASSES,
  logWarn,
  parseCgroupV2CpuStatUsageUsec,
  parseCgroupV2WorkingSetBytes,
  parseProcSelfCgroupV2Path,
  type SandboxExecClass,
} from '@dsh-server/cluster-core'

const execFile = promisify(execFileCb)

const SAFE_EXEC_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const CPU_PERIOD_US = 100_000

export interface ExecCgroupLimits {
  /** Target slice inside `/exec/{fast,batch,background}` when `tieredSlices` is enabled. */
  slice?: SandboxExecClass
  /** Per-execution CPU quota as percentage of 1 core (e.g. `200` = 2.0C burst, `100` = 1.0C, `50` = 0.5C). */
  cpuQuotaPct: number
  /** Linux cgroup v2 cpu.weight (`1..10000`, default `100`). */
  cpuWeight?: number
  /** Hard per-execution memory ceiling in MiB (`memory.max`, `memory.swap.max=0`, `memory.oom.group=1`). */
  memoryMaxMb: number
  /** Optional soft memory reclaim threshold in MiB (`memory.high`; defaults to ~88% of `memoryMaxMb`). */
  memoryHighMb?: number
  /** Hard per-execution process/thread ceiling (`pids.max`). */
  pidsMax: number
}

export interface TieredSliceLimits {
  execParentMemoryHighMb: number
  execParentMemoryMaxMb: number
  execParentPidsMax: number
  fastCpuWeight: number
  fastPidsMax: number
  batchCpuWeight: number
  batchCpuQuotaPct: number
  batchMemoryHighMb: number
  batchMemoryMaxMb: number
  batchPidsMax: number
  bgCpuWeight: number
  bgCpuQuotaPct: number
  bgMemoryHighMb: number
  bgMemoryMaxMb: number
  bgPidsMax: number
}

export const DEFAULT_TIERED_SLICE_LIMITS: TieredSliceLimits = {
  execParentMemoryHighMb: 11_776, // 11.5 GiB
  execParentMemoryMaxMb: 12_800, // 12.5 GiB
  execParentPidsMax: 1800,
  fastCpuWeight: 1000,
  fastPidsMax: 768,
  batchCpuWeight: 150,
  batchCpuQuotaPct: 600, // 6.0 cores max (always reserves >=1 core on 7-core node for fast lane)
  batchMemoryHighMb: 10_240, // 10 GiB
  batchMemoryMaxMb: 11_264, // 11 GiB
  batchPidsMax: 1024,
  bgCpuWeight: 25,
  bgCpuQuotaPct: 150, // 1.5 cores max for entire background subtree
  bgMemoryHighMb: 1_536, // 1.5 GiB
  bgMemoryMaxMb: 2_048, // 2 GiB
  bgPidsMax: 256,
}

export interface CgroupPoolPressure {
  memCurrentMb: number
  memMaxMb: number
  memRatio: number
  pidsCurrent: number
  pidsMax: number
  pidsRatio: number
  cpuPsiSomeAvg10: number
}

export interface ExecCgroupHandle {
  readonly execId: string
  readonly dir: string
  readonly slice: SandboxExecClass | undefined
  readonly demoted: boolean
  /** Read cumulative real CPU microseconds consumed (`cpu.stat` `usage_usec`). */
  readCpuUsageUsec(): Promise<number | null>
  /** Dynamically throttle & deprioritize a running execution in-place (pure kernel CFS weight + quota update). */
  demote(cpuQuotaPct: number, cpuWeight: number): Promise<boolean>
  /** Read whether the kernel OOM-killed this execution cgroup (`oom_kill` / `oom_group_kill > 0`). */
  wasOomKilled(): Promise<boolean>
  /** Atomically SIGKILL every process and descendant inside this execution cgroup (`cgroup.kill = 1`). */
  killAll(): Promise<boolean>
  /** Kill any remaining tasks and remove the ephemeral cgroup directory. */
  cleanup(): Promise<void>
}

export interface CgroupV2ExecManagerOptions {
  /** Root cgroup v2 mount (default `/sys/fs/cgroup`; injectable for deterministic unit tests). */
  rootDir?: string
  /** Whether to migrate current root PIDs into `<root>/daemon` and enable subtree controllers (default true). */
  manageHierarchy?: boolean
  /** Soft memory protection (`memory.low` in MiB) for `/daemon` so exec children cannot OOM-kill the runner daemon. */
  daemonMemoryLowMb?: number
  /** Enable 2-level 3-slice hierarchy `/exec/{fast,batch,background}` (default false for legacy nodes, true for `unified`). */
  tieredSlices?: boolean
  /** Optional overrides for 3-slice parent & group limits. */
  sliceLimits?: Partial<TieredSliceLimits>
}

export function formatCgroupCpuMax(cpuQuotaPct: number, periodUs = CPU_PERIOD_US): string {
  const clampedPct = Number.isFinite(cpuQuotaPct) ? Math.max(5, Math.min(6400, cpuQuotaPct)) : 100
  const quotaUs = Math.max(5_000, Math.round((clampedPct / 100) * periodUs))
  return `${quotaUs} ${periodUs}`
}

export function clampCgroupCpuWeight(weight: number | undefined, fallback = 100): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return fallback
  return Math.max(1, Math.min(10_000, Math.round(weight)))
}

export function parseMemoryEventsOomKill(raw: string): number {
  let maxKills = 0
  for (const line of raw.split('\n')) {
    const m = /^\s*(?:oom_kill|oom_group_kill)\s+(\d+)\s*$/.exec(line)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > maxKills) maxKills = n
    }
  }
  return maxKills
}

/**
 * Parses Linux PSI (`cpu.pressure` / `memory.pressure`) `some avg10=<float>` value.
 */
export function parsePsiSomeAvg10(raw: string): number {
  for (const line of raw.split('\n')) {
    const m = /^\s*some\s+[^\n]*\bavg10=([0-9]+(?:\.[0-9]+)?)/.exec(line)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n >= 0) return n
    }
  }
  return 0
}

async function writeFileQuiet(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, 'utf8')
    return true
  } catch {
    return false
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Parses `/proc/self/mountinfo` and reports whether the topmost mount at `mountPoint`
 * has the read-only (`ro`) mount option. Uses the last matching entry to handle overmounts.
 */
export function isMountReadOnlyInMountInfo(raw: string, mountPoint: string): boolean {
  let readOnly = false
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const fields = trimmed.split(' ')
    // mountinfo format: mountID parentID major:minor root mountPoint mountOptions ...
    if (fields.length < 6) continue
    if (fields[4] === mountPoint) {
      const opts = (fields[5] ?? '').split(',')
      readOnly = opts.includes('ro')
    }
  }
  return readOnly
}

/**
 * Verifies we are inside a container with a private cgroup v2 namespace (`cgroup: private`)
 * before mutating `/sys/fs/cgroup`. Prevents touching the host root cgroup on bare metal or
 * under `cgroup: host` (P0-1).
 */
async function isPrivateContainerCgroupV2Namespace(): Promise<boolean> {
  const inContainer = (await pathExists('/.dockerenv')) || (await pathExists('/run/.containerenv'))
  if (!inContainer) return false
  const selfRaw = await fs.readFile('/proc/self/cgroup', 'utf8').catch(() => '')
  const rel = parseProcSelfCgroupV2Path(selfRaw)
  return rel === '/' || rel === '/daemon' || (rel !== null && rel.startsWith('/daemon/'))
}

async function readIntFile(filePath: string): Promise<number | null> {
  try {
    const raw = (await fs.readFile(filePath, 'utf8')).trim()
    if (!raw || raw === 'max') return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : null
  } catch {
    return null
  }
}

/**
 * Native Linux cgroup v2 per-execution isolator (`INV-S2` & `INV-U1`).
 *
 * Supports both:
 *   - Legacy flat mode (`/sys/fs/cgroup/exec/<execId>`) for backward-compatible `light`/`heavy` runners.
 *   - Unified 2-level 3-slice hierarchy (`/sys/fs/cgroup/exec/{fast,batch,background}/<execId>`) for
 *     unified 7-core runners: prevents flat-tree `cpu.weight` inflation, allows burstable `cpu.max=200%`
 *     per exec while capping `batch` at `600%` and `background` at `150% / 2G / 256 pids`, and enables
 *     pure in-place `cpu.weight`/`cpu.max` MLFQ demotion plus container-wide working-set RAM/PIDs/PSI reads.
 */
export class CgroupV2ExecManager {
  private readonly rootDir: string
  private readonly daemonDir: string
  private readonly execRootDir: string
  private readonly manageHierarchy: boolean
  private readonly daemonMemoryLowMb: number
  private readonly tieredSlices: boolean
  private readonly sliceLimits: TieredSliceLimits
  private enabled = false
  private availableControllers = new Set<string>()
  private readonly liveAllocations = new Set<string>()
  private totalDemotions = 0
  private totalOomKills = 0

  constructor(opts: CgroupV2ExecManagerOptions = {}) {
    this.rootDir = path.resolve(opts.rootDir ?? process.env.DSH_CGROUP_ROOT ?? '/sys/fs/cgroup')
    this.daemonDir = path.join(this.rootDir, 'daemon')
    this.execRootDir = path.join(this.rootDir, 'exec')
    this.manageHierarchy = opts.manageHierarchy !== false
    const rawLow = opts.daemonMemoryLowMb ?? Number(process.env.DSH_SANDBOX_DAEMON_MEMORY_LOW_MB ?? (opts.tieredSlices ? 512 : 256))
    this.daemonMemoryLowMb = Number.isFinite(rawLow) && rawLow >= 32 ? Math.floor(rawLow) : 256
    this.tieredSlices = Boolean(opts.tieredSlices)
    this.sliceLimits = { ...DEFAULT_TIERED_SLICE_LIMITS, ...(opts.sliceLimits ?? {}) }
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  get isTiered(): boolean {
    return this.tieredSlices
  }

  get controllers(): readonly string[] {
    return [...this.availableControllers]
  }

  get stats(): {
    enabled: boolean
    tieredSlices: boolean
    controllers: string[]
    totalDemotions: number
    totalOomKills: number
  } {
    return {
      enabled: this.enabled,
      tieredSlices: this.tieredSlices,
      controllers: [...this.availableControllers],
      totalDemotions: this.totalDemotions,
      totalOomKills: this.totalOomKills,
    }
  }

  private sliceDir(slice: SandboxExecClass): string {
    return path.join(this.execRootDir, slice)
  }

  private async drainRootProcsToDaemon(): Promise<void> {
    const rootProcsRaw = await fs.readFile(path.join(this.rootDir, 'cgroup.procs'), 'utf8').catch(() => '')
    const rootPids = rootProcsRaw
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s))
    const daemonProcsPath = path.join(this.daemonDir, 'cgroup.procs')
    for (const pid of rootPids) {
      await writeFileQuiet(daemonProcsPath, `${pid}\n`)
    }
  }

  private async configureTieredSlices(): Promise<void> {
    const lim = this.sliceLimits
    const mib = 1024 * 1024

    // Configure parent `/exec` total ceiling
    if (this.availableControllers.has('memory')) {
      await writeFileQuiet(path.join(this.execRootDir, 'memory.high'), `${Math.floor(lim.execParentMemoryHighMb) * mib}\n`)
      await writeFileQuiet(path.join(this.execRootDir, 'memory.max'), `${Math.floor(lim.execParentMemoryMaxMb) * mib}\n`)
      await writeFileQuiet(path.join(this.execRootDir, 'memory.swap.max'), '0\n')
    }
    if (this.availableControllers.has('pids')) {
      await writeFileQuiet(path.join(this.execRootDir, 'pids.max'), `${Math.floor(lim.execParentPidsMax)}\n`)
    }

    for (const slice of ALL_SANDBOX_EXEC_CLASSES) {
      const sDir = this.sliceDir(slice)
      await fs.mkdir(sDir, { recursive: true })
      if (this.manageHierarchy) {
        for (const ctrl of this.availableControllers) {
          await writeFileQuiet(path.join(sDir, 'cgroup.subtree_control'), `+${ctrl}\n`)
        }
      }
    }

    // 1. `/exec/fast`: highest interactive weight, no group CPU cap (can burst across all 7 cores)
    const fastDir = this.sliceDir('fast')
    if (this.availableControllers.has('cpu')) {
      await writeFileQuiet(path.join(fastDir, 'cpu.weight'), `${clampCgroupCpuWeight(lim.fastCpuWeight, 1000)}\n`)
    }
    if (this.availableControllers.has('pids')) {
      await writeFileQuiet(path.join(fastDir, 'pids.max'), `${Math.floor(lim.fastPidsMax)}\n`)
    }

    // 2. `/exec/batch`: group weight 150 + hard 600% cap (always reserves >=1 core for fast lane)
    const batchDir = this.sliceDir('batch')
    if (this.availableControllers.has('cpu')) {
      await writeFileQuiet(path.join(batchDir, 'cpu.weight'), `${clampCgroupCpuWeight(lim.batchCpuWeight, 150)}\n`)
      await writeFileQuiet(path.join(batchDir, 'cpu.max'), `${formatCgroupCpuMax(lim.batchCpuQuotaPct)}\n`)
    }
    if (this.availableControllers.has('memory')) {
      await writeFileQuiet(path.join(batchDir, 'memory.high'), `${Math.floor(lim.batchMemoryHighMb) * mib}\n`)
      await writeFileQuiet(path.join(batchDir, 'memory.max'), `${Math.floor(lim.batchMemoryMaxMb) * mib}\n`)
      await writeFileQuiet(path.join(batchDir, 'memory.swap.max'), '0\n')
    }
    if (this.availableControllers.has('pids')) {
      await writeFileQuiet(path.join(batchDir, 'pids.max'), `${Math.floor(lim.batchPidsMax)}\n`)
    }

    // 3. `/exec/background`: low weight + hard 1.5C / 2 GiB / 256 PID subtree ceiling
    const bgDir = this.sliceDir('background')
    if (this.availableControllers.has('cpu')) {
      await writeFileQuiet(path.join(bgDir, 'cpu.weight'), `${clampCgroupCpuWeight(lim.bgCpuWeight, 25)}\n`)
      await writeFileQuiet(path.join(bgDir, 'cpu.max'), `${formatCgroupCpuMax(lim.bgCpuQuotaPct)}\n`)
    }
    if (this.availableControllers.has('memory')) {
      await writeFileQuiet(path.join(bgDir, 'memory.high'), `${Math.floor(lim.bgMemoryHighMb) * mib}\n`)
      await writeFileQuiet(path.join(bgDir, 'memory.max'), `${Math.floor(lim.bgMemoryMaxMb) * mib}\n`)
      await writeFileQuiet(path.join(bgDir, 'memory.swap.max'), '0\n')
    }
    if (this.availableControllers.has('pids')) {
      await writeFileQuiet(path.join(bgDir, 'pids.max'), `${Math.floor(lim.bgPidsMax)}\n`)
    }
  }

  private async applyLeafLimits(dir: string, limits: Omit<ExecCgroupLimits, 'slice'>): Promise<void> {
    if (this.availableControllers.has('cpu')) {
      await writeFileQuiet(path.join(dir, 'cpu.max'), `${formatCgroupCpuMax(limits.cpuQuotaPct)}\n`)
      await writeFileQuiet(path.join(dir, 'cpu.weight'), `${clampCgroupCpuWeight(limits.cpuWeight, 100)}\n`)
    }
    if (this.availableControllers.has('memory')) {
      const maxMb = Math.max(32, Math.floor(limits.memoryMaxMb))
      const highMb =
        limits.memoryHighMb !== undefined && Number.isFinite(limits.memoryHighMb)
          ? Math.max(24, Math.min(maxMb - 1, Math.floor(limits.memoryHighMb)))
          : Math.max(24, Math.floor(maxMb * 0.88))
      const mib = 1024 * 1024
      await writeFileQuiet(path.join(dir, 'memory.high'), `${highMb * mib}\n`)
      await writeFileQuiet(path.join(dir, 'memory.max'), `${maxMb * mib}\n`)
      await writeFileQuiet(path.join(dir, 'memory.swap.max'), '0\n')
      await writeFileQuiet(path.join(dir, 'memory.oom.group'), '1\n')
    }
    if (this.availableControllers.has('pids')) {
      const pids = Math.max(8, Math.floor(limits.pidsMax))
      await writeFileQuiet(path.join(dir, 'pids.max'), `${pids}\n`)
    }
  }

  async init(): Promise<boolean> {
    if ((process.env.DSH_SANDBOX_CGROUP_V2 ?? 'auto').trim().toLowerCase() === 'false') {
      this.enabled = false
      return false
    }

    try {
      // P0-1: Refuse mutating `/sys/fs/cgroup` unless verified inside a container-private cgroupns
      if (this.manageHierarchy && this.rootDir === '/sys/fs/cgroup') {
        const isPrivate = await isPrivateContainerCgroupV2Namespace()
        if (!isPrivate) {
          logWarn(
            'cgroup-exec',
            'Skipping /sys/fs/cgroup hierarchy setup: not running inside a container-private cgroup v2 namespace',
          )
          this.enabled = false
          return false
        }
      }

      const rawCtrls = await fs.readFile(path.join(this.rootDir, 'cgroup.controllers'), 'utf8')
      const ctrls = new Set(rawCtrls.trim().split(/\s+/).filter(Boolean))
      if (!ctrls.has('cpu') && !ctrls.has('memory') && !ctrls.has('pids')) {
        this.enabled = false
        return false
      }

      if (this.manageHierarchy) {
        let remounted = false
        if (this.rootDir === '/sys/fs/cgroup') {
          const mountInfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => '')
          if (isMountReadOnlyInMountInfo(mountInfo, '/sys/fs/cgroup')) {
            await execFile('mount', ['-o', 'remount,rw', '/sys/fs/cgroup'])
            remounted = true
          }
        }
        try {
          await fs.mkdir(this.daemonDir, { recursive: true })
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          if (
            !remounted &&
            this.rootDir === '/sys/fs/cgroup' &&
            (code === 'EROFS' || code === 'ENOENT' || code === 'EACCES' || code === 'EPERM')
          ) {
            await execFile('mount', ['-o', 'remount,rw', '/sys/fs/cgroup'])
            await fs.mkdir(this.daemonDir, { recursive: true })
          } else {
            throw err
          }
        }
        await fs.mkdir(this.execRootDir, { recursive: true })

        await this.drainRootProcsToDaemon()

        for (const ctrl of ['cpu', 'memory', 'pids']) {
          if (!ctrls.has(ctrl)) continue
          let okRoot = await writeFileQuiet(path.join(this.rootDir, 'cgroup.subtree_control'), `+${ctrl}\n`)
          if (!okRoot) {
            await this.drainRootProcsToDaemon()
            okRoot = await writeFileQuiet(path.join(this.rootDir, 'cgroup.subtree_control'), `+${ctrl}\n`)
          }
          if (okRoot) {
            await writeFileQuiet(path.join(this.execRootDir, 'cgroup.subtree_control'), `+${ctrl}\n`)
            this.availableControllers.add(ctrl)
          }
        }

        if (this.availableControllers.has('memory')) {
          const lowBytes = this.daemonMemoryLowMb * 1024 * 1024
          await writeFileQuiet(path.join(this.daemonDir, 'memory.low'), `${lowBytes}\n`)
        }
      } else {
        await fs.mkdir(this.execRootDir, { recursive: true })
        for (const ctrl of ['cpu', 'memory', 'pids']) {
          if (ctrls.has(ctrl)) this.availableControllers.add(ctrl)
        }
      }

      if (this.tieredSlices) {
        await this.configureTieredSlices()
      }

      await this.sweepStaleExecDirs()

      // Verify leaf creation & controller writability with a self-cleaning probe
      const probeParent = this.tieredSlices ? this.sliceDir('fast') : this.execRootDir
      const probeDir = path.join(probeParent, `_probe_${process.pid}_${Date.now()}`)
      await fs.mkdir(probeDir, { recursive: true })
      try {
        const verified = new Set<string>()
        if (this.availableControllers.has('cpu')) {
          if (await writeFileQuiet(path.join(probeDir, 'cpu.max'), formatCgroupCpuMax(100))) {
            verified.add('cpu')
          }
        }
        if (this.availableControllers.has('memory')) {
          if (await writeFileQuiet(path.join(probeDir, 'memory.max'), String(512 * 1024 * 1024))) {
            verified.add('memory')
          }
        }
        if (this.availableControllers.has('pids')) {
          if (await writeFileQuiet(path.join(probeDir, 'pids.max'), '64')) {
            verified.add('pids')
          }
        }
        this.availableControllers = verified
      } finally {
        await fs.rmdir(probeDir).catch(() => {})
      }

      this.enabled = this.availableControllers.size > 0
      return this.enabled
    } catch (err) {
      logWarn('cgroup-exec', `cgroup v2 per-exec isolation unavailable at ${this.rootDir}; falling back to prlimit`, err)
      this.enabled = false
      return false
    }
  }

  /**
   * Samples live pool-wide resource pressure from `/exec/{memory.current,pids.current,cpu.pressure}`.
   * Designed to be polled on a 500ms interval so HTTP Upgrade admission pays zero per-request syscalls.
   */
  async readPoolPressure(): Promise<CgroupPoolPressure> {
    const fallbackMemMaxBytes = this.sliceLimits.execParentMemoryMaxMb * 1024 * 1024
    const fallbackPidsMax = this.sliceLimits.execParentPidsMax
    if (!this.enabled) {
      return {
        memCurrentMb: 0,
        memMaxMb: this.sliceLimits.execParentMemoryMaxMb,
        memRatio: 0,
        pidsCurrent: 0,
        pidsMax: fallbackPidsMax,
        pidsRatio: 0,
        cpuPsiSomeAvg10: 0,
      }
    }

    const [memCurRaw, memStatRaw, memMaxRaw, pidsCurRaw, pidsMaxRaw, psiRaw] = await Promise.all([
      fs.readFile(path.join(this.execRootDir, 'memory.current'), 'utf8').catch(() => ''),
      fs.readFile(path.join(this.execRootDir, 'memory.stat'), 'utf8').catch(() => null),
      readIntFile(path.join(this.execRootDir, 'memory.max')),
      readIntFile(path.join(this.execRootDir, 'pids.current')),
      readIntFile(path.join(this.execRootDir, 'pids.max')),
      fs.readFile(path.join(this.execRootDir, 'cpu.pressure'), 'utf8').catch(() => ''),
    ])

    const memMaxBytes = memMaxRaw && memMaxRaw > 0 ? memMaxRaw : fallbackMemMaxBytes
    const memCurrentBytes = parseCgroupV2WorkingSetBytes(memCurRaw, memStatRaw) ?? 0
    const pidsMax = pidsMaxRaw && pidsMaxRaw > 0 ? pidsMaxRaw : fallbackPidsMax
    const pidsCurrent = pidsCurRaw ?? 0
    const cpuPsiSomeAvg10 = parsePsiSomeAvg10(psiRaw)

    return {
      memCurrentMb: Math.round((memCurrentBytes / (1024 * 1024)) * 10) / 10,
      memMaxMb: Math.round((memMaxBytes / (1024 * 1024)) * 10) / 10,
      memRatio: memMaxBytes > 0 ? Math.min(1.5, Math.round((memCurrentBytes / memMaxBytes) * 1000) / 1000) : 0,
      pidsCurrent,
      pidsMax,
      pidsRatio: pidsMax > 0 ? Math.min(1.5, Math.round((pidsCurrent / pidsMax) * 1000) / 1000) : 0,
      cpuPsiSomeAvg10,
    }
  }

  private async sweepDir(parentDir: string, activeExecIds?: ReadonlySet<string>): Promise<number> {
    let swept = 0
    try {
      const entries = await fs.readdir(parentDir, { withFileTypes: true })
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        if (!ent.name.startsWith('sbx_') && !ent.name.startsWith('_probe_')) continue
        if (this.liveAllocations.has(ent.name) || (activeExecIds && activeExecIds.has(ent.name))) continue
        const full = path.join(parentDir, ent.name)
        await writeFileQuiet(path.join(full, 'cgroup.kill'), '1\n')
        try {
          await fs.rmdir(full)
          swept++
        } catch {
          // still busy or mock dir with regular files
        }
      }
    } catch {
      // ignore
    }
    return swept
  }

  async sweepStaleExecDirs(activeExecIds?: ReadonlySet<string>): Promise<number> {
    let swept = await this.sweepDir(this.execRootDir, activeExecIds)
    if (this.tieredSlices) {
      for (const slice of ALL_SANDBOX_EXEC_CLASSES) {
        swept += await this.sweepDir(this.sliceDir(slice), activeExecIds)
      }
    }
    return swept
  }

  async allocate(execId: string, limits: ExecCgroupLimits): Promise<ExecCgroupHandle | null> {
    if (!this.enabled) return null
    if (!SAFE_EXEC_ID_RE.test(execId)) {
      throw new Error(`Invalid execId for cgroup allocation: ${execId}`)
    }

    const currentSlice: SandboxExecClass | undefined = this.tieredSlices ? (limits.slice ?? 'fast') : undefined
    const currentDir = currentSlice ? path.join(this.sliceDir(currentSlice), execId) : path.join(this.execRootDir, execId)

    // R2-P1-1: Register before mkdir so concurrent stale-dir sweeps can never race allocate() or wasOomKilled()
    this.liveAllocations.add(execId)
    try {
      await fs.mkdir(currentDir, { recursive: true })
      await this.applyLeafLimits(currentDir, limits)
    } catch (err) {
      this.liveAllocations.delete(execId)
      throw err
    }

    let cleaned = false
    let isDemoted = false
    let oomCounted = false

    const removeCgroupDir = async (dirPath: string): Promise<void> => {
      await writeFileQuiet(path.join(dirPath, 'cgroup.kill'), '1\n')
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await fs.rmdir(dirPath)
          return
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          if (code === 'ENOENT') return
          if (code === 'ENOTEMPTY' && !this.manageHierarchy) {
            // Mock filesystem directory in unit tests contains regular files
            await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {})
            return
          }
          if (attempt < 5) {
            await writeFileQuiet(path.join(dirPath, 'cgroup.kill'), '1\n')
            await new Promise((r) => setTimeout(r, 25 * (attempt + 1)))
          }
        }
      }
    }

    const handle: ExecCgroupHandle = {
      execId,
      dir: currentDir,
      slice: currentSlice,
      get demoted() {
        return isDemoted
      },
      readCpuUsageUsec: async (): Promise<number | null> => {
        if (cleaned) return null
        try {
          const raw = await fs.readFile(path.join(currentDir, 'cpu.stat'), 'utf8')
          return parseCgroupV2CpuStatUsageUsec(raw)
        } catch {
          return null
        }
      },
      demote: async (cpuQuotaPct: number, cpuWeight: number): Promise<boolean> => {
        if (cleaned || !this.availableControllers.has('cpu')) return false
        const okW = await writeFileQuiet(path.join(currentDir, 'cpu.weight'), `${clampCgroupCpuWeight(cpuWeight, 10)}\n`)
        const okM = await writeFileQuiet(path.join(currentDir, 'cpu.max'), `${formatCgroupCpuMax(cpuQuotaPct)}\n`)
        if (okW || okM) {
          if (!isDemoted) {
            isDemoted = true
            this.totalDemotions++
          }
          return true
        }
        return false
      },
      wasOomKilled: async (): Promise<boolean> => {
        if (cleaned || !this.availableControllers.has('memory')) return false
        try {
          const raw = await fs.readFile(path.join(currentDir, 'memory.events'), 'utf8')
          const kills = parseMemoryEventsOomKill(raw)
          if (kills > 0 && !oomCounted) {
            oomCounted = true
            this.totalOomKills++
          }
          return kills > 0
        } catch {
          return false
        }
      },
      killAll: async (): Promise<boolean> => {
        if (cleaned) return false
        return writeFileQuiet(path.join(currentDir, 'cgroup.kill'), '1\n')
      },
      cleanup: async (): Promise<void> => {
        if (cleaned) return
        cleaned = true
        try {
          await removeCgroupDir(currentDir)
        } finally {
          this.liveAllocations.delete(execId)
        }
      },
    }

    return handle
  }
}
