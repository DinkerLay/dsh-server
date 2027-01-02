import { execFile as execFileCb } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { logWarn, parseProcSelfCgroupV2Path } from '@dsh-server/cluster-core'

const execFile = promisify(execFileCb)

const SAFE_EXEC_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const CPU_PERIOD_US = 100_000

export interface ExecCgroupLimits {
  /** Per-execution CPU quota as percentage of 1 core (e.g. `100` = 1.0 core, `50` = 0.5 core). */
  cpuQuotaPct: number
  /** Linux cgroup v2 cpu.weight (`1..10000`, default `100`). */
  cpuWeight?: number
  /** Hard per-execution memory ceiling in MiB (`memory.max`, `memory.swap.max=0`, `memory.oom.group=1`). */
  memoryMaxMb: number
  /** Hard per-execution process/thread ceiling (`pids.max`). */
  pidsMax: number
}

export interface ExecCgroupHandle {
  readonly execId: string
  readonly dir: string
  readonly demoted: boolean
  /** Dynamically throttle & deprioritize a running execution (e.g. Light MLFQ demotion after 2s). */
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

/**
 * Native Linux cgroup v2 per-execution isolator (`INV-S2`).
 *
 * Inside a Docker container running on cgroup v2 (`cgroupns=private`), `/sys/fs/cgroup` is the
 * container's own cgroup root (mounted `ro` by default, remounted `rw` inside the private
 * cgroupns using `SYS_ADMIN`). Because Linux cgroup v2 forbids enabling `subtree_control` while
 * live processes sit in the root cgroup ("no internal processes" rule), `init()` migrates the
 * container's daemon PIDs (`docker-init`, `node`) into `/sys/fs/cgroup/daemon`, enables
 * `+cpu +memory +pids` on both root and `/sys/fs/cgroup/exec`, and then places EVERY `bwrap`
 * execution into its own ephemeral `/sys/fs/cgroup/exec/<execId>` leaf cgroup.
 *
 * Guarantees:
 *   - Hard per-command CPU bandwidth cap (`cpu.max`: Light `0.5C`, Heavy `1.0C`).
 *   - Hard per-command RAM + zero-swap + group-OOM kill (`memory.max`, `memory.swap.max=0`, `memory.oom.group=1`).
 *   - Soft `/daemon` RAM protection (`memory.low`) so child exec pressure never kills the runner daemon.
 *   - Hard per-command process/thread cap (`pids.max`).
 *   - Live MLFQ demotion (`cpu.weight` + `cpu.max` tighten) for light commands exceeding their fast slice.
 *   - Atomic kernel process-tree destruction (`cgroup.kill=1`) on cancel/timeout/admin kill.
 *   - Graceful no-op fallback on non-cgroup2 or unprivileged dev/CI environments.
 */
export class CgroupV2ExecManager {
  private readonly rootDir: string
  private readonly daemonDir: string
  private readonly execRootDir: string
  private readonly manageHierarchy: boolean
  private readonly daemonMemoryLowMb: number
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
    const rawLow = opts.daemonMemoryLowMb ?? Number(process.env.DSH_SANDBOX_DAEMON_MEMORY_LOW_MB ?? 256)
    this.daemonMemoryLowMb = Number.isFinite(rawLow) && rawLow >= 32 ? Math.floor(rawLow) : 256
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  get controllers(): readonly string[] {
    return [...this.availableControllers]
  }

  get stats(): { enabled: boolean; controllers: string[]; totalDemotions: number; totalOomKills: number } {
    return {
      enabled: this.enabled,
      controllers: [...this.availableControllers],
      totalDemotions: this.totalDemotions,
      totalOomKills: this.totalOomKills,
    }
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
            // Docker `--cgroupns=private` mounts `/sys/fs/cgroup` read-only by default.
            // Remounting rw inside the container's own private cgroupns (via `cap_add: [SYS_ADMIN]`)
            // unlocks subtree delegation without touching host cgroups or needing `privileged: true`.
            await execFile('mount', ['-o', 'remount,rw', '/sys/fs/cgroup'])
            remounted = true
          }
        }
        try {
          await fs.mkdir(this.daemonDir, { recursive: true })
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          // Fallback: on Linux 7.0 + Node 24, recursive mkdir on a read-only cgroup2 root
          // can surface ENOENT instead of EROFS; retry once after remounting rw.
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

        // Move all live root PIDs (docker-init, node runner, etc.) into `<root>/daemon` so the
        // Linux cgroup v2 "no internal processes" rule permits enabling subtree_control on root.
        await this.drainRootProcsToDaemon()

        // Enable controllers one by one; if a transient PID spawned at root, re-drain once and retry.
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

        // P2-2: Soft memory protection for `/daemon` so exec/* pressure does not OOM-kill the runner itself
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

      // Sweep any stale `sbx_*` directories left behind by a prior crash
      await this.sweepStaleExecDirs()

      // Verify leaf creation & controller writability with a self-cleaning probe
      const probeDir = path.join(this.execRootDir, `_probe_${process.pid}_${Date.now()}`)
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

  async sweepStaleExecDirs(activeExecIds?: ReadonlySet<string>): Promise<number> {
    let swept = 0
    try {
      const entries = await fs.readdir(this.execRootDir, { withFileTypes: true })
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        if (!ent.name.startsWith('sbx_') && !ent.name.startsWith('_probe_')) continue
        if (this.liveAllocations.has(ent.name) || (activeExecIds && activeExecIds.has(ent.name))) continue
        const full = path.join(this.execRootDir, ent.name)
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

  async allocate(execId: string, limits: ExecCgroupLimits): Promise<ExecCgroupHandle | null> {
    if (!this.enabled) return null
    if (!SAFE_EXEC_ID_RE.test(execId)) {
      throw new Error(`Invalid execId for cgroup allocation: ${execId}`)
    }
    const dir = path.join(this.execRootDir, execId)
    // R2-P1-1: Register before mkdir so concurrent stale-dir sweeps can never race allocate() or wasOomKilled()
    this.liveAllocations.add(execId)
    try {
      await fs.mkdir(dir, { recursive: true })

      if (this.availableControllers.has('cpu')) {
        await writeFileQuiet(path.join(dir, 'cpu.max'), `${formatCgroupCpuMax(limits.cpuQuotaPct)}\n`)
        await writeFileQuiet(path.join(dir, 'cpu.weight'), `${clampCgroupCpuWeight(limits.cpuWeight, 100)}\n`)
      }
      if (this.availableControllers.has('memory')) {
        const memBytes = Math.max(32, Math.floor(limits.memoryMaxMb)) * 1024 * 1024
        await writeFileQuiet(path.join(dir, 'memory.max'), `${memBytes}\n`)
        await writeFileQuiet(path.join(dir, 'memory.swap.max'), '0\n')
        await writeFileQuiet(path.join(dir, 'memory.oom.group'), '1\n')
      }
      if (this.availableControllers.has('pids')) {
        const pids = Math.max(8, Math.floor(limits.pidsMax))
        await writeFileQuiet(path.join(dir, 'pids.max'), `${pids}\n`)
      }
    } catch (err) {
      this.liveAllocations.delete(execId)
      throw err
    }

    let cleaned = false
    let isDemoted = false
    let oomCounted = false

    const handle: ExecCgroupHandle = {
      execId,
      dir,
      get demoted() {
        return isDemoted
      },
      demote: async (cpuQuotaPct: number, cpuWeight: number): Promise<boolean> => {
        if (cleaned || !this.availableControllers.has('cpu')) return false
        const okW = await writeFileQuiet(path.join(dir, 'cpu.weight'), `${clampCgroupCpuWeight(cpuWeight, 15)}\n`)
        const okM = await writeFileQuiet(path.join(dir, 'cpu.max'), `${formatCgroupCpuMax(cpuQuotaPct)}\n`)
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
          const raw = await fs.readFile(path.join(dir, 'memory.events'), 'utf8')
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
        return writeFileQuiet(path.join(dir, 'cgroup.kill'), '1\n')
      },
      cleanup: async (): Promise<void> => {
        if (cleaned) return
        cleaned = true
        try {
          await writeFileQuiet(path.join(dir, 'cgroup.kill'), '1\n')
          for (let attempt = 0; attempt < 6; attempt++) {
            try {
              await fs.rmdir(dir)
              return
            } catch (err) {
              const code = (err as NodeJS.ErrnoException | null)?.code
              if (code === 'ENOENT') return
              if (attempt < 5) {
                await writeFileQuiet(path.join(dir, 'cgroup.kill'), '1\n')
                await new Promise((r) => setTimeout(r, 25 * (attempt + 1)))
              }
            }
          }
        } finally {
          this.liveAllocations.delete(execId)
        }
      },
    }

    return handle
  }
}
