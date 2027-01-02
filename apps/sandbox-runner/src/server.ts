#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  classifySandboxExecClass,
  classifySandboxProfile,
  ClusterNodeReporter,
  getInternalSecret,
  logWarn,
  parseSandboxExecClass,
  parseSandboxProfile,
  RedisClusterBus,
  verifyServiceAuthHeaders,
  type LiveSandboxExecRecord,
  type SandboxExecClass,
  type SandboxProfile,
} from '@dsh-server/cluster-core'
import { SandboxExecutionQueue } from '@dsh-server/quota'
import { assertPathInsideRoot, isBwrapAvailable } from '@dsh-server/sandbox'
import { createPgPool, type ClusterNodeStatus } from '@dsh-server/storage-pg'
import { encodeFrame, FrameDecoder, FrameType, type SandboxStreamSpec } from './protocol.js'
import {
  CgroupV2ExecManager,
  type CgroupPoolPressure,
  type ExecCgroupHandle,
  type ExecCgroupLimits,
} from './cgroup-exec.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_BWRAP_SCRIPT = path.resolve(__dirname, '../../../packages/sandbox/scripts/bwrap-runner.sh')
const SAFE_USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

interface ActiveExecution {
  record: LiveSandboxExecRecord
  child: ChildProcess | null
  cgroup: ExecCgroupHandle | null
  socket: Duplex
  killed: boolean
  wallTimedOut: boolean
  execClass: SandboxExecClass
  mlfqDemoted: boolean
  releaseSlot: (() => void) | null
}

export interface SandboxRunnerServerOptions {
  nodeId: string
  host: string
  port: number
  advertiseUrl: string
  dshHome: string
  usersRoot: string
  sandboxProfile?: SandboxProfile
  redisUrl?: string
  databaseUrl?: string
  bwrapScript?: string
  cgroupRootDir?: string
  cgroupManageHierarchy?: boolean
  maxConcurrentGlobal?: number
  maxConcurrentPerUser?: number
  maxQueued?: number
  queueTimeoutMs?: number
  queueWaitWindowMs?: number
  execCpuQuotaPct?: number
  execMemoryMaxMb?: number
  execPidsMax?: number
  lightDemoteAfterMs?: number
  lightDemoteCpuQuotaPct?: number
  lightDemoteCpuWeight?: number
  // Unified 3-class queue & pure kernel-weight MLFQ / 3-gate admission options (INV-U1..U3)
  fastMaxConcurrentGlobal?: number
  fastMaxConcurrentPerUser?: number
  fastMaxQueued?: number
  fastQueueTimeoutMs?: number
  batchMaxConcurrentGlobal?: number
  batchMaxConcurrentPerUser?: number
  batchMaxQueued?: number
  batchQueueTimeoutMs?: number
  bgMaxConcurrentGlobal?: number
  bgMaxConcurrentPerUser?: number
  bgMaxQueued?: number
  bgQueueTimeoutMs?: number
  mlfqPatrolIntervalMs?: number
  mlfqDemoteCpuMs?: number
  mlfqDemoteCpuQuotaPct?: number
  mlfqDemoteCpuWeight?: number
  pressurePollIntervalMs?: number
  pressureMemRatio?: number
  pressurePidsRatio?: number
  pressureCpuPsi?: number
  wallTimeoutMs?: number
  bgWallTimeoutMs?: number
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(raw)
}

function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function parseFiniteNum(raw: unknown, fallback: number, min: number, max?: number): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min) return fallback
  return max !== undefined && n > max ? max : n
}

export async function startSandboxRunnerServer(opts: SandboxRunnerServerOptions) {
  getInternalSecret()
  const sandboxProfile: SandboxProfile = opts.sandboxProfile
    ? parseSandboxProfile(opts.sandboxProfile)
    : parseSandboxProfile(process.env.DSH_SANDBOX_PROFILE ?? 'heavy')
  const isUnified = sandboxProfile === 'unified'
  const bwrapScript = opts.bwrapScript ?? DEFAULT_BWRAP_SCRIPT
  const bwrapOk = isBwrapAvailable()

  const defaultGlobal = sandboxProfile === 'light' ? 16 : isUnified ? 8 : 6
  const defaultPerUser = sandboxProfile === 'light' ? 4 : 1
  const defaultQueued = sandboxProfile === 'light' ? 64 : 48
  const defaultQueueTimeout = sandboxProfile === 'light' ? 30_000 : isUnified ? 30_000 : 60_000
  const initialGlobal = opts.maxConcurrentGlobal ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_EXEC ?? defaultGlobal)
  const initialPerUser = opts.maxConcurrentPerUser ?? Number(process.env.DSH_SANDBOX_MAX_CONCURRENT_PER_USER ?? defaultPerUser)
  const initialQueued = opts.maxQueued ?? Number(process.env.DSH_SANDBOX_MAX_QUEUED ?? defaultQueued)
  const initialQueueTimeout = opts.queueTimeoutMs ?? Number(process.env.DSH_SANDBOX_QUEUE_TIMEOUT_MS ?? defaultQueueTimeout)
  const rawWaitWindow = opts.queueWaitWindowMs ?? Number(process.env.DSH_SANDBOX_QUEUE_WAIT_WINDOW_MS ?? 60_000)
  const queueWaitWindowMs = Number.isFinite(rawWaitWindow) && rawWaitWindow >= 50 ? rawWaitWindow : 60_000

  const rawExecCpuPct =
    opts.execCpuQuotaPct ??
    Number(process.env.DSH_SANDBOX_EXEC_CPU_QUOTA_PCT ?? (sandboxProfile === 'light' ? 50 : isUnified ? 200 : 100))
  const execCpuQuotaPct =
    Number.isFinite(rawExecCpuPct) && rawExecCpuPct >= 10
      ? Math.round(rawExecCpuPct)
      : sandboxProfile === 'light'
        ? 50
        : isUnified
          ? 200
          : 100
  const rawExecMemMb =
    opts.execMemoryMaxMb ?? Number(process.env.DSH_SANDBOX_MAX_MEMORY_MB ?? (sandboxProfile === 'light' ? 512 : 1024))
  const execMemoryMaxMb = Number.isFinite(rawExecMemMb) && rawExecMemMb >= 64 ? Math.round(rawExecMemMb) : sandboxProfile === 'light' ? 512 : 1024
  const rawExecPids =
    opts.execPidsMax ?? Number(process.env.DSH_SANDBOX_MAX_PROCS ?? (sandboxProfile === 'light' ? 32 : 64))
  const execPidsMax = Number.isFinite(rawExecPids) && rawExecPids >= 8 ? Math.round(rawExecPids) : sandboxProfile === 'light' ? 32 : 64

  const rawLightDemoteMs =
    opts.lightDemoteAfterMs ?? Number(process.env.DSH_SANDBOX_LIGHT_DEMOTE_MS ?? (sandboxProfile === 'light' ? 2_000 : 0))
  const lightDemoteAfterMs = Number.isFinite(rawLightDemoteMs) && rawLightDemoteMs > 0 ? Math.round(rawLightDemoteMs) : 0
  const rawLightDemoteCpuPct =
    opts.lightDemoteCpuQuotaPct ?? Number(process.env.DSH_SANDBOX_LIGHT_DEMOTE_CPU_QUOTA_PCT ?? 25)
  const lightDemoteCpuQuotaPct = Number.isFinite(rawLightDemoteCpuPct) && rawLightDemoteCpuPct >= 10 ? Math.round(rawLightDemoteCpuPct) : 25
  const rawLightDemoteWeight =
    opts.lightDemoteCpuWeight ?? Number(process.env.DSH_SANDBOX_LIGHT_DEMOTE_CPU_WEIGHT ?? 15)
  const lightDemoteCpuWeight = Number.isFinite(rawLightDemoteWeight) && rawLightDemoteWeight >= 1 ? Math.round(rawLightDemoteWeight) : 15

  // Unified 3-class queue & pure kernel-weight MLFQ / 3-gate parameters (INV-U1..U3)
  const fastGlobal = Math.floor(
    parseFiniteNum(opts.fastMaxConcurrentGlobal ?? process.env.DSH_SANDBOX_FAST_MAX_CONCURRENT_EXEC, 32, 1, 128),
  )
  const fastPerUser = Math.floor(
    parseFiniteNum(opts.fastMaxConcurrentPerUser ?? process.env.DSH_SANDBOX_FAST_MAX_CONCURRENT_PER_USER, 4, 1, 64),
  )
  const fastQueued = Math.floor(
    parseFiniteNum(opts.fastMaxQueued ?? process.env.DSH_SANDBOX_FAST_MAX_QUEUED, 32, 0, 256),
  )
  const fastQueueTimeoutMs = Math.floor(
    parseFiniteNum(opts.fastQueueTimeoutMs ?? process.env.DSH_SANDBOX_FAST_QUEUE_TIMEOUT_MS, 15_000, 100, 120_000),
  )

  const batchGlobal = Math.floor(
    parseFiniteNum(opts.batchMaxConcurrentGlobal ?? process.env.DSH_SANDBOX_BATCH_MAX_CONCURRENT_EXEC ?? initialGlobal, 8, 1, 64),
  )
  const batchPerUser = Math.floor(
    parseFiniteNum(opts.batchMaxConcurrentPerUser ?? process.env.DSH_SANDBOX_BATCH_MAX_CONCURRENT_PER_USER ?? initialPerUser, 1, 1, 32),
  )
  const batchQueued = Math.floor(
    parseFiniteNum(opts.batchMaxQueued ?? process.env.DSH_SANDBOX_BATCH_MAX_QUEUED ?? initialQueued, 48, 0, 256),
  )
  const batchQueueTimeoutMs = Math.floor(
    parseFiniteNum(opts.batchQueueTimeoutMs ?? process.env.DSH_SANDBOX_BATCH_QUEUE_TIMEOUT_MS ?? initialQueueTimeout, 30_000, 100, 180_000),
  )

  const bgGlobal = Math.floor(
    parseFiniteNum(opts.bgMaxConcurrentGlobal ?? process.env.DSH_SANDBOX_BG_MAX_CONCURRENT_EXEC, 16, 1, 64),
  )
  const bgPerUser = Math.floor(
    parseFiniteNum(opts.bgMaxConcurrentPerUser ?? process.env.DSH_SANDBOX_BG_MAX_CONCURRENT_PER_USER, 2, 1, 32),
  )
  const bgQueued = Math.floor(
    parseFiniteNum(opts.bgMaxQueued ?? process.env.DSH_SANDBOX_BG_MAX_QUEUED, 16, 0, 128),
  )
  const bgQueueTimeoutMs = Math.floor(
    parseFiniteNum(opts.bgQueueTimeoutMs ?? process.env.DSH_SANDBOX_BG_QUEUE_TIMEOUT_MS, 15_000, 100, 120_000),
  )

  const mlfqPatrolIntervalMs = Math.floor(
    parseFiniteNum(opts.mlfqPatrolIntervalMs ?? process.env.DSH_SANDBOX_MLFQ_PATROL_MS, 250, 20, 5_000),
  )
  const mlfqDemoteCpuMs = Math.floor(
    parseFiniteNum(opts.mlfqDemoteCpuMs ?? process.env.DSH_SANDBOX_MLFQ_DEMOTE_CPU_MS, 500, 0, 60_000),
  )
  const mlfqDemoteCpuQuotaPct = Math.floor(
    parseFiniteNum(opts.mlfqDemoteCpuQuotaPct ?? process.env.DSH_SANDBOX_MLFQ_DEMOTE_CPU_QUOTA_PCT, 100, 10, 400),
  )
  const mlfqDemoteCpuWeight = Math.floor(
    parseFiniteNum(opts.mlfqDemoteCpuWeight ?? process.env.DSH_SANDBOX_MLFQ_DEMOTE_CPU_WEIGHT, 10, 1, 1000),
  )

  const pressurePollIntervalMs = Math.floor(
    parseFiniteNum(opts.pressurePollIntervalMs ?? process.env.DSH_SANDBOX_PRESSURE_POLL_MS, 500, 20, 10_000),
  )
  const pressureMemRatio = parseFiniteNum(opts.pressureMemRatio ?? process.env.DSH_SANDBOX_PRESSURE_MEM_RATIO, 0.85, 0.5, 0.99)
  const pressurePidsRatio = parseFiniteNum(opts.pressurePidsRatio ?? process.env.DSH_SANDBOX_PRESSURE_PIDS_RATIO, 0.80, 0.4, 0.99)
  const pressureCpuPsi = parseFiniteNum(opts.pressureCpuPsi ?? process.env.DSH_SANDBOX_PRESSURE_CPU_PSI, 60, 5, 100)

  const defaultWallTimeoutMs = isUnified ? 120_000 : 0
  const rawWallTimeout = opts.wallTimeoutMs ?? Number(process.env.DSH_SANDBOX_WALL_TIMEOUT_MS ?? defaultWallTimeoutMs)
  const wallTimeoutMs = Number.isFinite(rawWallTimeout) && rawWallTimeout > 0 ? Math.floor(rawWallTimeout) : 0
  const rawBgWallTimeout = opts.bgWallTimeoutMs ?? Number(process.env.DSH_SANDBOX_BG_WALL_TIMEOUT_MS ?? (isUnified ? 300_000 : 0))
  const bgWallTimeoutMs = Number.isFinite(rawBgWallTimeout) && rawBgWallTimeout > 0 ? Math.floor(rawBgWallTimeout) : wallTimeoutMs

  const leafLimitsForClass = (cls: SandboxExecClass): ExecCgroupLimits => {
    if (!isUnified) {
      return {
        cpuQuotaPct: execCpuQuotaPct,
        cpuWeight: 100,
        memoryMaxMb: execMemoryMaxMb,
        pidsMax: execPidsMax,
      }
    }
    if (cls === 'background') {
      return {
        slice: 'background',
        cpuQuotaPct: 50,
        cpuWeight: 100,
        memoryHighMb: 384,
        memoryMaxMb: 512,
        pidsMax: 32,
      }
    }
    return {
      slice: cls,
      cpuQuotaPct: execCpuQuotaPct, // default 200% burst
      // Fresh `fast` leaves start at weight=1000 so demoting long CPU burners in-place to weight=10
      // yields a 100:1 Linux CFS priority ratio (1-4ms kernel preemption, auto-reclaim when idle).
      cpuWeight: cls === 'fast' ? 1000 : 100,
      memoryHighMb: Math.max(24, Math.floor(execMemoryMaxMb * 0.875)),
      memoryMaxMb: execMemoryMaxMb,
      pidsMax: execPidsMax,
    }
  }

  const cgroupMgr = new CgroupV2ExecManager({
    rootDir: opts.cgroupRootDir,
    manageHierarchy: opts.cgroupManageHierarchy,
    tieredSlices: isUnified,
  })
  const cgroupEnabled = await cgroupMgr.init()
  console.log(
    `[sandbox-runner] ${opts.nodeId} profile=${sandboxProfile} cgroup v2 per-exec isolation: enabled=${cgroupEnabled} tiered=${cgroupMgr.isTiered} controllers=[${cgroupMgr.controllers.join(',')}] limits(cpu=${execCpuQuotaPct}% mem=${execMemoryMaxMb}M pids=${execPidsMax}${isUnified ? ` fast=${fastGlobal} batch=${batchGlobal} bg=${bgGlobal} mlfq=${mlfqDemoteCpuMs}ms->${mlfqDemoteCpuQuotaPct}%/w${mlfqDemoteCpuWeight}` : lightDemoteAfterMs > 0 ? ` lightDemote=${lightDemoteAfterMs}ms->${lightDemoteCpuQuotaPct}%/w${lightDemoteCpuWeight}` : ''})`,
  )

  const pool = opts.databaseUrl ? createPgPool({ connectionString: opts.databaseUrl, max: 6 }) : null
  const bus = opts.redisUrl ? new RedisClusterBus(opts.redisUrl) : null

  let nodeStatus: ClusterNodeStatus = 'online'
  let totalCompleted = 0
  let totalExitedNonZero = 0
  /** Genuine execution/container/bwrap/OOM failures strictly excluding queue timeouts & 429 rejections (INV-S4). */
  let totalExecInfraFailed = 0
  let wallTimeoutKills = 0
  let mlfqDemotions = 0
  let rejectedPressure = 0
  let lastPoolPressure: CgroupPoolPressure = await cgroupMgr.readPoolPressure()

  const active = new Map<string, ActiveExecution>()
  const recent: LiveSandboxExecRecord[] = []

  // Legacy single queue (used for `light`/`heavy` profiles)
  const legacyQueue = new SandboxExecutionQueue({
    maxConcurrentGlobal: initialGlobal,
    maxConcurrentPerUser: initialPerUser,
    maxQueuedGlobal: initialQueued,
    queueTimeoutMs: Number.isFinite(initialQueueTimeout) && initialQueueTimeout >= 100 ? initialQueueTimeout : defaultQueueTimeout,
  })

  // Unified 3-class independent Per-User RR queues (INV-U3)
  const classQueues: Record<SandboxExecClass, SandboxExecutionQueue> = {
    fast: new SandboxExecutionQueue({
      maxConcurrentGlobal: fastGlobal,
      maxConcurrentPerUser: fastPerUser,
      maxQueuedGlobal: fastQueued,
      queueTimeoutMs: fastQueueTimeoutMs,
    }),
    batch: new SandboxExecutionQueue({
      maxConcurrentGlobal: batchGlobal,
      maxConcurrentPerUser: batchPerUser,
      maxQueuedGlobal: batchQueued,
      queueTimeoutMs: batchQueueTimeoutMs,
    }),
    background: new SandboxExecutionQueue({
      maxConcurrentGlobal: bgGlobal,
      maxConcurrentPerUser: bgPerUser,
      maxQueuedGlobal: bgQueued,
      queueTimeoutMs: bgQueueTimeoutMs,
    }),
  }

  const primaryQueue = isUnified ? classQueues.batch : legacyQueue
  const queueForClass = (cls: SandboxExecClass): SandboxExecutionQueue => (isUnified ? classQueues[cls] : legacyQueue)

  const waitSamplesByClass: Record<SandboxExecClass, Array<{ ts: number; waitMs: number }>> = {
    fast: [],
    batch: [],
    background: [],
  }
  const legacyWaitSamples: Array<{ ts: number; waitMs: number }> = []

  const pruneSamples = (arr: Array<{ ts: number; waitMs: number }>, now = Date.now()): void => {
    const cutoff = now - queueWaitWindowMs
    while (arr.length > 0 && arr[0]!.ts < cutoff) {
      arr.shift()
    }
  }

  const recordQueueWait = (waitMs: number, cls: SandboxExecClass): void => {
    const now = Date.now()
    const target = isUnified ? waitSamplesByClass[cls] : legacyWaitSamples
    pruneSamples(target, now)
    target.push({ ts: now, waitMs: Math.max(0, Math.round(waitMs)) })
    if (target.length > 100) target.shift()
  }

  const calcP95 = (arr: Array<{ ts: number; waitMs: number }>): number => {
    pruneSamples(arr)
    if (arr.length === 0) return 0
    const sorted = arr.map((s) => s.waitMs).sort((a, b) => a - b)
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
    return sorted[idx] ?? 0
  }

  const getClassWaitP95Ms = (cls: SandboxExecClass): number =>
    isUnified ? calcP95(waitSamplesByClass[cls]) : calcP95(legacyWaitSamples)

  const getQueueWaitP95Ms = (): number => {
    if (!isUnified) return calcP95(legacyWaitSamples)
    return Math.max(
      calcP95(waitSamplesByClass.fast),
      calcP95(waitSamplesByClass.batch),
      calcP95(waitSamplesByClass.background),
    )
  }

  const computeRetryAfterMs = (cls?: SandboxExecClass): number => {
    const w95 = cls && isUnified ? getClassWaitP95Ms(cls) : getQueueWaitP95Ms()
    const q = cls ? queueForClass(cls) : primaryQueue
    const qDepth = q.getSnapshot().queued
    if (w95 >= 15_000 || (qDepth >= 32 && w95 >= 5_000)) return 5_000
    if (w95 >= 8_000 || (qDepth >= 16 && w95 >= 2_000)) return 3_500
    if (w95 >= 2_500 || qDepth >= 16) return 2_500
    if (w95 >= 500 || qDepth >= 4) return 1_200
    return 600
  }

  const buildAggregatedQueueView = () => {
    if (!isUnified) {
      const qSnap = legacyQueue.getSnapshot()
      return {
        running: qSnap.running,
        queued: qSnap.queued,
        queuedUsers: qSnap.queuedUsers,
        activeUsers: Object.keys(qSnap.perUserRunning).length,
        totalAdmitted: qSnap.totalAdmitted,
        totalQueued: qSnap.totalQueued,
        totalTimedOut: qSnap.totalTimedOut,
        totalRejectedFull: qSnap.totalRejectedFull,
        limits: qSnap.limits,
        execClasses: undefined,
      }
    }
    const fSnap = classQueues.fast.getSnapshot()
    const bSnap = classQueues.batch.getSnapshot()
    const gSnap = classQueues.background.getSnapshot()
    const uniqueUsers = new Set<string>([
      ...Object.keys(fSnap.perUserRunning),
      ...Object.keys(bSnap.perUserRunning),
      ...Object.keys(gSnap.perUserRunning),
    ])
    return {
      running: fSnap.running + bSnap.running + gSnap.running,
      queued: fSnap.queued + bSnap.queued + gSnap.queued,
      queuedUsers: fSnap.queuedUsers + bSnap.queuedUsers + gSnap.queuedUsers,
      activeUsers: uniqueUsers.size,
      totalAdmitted: fSnap.totalAdmitted + bSnap.totalAdmitted + gSnap.totalAdmitted,
      totalQueued: fSnap.totalQueued + bSnap.totalQueued + gSnap.totalQueued,
      totalTimedOut: fSnap.totalTimedOut + bSnap.totalTimedOut + gSnap.totalTimedOut,
      totalRejectedFull: fSnap.totalRejectedFull + bSnap.totalRejectedFull + gSnap.totalRejectedFull,
      limits: bSnap.limits,
      execClasses: {
        fast: {
          running: fSnap.running,
          capacity: fSnap.limits.maxConcurrentGlobal,
          queued: fSnap.queued,
          maxQueued: fSnap.limits.maxQueuedGlobal,
          queueWaitP95Ms: getClassWaitP95Ms('fast'),
          totalAdmitted: fSnap.totalAdmitted,
          totalTimedOut: fSnap.totalTimedOut,
          totalRejectedFull: fSnap.totalRejectedFull,
        },
        batch: {
          running: bSnap.running,
          capacity: bSnap.limits.maxConcurrentGlobal,
          queued: bSnap.queued,
          maxQueued: bSnap.limits.maxQueuedGlobal,
          queueWaitP95Ms: getClassWaitP95Ms('batch'),
          totalAdmitted: bSnap.totalAdmitted,
          totalTimedOut: bSnap.totalTimedOut,
          totalRejectedFull: bSnap.totalRejectedFull,
        },
        background: {
          running: gSnap.running,
          capacity: gSnap.limits.maxConcurrentGlobal,
          queued: gSnap.queued,
          maxQueued: gSnap.limits.maxQueuedGlobal,
          queueWaitP95Ms: getClassWaitP95Ms('background'),
          totalAdmitted: gSnap.totalAdmitted,
          totalTimedOut: gSnap.totalTimedOut,
          totalRejectedFull: gSnap.totalRejectedFull,
        },
      },
    }
  }

  const applyDynamicLimits = (patch: {
    maxConcurrentGlobal?: number
    maxConcurrentPerUser?: number
    reason?: string
  }) => {
    const updated = primaryQueue.updateLimits({
      maxConcurrentGlobal: patch.maxConcurrentGlobal,
      maxConcurrentPerUser: patch.maxConcurrentPerUser,
    })
    console.log(
      `[sandbox-runner] ${opts.nodeId} updated ${isUnified ? 'batch ' : ''}limits -> global=${updated.maxConcurrentGlobal} perUser=${updated.maxConcurrentPerUser} (reason=${patch.reason ?? 'unspecified'})`,
    )
    void reporter
      .pushHeartbeat()
      .catch((err) => logWarn('sandbox-runner', 'pushHeartbeat failed after updateLimits', err))
    return updated
  }

  const recordRecent = (rec: LiveSandboxExecRecord) => {
    recent.unshift({ ...rec })
    if (recent.length > 200) recent.length = 200
  }

  const syncExecToRedis = (rec: LiveSandboxExecRecord, ttlSec = 180) => {
    if (!bus) return
    void bus
      .upsertSandboxExec(rec, ttlSec)
      .catch((err) => logWarn('sandbox-runner', `upsertSandboxExec failed for ${rec.execId}`, err))
  }

  const safeWrite = (sock: Duplex, buf: Buffer): void => {
    if (!sock.destroyed && !sock.writableEnded && sock.writable) {
      try {
        sock.write(buf)
      } catch {
        // ignore closed socket
      }
    }
  }

  const safeEnd = (sock: Duplex): void => {
    if (!sock.destroyed && !sock.writableEnded) {
      try {
        sock.end()
      } catch {
        // ignore closed socket
      }
    }
  }

  const killExecution = (execId: string): boolean => {
    const entry = active.get(execId)
    if (!entry) return false
    entry.killed = true
    entry.record.status = 'killed'
    entry.record.updatedAt = new Date().toISOString()
    entry.record.durationMs = Date.now() - new Date(entry.record.startedAt).getTime()
    syncExecToRedis(entry.record, 60)
    safeWrite(entry.socket, encodeFrame(FrameType.ERROR, 'Terminated by cluster administrator'))
    safeWrite(entry.socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: 137, signal: 'SIGKILL' })))
    safeEnd(entry.socket)
    if (entry.cgroup) {
      void entry.cgroup.killAll()
    }
    if (entry.child && entry.child.pid) {
      try {
        process.kill(-entry.child.pid, 'SIGKILL')
      } catch {
        try {
          entry.child.kill('SIGKILL')
        } catch {
          // already exited
        }
      }
    }
    return true
  }

  // Support large confined bash scripts / heredocs (e.g. 20–100 KB EvalPlus / pytest payloads)
  // serialized inside `x-dsh-sandbox-spec` without triggering Node's 16 KB default HTTP 431 limit.
  const server = http.createServer({ maxHeaderSize: 512 * 1024 }, (req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')

        if (url.pathname === '/health' && req.method === 'GET') {
          const qSnap = buildAggregatedQueueView()
          sendJson(res, 200, {
            ok: true,
            nodeId: opts.nodeId,
            nodeRole: 'sandbox',
            sandboxProfile,
            status: nodeStatus,
            bwrapAvailable: bwrapOk,
            cgroupV2: cgroupMgr.stats,
            execLimits: { cpuQuotaPct: execCpuQuotaPct, memoryMaxMb: execMemoryMaxMb, pidsMax: execPidsMax },
            running: qSnap.running,
            queued: qSnap.queued,
            queuedUsers: qSnap.queuedUsers,
            totalAdmitted: qSnap.totalAdmitted,
            totalQueued: qSnap.totalQueued,
            totalTimedOut: qSnap.totalTimedOut,
            totalRejectedFull: qSnap.totalRejectedFull,
            totalCompleted,
            totalExitedNonZero,
            totalExecInfraFailed,
            totalInfraFailed: totalExecInfraFailed + qSnap.totalTimedOut,
            wallTimeoutKills,
            queueWaitP95Ms: getQueueWaitP95Ms(),
            limits: qSnap.limits,
            ...(qSnap.execClasses ? { execClasses: qSnap.execClasses } : {}),
            mlfq: {
              demotions: mlfqDemotions,
              demoteCpuMs: mlfqDemoteCpuMs,
              demoteCpuQuotaPct: mlfqDemoteCpuQuotaPct,
              demoteCpuWeight: mlfqDemoteCpuWeight,
            },
            poolPressure: {
              ...lastPoolPressure,
              rejectedPressure,
            },
            uptimeSec: Math.round(process.uptime()),
          })
          return
        }

        if (!verifyServiceAuthHeaders(req.headers)) {
          sendJson(res, 401, { error: 'Unauthorized internal sandbox request' })
          return
        }

        if (url.pathname === '/internal/sandboxes' && req.method === 'GET') {
          const qSnap = buildAggregatedQueueView()
          sendJson(res, 200, {
            nodeId: opts.nodeId,
            sandboxProfile,
            status: nodeStatus,
            cgroupV2: cgroupMgr.stats,
            running: [...active.values()].map((a) => a.record),
            recent: recent.slice(0, 40),
            queued: qSnap.queued,
            queuedUsers: qSnap.queuedUsers,
            totalTimedOut: qSnap.totalTimedOut,
            totalRejectedFull: qSnap.totalRejectedFull,
            totalCompleted,
            totalExitedNonZero,
            totalExecInfraFailed,
            totalInfraFailed: totalExecInfraFailed + qSnap.totalTimedOut,
            wallTimeoutKills,
            queueWaitP95Ms: getQueueWaitP95Ms(),
            limits: qSnap.limits,
            ...(qSnap.execClasses ? { execClasses: qSnap.execClasses } : {}),
            mlfq: {
              demotions: mlfqDemotions,
              demoteCpuMs: mlfqDemoteCpuMs,
              demoteCpuQuotaPct: mlfqDemoteCpuQuotaPct,
              demoteCpuWeight: mlfqDemoteCpuWeight,
            },
            poolPressure: {
              ...lastPoolPressure,
              rejectedPressure,
            },
          })
          return
        }

        if (url.pathname === '/internal/limits' && req.method === 'POST') {
          const body = await readJsonBody<{
            maxConcurrentGlobal?: unknown
            maxConcurrentPerUser?: unknown
            reason?: string
          }>(req)
          const hasGlobal = body.maxConcurrentGlobal !== undefined
          const hasPerUser = body.maxConcurrentPerUser !== undefined
          if (!hasGlobal && !hasPerUser) {
            sendJson(res, 400, { error: 'At least one of maxConcurrentGlobal or maxConcurrentPerUser is required' })
            return
          }
          let nextGlobal: number | undefined
          let nextPerUser: number | undefined
          if (hasGlobal) {
            const g = Number(body.maxConcurrentGlobal)
            if (body.maxConcurrentGlobal === null || body.maxConcurrentGlobal === '' || !Number.isInteger(g) || g < 1 || g > 64) {
              sendJson(res, 400, { error: 'maxConcurrentGlobal must be an integer between 1 and 64' })
              return
            }
            nextGlobal = g
          }
          if (hasPerUser) {
            const p = Number(body.maxConcurrentPerUser)
            if (body.maxConcurrentPerUser === null || body.maxConcurrentPerUser === '' || !Number.isInteger(p) || p < 1 || p > 32) {
              sendJson(res, 400, { error: 'maxConcurrentPerUser must be an integer between 1 and 32' })
              return
            }
            nextPerUser = p
          }
          const updated = applyDynamicLimits({
            maxConcurrentGlobal: nextGlobal,
            maxConcurrentPerUser: nextPerUser,
            reason: body.reason,
          })
          sendJson(res, 200, { ok: true, nodeId: opts.nodeId, limits: updated })
          return
        }

        const killMatch = /^\/internal\/sandboxes\/([^/]+)\/kill$/.exec(url.pathname)
        if (killMatch && req.method === 'POST') {
          const execId = decodeURIComponent(killMatch[1]!)
          const ok = killExecution(execId)
          sendJson(res, ok ? 200 : 404, { ok, execId })
          return
        }

        if (url.pathname === '/internal/drain' && req.method === 'POST') {
          nodeStatus = 'draining'
          void reporter.pushHeartbeat()
          sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
          return
        }

        if (url.pathname === '/internal/resume' && req.method === 'POST') {
          nodeStatus = 'online'
          void reporter.pushHeartbeat()
          sendJson(res, 200, { ok: true, nodeId: opts.nodeId, status: nodeStatus })
          return
        }

        sendJson(res, 404, { error: 'Not found' })
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
        }
      }
    })()
  })

  const openUpgradeSockets = new Set<Duplex>()

  server.on('upgrade', (req, socket, head) => {
    openUpgradeSockets.add(socket)
    socket.once('close', () => {
      openUpgradeSockets.delete(socket)
    })
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/internal/sandbox/stream') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    if (!verifyServiceAuthHeaders(req.headers)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (nodeStatus === 'draining') {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: draining\r\nConnection: close\r\n\r\n',
      )
      return
    }

    const rawSpec = req.headers['x-dsh-sandbox-spec']
    if (typeof rawSpec !== 'string' || !rawSpec) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    let spec: SandboxStreamSpec
    try {
      spec = JSON.parse(Buffer.from(rawSpec, 'base64').toString('utf8')) as SandboxStreamSpec
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    if (
      !spec ||
      typeof spec !== 'object' ||
      Array.isArray(spec) ||
      typeof spec.userId !== 'string' ||
      !SAFE_USER_ID_RE.test(spec.userId) ||
      !Array.isArray(spec.argv) ||
      spec.argv.length === 0 ||
      !spec.argv.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
    ) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    // Defense-in-depth (INV-2 + P2-1): a legacy `light` sandbox MUST NEVER execute a `heavy` command,
    // even if a caller omitted `spec.profile` or sent `spec.profile='unified'`.
    const effectiveProfile =
      spec.profile && spec.profile !== 'unified'
        ? spec.profile
        : classifySandboxProfile(spec.argv, { mode: spec.mode })
    if (effectiveProfile === 'heavy' && sandboxProfile === 'light') {
      socket.end(
        'HTTP/1.1 409 Conflict\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: profile-mismatch\r\nConnection: close\r\n\r\n',
      )
      return
    }

    const initialExecClass: SandboxExecClass = isUnified
      ? spec.execClass
        ? parseSandboxExecClass(spec.execClass)
        : classifySandboxExecClass(spec.argv, { mode: spec.mode })
      : sandboxProfile === 'light'
        ? 'fast'
        : 'batch'
    const targetQueue = queueForClass(initialExecClass)

    // Three-Gate Pre-Upgrade Watermark (INV-U3):
    // Gate 2 (memory >= 85%, pids >= 80%) protects container from OOM/EAGAIN across all classes;
    // Gate 3 (CPU PSI >= 60) applies backpressure to `batch`/`background` ONLY — NEVER blocks `fast`!
    if (isUnified && cgroupEnabled) {
      let pressureReason: 'memory-pressure' | 'pids-pressure' | 'cpu-psi-pressure' | null = null
      if (lastPoolPressure.memRatio >= pressureMemRatio) {
        pressureReason = 'memory-pressure'
      } else if (lastPoolPressure.pidsRatio >= pressurePidsRatio) {
        pressureReason = 'pids-pressure'
      } else if (initialExecClass !== 'fast' && lastPoolPressure.cpuPsiSomeAvg10 >= pressureCpuPsi) {
        pressureReason = 'cpu-psi-pressure'
      }
      if (pressureReason) {
        rejectedPressure++
        const retryAfterMs = Math.max(2_500, computeRetryAfterMs(initialExecClass))
        const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
        socket.end(
          `HTTP/1.1 429 Too Many Requests\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: ${pressureReason}\r\nRetry-After: ${retryAfterSec}\r\nX-Dsh-Retry-After-Ms: ${retryAfterMs}\r\nConnection: close\r\n\r\n`,
        )
        return
      }
    }

    // Pre-upgrade fast work-stealing spillover & backpressure (INV-3 + INV-U3):
    // Reject BEFORE HTTP 101 so multi-endpoint proxies hop to an idle peer in <1ms!
    const overflowProbe = req.headers['x-dsh-overflow-probe'] === '1'
    if (overflowProbe && !targetQueue.canStart(spec.userId, false)) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: busy\r\nConnection: close\r\n\r\n',
      )
      return
    }
    if (!targetQueue.canStart(spec.userId, false) && !targetQueue.canEnqueue()) {
      targetQueue.recordRejectedFull()
      const retryAfterMs = computeRetryAfterMs(initialExecClass)
      const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
      socket.end(
        `HTTP/1.1 429 Too Many Requests\r\nX-Dsh-Retryable: 1\r\nX-Dsh-Queue-Reason: full\r\nRetry-After: ${retryAfterSec}\r\nX-Dsh-Retry-After-Ms: ${retryAfterMs}\r\nConnection: close\r\n\r\n`,
      )
      return
    }

    // Complete raw binary tunnel handshake
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: dsh-sandbox\r\nConnection: Upgrade\r\n\r\n',
    )

    const execId = `sbx_${crypto.randomBytes(8).toString('hex')}`
    const startedAt = new Date().toISOString()
    const commandPreview = spec.argv.join(' ').slice(0, 240)
    const usersRootCanon = path.resolve(opts.usersRoot)
    const expectedUserWs = path.resolve(usersRootCanon, spec.userId, 'workspace')

    const record: LiveSandboxExecRecord = {
      execId,
      sandboxNodeId: opts.nodeId,
      sandboxEndpoint: opts.advertiseUrl,
      sandboxProfile,
      ...(isUnified ? { execClass: initialExecClass } : {}),
      userId: spec.userId,
      username: spec.username,
      sessionId: spec.sessionId,
      cwd: expectedUserWs,
      mode: spec.mode === 'workspace-write' ? 'workspace-write' : 'read-only',
      command: commandPreview,
      status: 'queued',
      startedAt,
      updatedAt: startedAt,
    }
    syncExecToRedis(record, 180)

    // Bind flowing data + end/close/error listeners BEFORE entering the concurrency queue!
    // In Node.js, a paused socket never reads TCP FIN from the kernel, so flowing mode is
    // required to detect disconnects while queued and prevent zombie `bwrap` executions.
    const abortCtrl = new AbortController()
    let clientClosed = socket.destroyed || socket.readableEnded
    let spawnedChild: ChildProcess | null = null
    let execCgroup: ExecCgroupHandle | null = null
    let frameDispatcher: ((chunk: Buffer) => void) | null = null
    const earlyChunks: Buffer[] = head.length > 0 ? [Buffer.from(head)] : []
    let earlyBytes = head.length
    const MAX_EARLY_BYTES = 1024 * 1024

    let killEscalationTimer: NodeJS.Timeout | null = null
    const clearKillEscalation = () => {
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer)
        killEscalationTimer = null
      }
    }
    const terminateChild = () => {
      if (spawnedChild && spawnedChild.exitCode === null && spawnedChild.signalCode === null && spawnedChild.pid) {
        const pid = spawnedChild.pid
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          try {
            spawnedChild.kill('SIGTERM')
          } catch {
            // already exited
          }
        }
        // Escalate to SIGKILL + atomic cgroup.kill after 3s if child traps/ignores SIGTERM (P1-5 + INV-S2)
        if (!killEscalationTimer) {
          killEscalationTimer = setTimeout(() => {
            killEscalationTimer = null
            if (execCgroup) {
              void execCgroup.killAll()
            }
            if (spawnedChild && spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
              try {
                process.kill(-pid, 'SIGKILL')
              } catch {
                try {
                  spawnedChild.kill('SIGKILL')
                } catch {
                  // already exited
                }
              }
            }
          }, 3_000)
          killEscalationTimer.unref()
        }
      } else if (execCgroup) {
        void execCgroup.killAll()
      }
    }
    const onSocketClosed = () => {
      if (clientClosed) return
      clientClosed = true
      abortCtrl.abort()
      const liveEntry = active.get(execId)
      if (liveEntry) {
        liveEntry.killed = true
        if (!liveEntry.wallTimedOut) {
          liveEntry.record.status = 'killed'
        }
        if (liveEntry.cgroup) {
          void liveEntry.cgroup.killAll()
        }
      }
      terminateChild()
    }
    socket.once('end', onSocketClosed)
    socket.once('close', onSocketClosed)
    socket.once('error', onSocketClosed)
    socket.on('data', (chunk: Buffer) => {
      if (frameDispatcher) {
        frameDispatcher(chunk)
      } else if (!clientClosed && earlyBytes + chunk.length <= MAX_EARLY_BYTES) {
        earlyChunks.push(chunk)
        earlyBytes += chunk.length
      }
    })
    if (clientClosed) abortCtrl.abort()

    void (async () => {
      let releaseSlot: (() => void) | null = null
      const enqueuedAt = Date.now()
      try {
        releaseSlot = await targetQueue.acquire(spec.userId, false, abortCtrl.signal)
        recordQueueWait(Date.now() - enqueuedAt, initialExecClass)
      } catch (err) {
        recordQueueWait(Date.now() - enqueuedAt, initialExecClass)
        const errCode = (err as { code?: string } | null)?.code
        const isClientAbort = clientClosed || abortCtrl.signal.aborted || errCode === 'SANDBOX_QUEUE_ABORTED'
        const isQueueBackpressure = errCode === 'SANDBOX_QUEUE_TIMEOUT' || errCode === 'SANDBOX_QUEUE_FULL'
        record.status = isClientAbort ? 'killed' : 'failed'
        record.exitCode = isClientAbort ? 130 : 126
        record.errorMessage = err instanceof Error ? err.message : String(err)
        if (!isClientAbort && !isQueueBackpressure) totalExecInfraFailed++
        record.updatedAt = new Date().toISOString()
        syncExecToRedis(record, 60)
        recordRecent(record)
        safeWrite(socket, encodeFrame(FrameType.ERROR, record.errorMessage))
        safeWrite(socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: record.exitCode, signal: null })))
        safeEnd(socket)
        return
      }

      let lightDemoteTimer: NodeJS.Timeout | null = null
      const clearLightDemote = () => {
        if (lightDemoteTimer) {
          clearTimeout(lightDemoteTimer)
          lightDemoteTimer = null
        }
      }
      let wallTimer: NodeJS.Timeout | null = null
      const clearWallTimer = () => {
        if (wallTimer) {
          clearTimeout(wallTimer)
          wallTimer = null
        }
      }

      try {
        if (clientClosed || socket.destroyed || socket.readableEnded) {
          releaseSlot()
          releaseSlot = null
          record.status = 'killed'
          record.exitCode = 130
          record.updatedAt = new Date().toISOString()
          syncExecToRedis(record, 60)
          recordRecent(record)
          return
        }

        // Ensure per-user workspace directory exists and strictly jail cwd (symlink-safe) inside it
        await fs.mkdir(expectedUserWs, { recursive: true, mode: 0o750 })

        if (clientClosed || socket.destroyed || socket.readableEnded) {
          releaseSlot()
          releaseSlot = null
          record.status = 'killed'
          record.exitCode = 130
          record.updatedAt = new Date().toISOString()
          syncExecToRedis(record, 60)
          recordRecent(record)
          return
        }

        // Allocate ephemeral per-execution Linux cgroup v2 leaf (INV-S2 & INV-U1)
        const allocLimits = leafLimitsForClass(initialExecClass)
        execCgroup = await cgroupMgr.allocate(execId, allocLimits)

        // P1-7: Client may have disconnected while awaiting cgroup creation -> cleanup cleanly without spawning bwrap
        if (clientClosed || socket.destroyed || socket.readableEnded) {
          if (execCgroup) {
            await execCgroup.cleanup()
            execCgroup = null
          }
          releaseSlot()
          releaseSlot = null
          record.status = 'killed'
          record.exitCode = 130
          record.updatedAt = new Date().toISOString()
          syncExecToRedis(record, 60)
          recordRecent(record)
          return
        }

        let headerCwd = ''
        const rawCwdB64 = req.headers['x-dsh-sandbox-cwd-b64']
        if (typeof rawCwdB64 === 'string' && rawCwdB64.trim()) {
          try {
            headerCwd = Buffer.from(rawCwdB64.trim(), 'base64').toString('utf8')
          } catch {
            headerCwd = ''
          }
        } else if (typeof req.headers['x-dsh-sandbox-cwd'] === 'string') {
          const candidate = req.headers['x-dsh-sandbox-cwd'].trim()
          if (!/[\r\n\0]/.test(candidate)) headerCwd = candidate
        }

        let safeCwd = expectedUserWs
        const candidateCwd = headerCwd || spec.cwd || expectedUserWs
        try {
          safeCwd = assertPathInsideRoot(candidateCwd, expectedUserWs)
        } catch {
          safeCwd = expectedUserWs
        }
        record.cwd = safeCwd

        const bwrapArgs: string[] = []
        if (record.mode === 'workspace-write') {
          bwrapArgs.push('--bind', expectedUserWs, expectedUserWs)
        }
        bwrapArgs.push('--', ...spec.argv)

        const child = spawn(bwrapScript, bwrapArgs, {
          cwd: safeCwd,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            DSH_HOME: path.resolve(opts.dshHome),
            DSH_USERS_ROOT: usersRootCanon,
            DSH_SANDBOX_ALLOW_NETWORK: spec.allowNetwork ? 'true' : 'false',
            DSH_SANDBOX_MAX_MEMORY_MB: String(allocLimits.memoryMaxMb),
            DSH_SANDBOX_MAX_CPU_SEC: process.env.DSH_SANDBOX_MAX_CPU_SEC ?? (sandboxProfile === 'light' ? '30' : '120'),
            DSH_SANDBOX_MAX_PROCS: String(allocLimits.pidsMax),
            DSH_SANDBOX_MAX_FILE_BYTES: process.env.DSH_SANDBOX_MAX_FILE_BYTES ?? '268435456',
            DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB:
              process.env.DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB ?? (sandboxProfile === 'light' || initialExecClass === 'background' ? '256' : '512'),
            ...(execCgroup ? { DSH_EXEC_CGROUP_DIR: execCgroup.dir } : {}),
          },
        })
        spawnedChild = child

        record.pid = child.pid
        record.status = 'running'
        record.updatedAt = new Date().toISOString()

        const entry: ActiveExecution = {
          record,
          child,
          cgroup: execCgroup,
          socket,
          killed: false,
          wallTimedOut: false,
          execClass: initialExecClass,
          mlfqDemoted: initialExecClass !== 'fast' || !isUnified,
          releaseSlot,
        }
        // Single-slot invariant: `entry` owns its slot from spawn until finish() — never released early!
        releaseSlot = null
        active.set(execId, entry)
        syncExecToRedis(record, 300)

        // Legacy Light MLFQ wall-time demotion (kept intact for legacy `light` nodes)
        if (sandboxProfile === 'light' && lightDemoteAfterMs > 0 && execCgroup) {
          const cgRef = execCgroup
          lightDemoteTimer = setTimeout(() => {
            lightDemoteTimer = null
            if (active.has(execId) && !entry.killed) {
              void cgRef.demote(lightDemoteCpuQuotaPct, lightDemoteCpuWeight)
            }
          }, lightDemoteAfterMs)
          lightDemoteTimer.unref()
        }

        // Hard Wall-Clock TTL (INV-U3): catches sleeping zombies that `prlimit --cpu` cannot bound
        const effectiveWallMs = initialExecClass === 'background' ? bgWallTimeoutMs : wallTimeoutMs
        if (effectiveWallMs > 0) {
          wallTimer = setTimeout(() => {
            wallTimer = null
            if (!active.has(execId) || entry.killed) return
            wallTimeoutKills++
            entry.wallTimedOut = true
            entry.killed = true
            record.status = 'failed'
            record.exitCode = 124
            record.errorMessage = `sandbox killed: exceeded wall-clock timeout (${effectiveWallMs}ms)`
            record.updatedAt = new Date().toISOString()
            record.durationMs = Date.now() - new Date(record.startedAt).getTime()
            syncExecToRedis(record, 60)
            safeWrite(socket, encodeFrame(FrameType.ERROR, record.errorMessage))
            safeWrite(socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: 124, signal: 'SIGKILL' })))
            safeEnd(socket)
            if (entry.cgroup) {
              void entry.cgroup.killAll()
            }
            terminateChild()
          }, effectiveWallMs)
          wallTimer.unref()
        }

        if (clientClosed || socket.destroyed) {
          entry.killed = true
          record.status = 'killed'
          if (entry.cgroup) void entry.cgroup.killAll()
          terminateChild()
        }

        // Keep Redis TTL alive for long-lived persistent bash shells
        const keepAlive = setInterval(() => {
          if (active.has(execId)) {
            record.updatedAt = new Date().toISOString()
            record.durationMs = Date.now() - new Date(record.startedAt).getTime()
            syncExecToRedis(record, 300)
          }
        }, 15_000)
        keepAlive.unref()

        const decoder = new FrameDecoder()
        const handleFrame = (type: number, payload: Buffer) => {
          if (type === FrameType.STDIN && child.stdin && !child.stdin.destroyed) {
            child.stdin.write(payload)
          } else if (type === FrameType.STDIN_EOF && child.stdin && !child.stdin.destroyed) {
            child.stdin.end()
          } else if (type === FrameType.SIGNAL && child.pid) {
            const sig = (payload.toString('utf8') || 'SIGTERM') as NodeJS.Signals
            if (sig === 'SIGKILL' && execCgroup) {
              void execCgroup.killAll()
            }
            try {
              process.kill(-child.pid, sig)
            } catch {
              try {
                child.kill(sig)
              } catch {
                // already exited
              }
            }
          }
        }

        frameDispatcher = (chunk: Buffer) => {
          try {
            decoder.push(chunk, handleFrame)
          } catch {
            killExecution(execId)
          }
        }
        for (const buffered of earlyChunks) {
          frameDispatcher(buffered)
        }
        earlyChunks.length = 0

        child.stdout?.on('data', (chunk: Buffer) => {
          safeWrite(socket, encodeFrame(FrameType.STDOUT, chunk))
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          safeWrite(socket, encodeFrame(FrameType.STDERR, chunk))
        })

        const finish = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string) => {
          clearInterval(keepAlive)
          clearKillEscalation()
          clearLightDemote()
          clearWallTimer()
          if (!active.delete(execId)) return

          const cgToClean = execCgroup
          execCgroup = null
          const wasWallTimeout = entry.wallTimedOut
          const clientClosedAtExit = clientClosed
          const wasCancelled = !wasWallTimeout && (entry.killed || clientClosedAtExit)

          void (async () => {
            const oomKilled = cgToClean ? await cgToClean.wasOomKilled() : false
            if (cgToClean) {
              await cgToClean.cleanup()
            }
            const slotToRelease = entry.releaseSlot
            entry.releaseSlot = null
            slotToRelease?.()

            record.exitCode = wasWallTimeout
              ? 124
              : wasCancelled
                ? clientClosedAtExit
                  ? 130
                  : 137
                : (code ?? (oomKilled ? 137 : null))
            record.durationMs = Date.now() - new Date(record.startedAt).getTime()
            record.updatedAt = new Date().toISOString()
            if (wasWallTimeout) {
              record.status = 'failed'
            } else if (wasCancelled) {
              record.status = 'killed'
            } else if (errMsg || oomKilled || code === 126 || code === 137 || signal === 'SIGKILL' || signal === 'SIGXCPU') {
              // Genuine sandbox infra/resource failure: spawn error, wrapper refusal (126), OOM (SIGKILL/137), or CPU cap (SIGXCPU) (P1-5 + INV-S2)
              record.status = 'failed'
              record.errorMessage =
                errMsg ??
                (oomKilled
                  ? `sandbox killed: exceeded per-command memory limit (${allocLimits.memoryMaxMb} MB)`
                  : signal
                    ? `sandbox terminated by ${signal} (OOM/CPU limit)`
                    : code === 137
                      ? 'sandbox killed (exit 137 / OOM)'
                      : 'bwrap sandbox setup failure (exit 126)')
              totalExecInfraFailed++
            } else if (code === 0 || (code === null && !signal)) {
              record.status = 'completed'
              totalCompleted++
            } else {
              // Sandbox executed cleanly; user command itself returned a non-zero exit code (e.g. exit 1 / 127)
              record.status = 'exited_nonzero'
              totalExitedNonZero++
            }
            syncExecToRedis(record, 60)
            recordRecent(record)

            if (!wasCancelled && !wasWallTimeout) {
              if (errMsg || oomKilled) {
                safeWrite(socket, encodeFrame(FrameType.ERROR, record.errorMessage ?? errMsg ?? 'sandbox error'))
              }
              safeWrite(socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: code ?? (oomKilled ? 137 : 1), signal })))
              safeEnd(socket)
            }
          })()
        }

        child.on('error', (err) => finish(126, null, err.message))
        child.on('close', (code, signal) => finish(code, signal))
      } catch (err) {
        clearLightDemote()
        clearWallTimer()
        const existingEntry = active.get(execId)
        active.delete(execId)
        if (existingEntry) {
          const s = existingEntry.releaseSlot
          existingEntry.releaseSlot = null
          s?.()
        }
        if (execCgroup) {
          const cg = execCgroup
          execCgroup = null
          await cg.cleanup().catch(() => {})
        }
        releaseSlot?.()
        releaseSlot = null
        record.status = 'failed'
        record.exitCode = 126
        record.errorMessage = err instanceof Error ? err.message : String(err)
        totalExecInfraFailed++
        record.updatedAt = new Date().toISOString()
        syncExecToRedis(record, 60)
        recordRecent(record)
        logWarn('sandbox-runner', `Sandbox launch failed for execId=${execId}`, err)
        safeWrite(socket, encodeFrame(FrameType.ERROR, record.errorMessage))
        safeWrite(socket, encodeFrame(FrameType.EXIT, JSON.stringify({ code: 126, signal: null })))
        safeEnd(socket)
      }
    })()
  })

  // Unified 500ms Container Pressure Poller (INV-U3): zero per-request syscalls on Upgrade hot path
  const pressurePollTimer =
    isUnified && cgroupEnabled
      ? setInterval(() => {
          void cgroupMgr
            .readPoolPressure()
            .then((p) => {
              lastPoolPressure = p
            })
            .catch(() => {})
        }, pressurePollIntervalMs)
      : null
  pressurePollTimer?.unref()

  // Unified 250ms Pure Kernel-Weight MLFQ Patrol (INV-U2):
  // Once a `fast` exec burns >=500ms real CPU (`cpu.stat` `usage_usec`), demote its leaf cgroup
  // in-place from `weight=1000` -> `weight=10` (100:1 CFS ratio) and `cpu.max=200%` -> `100%`.
  // Linux CFS dynamically preempts demoted tasks in 1-4ms whenever fresh interactive tasks arrive
  // and automatically lets them reclaim idle cores when interactive tasks finish — zero freeze, zero PID moves.
  let mlfqPatrolRunning = false
  const runMlfqPatrol = async (): Promise<void> => {
    if (mlfqPatrolRunning) return
    mlfqPatrolRunning = true
    try {
      const cpuThresholdUsec = mlfqDemoteCpuMs * 1000
      for (const [execId, entry] of [...active.entries()]) {
        if (entry.execClass !== 'fast' || entry.mlfqDemoted || entry.killed || !entry.cgroup) continue
        const usageUsec = await entry.cgroup.readCpuUsageUsec()
        if (usageUsec === null || usageUsec < cpuThresholdUsec) continue
        if (!active.has(execId) || entry.killed || entry.mlfqDemoted) continue
        entry.mlfqDemoted = true
        const ok = await entry.cgroup.demote(mlfqDemoteCpuQuotaPct, mlfqDemoteCpuWeight)
        if (ok) {
          mlfqDemotions++
        }
      }
    } finally {
      mlfqPatrolRunning = false
    }
  }

  const mlfqPatrolTimer =
    isUnified && cgroupEnabled && mlfqDemoteCpuMs > 0
      ? setInterval(() => {
          void runMlfqPatrol()
        }, mlfqPatrolIntervalMs)
      : null
  mlfqPatrolTimer?.unref()

  const reporter = new ClusterNodeReporter({
    nodeId: opts.nodeId,
    nodeRole: 'sandbox',
    endpointUrl: opts.advertiseUrl,
    tenancyMode: 'multi',
    tier: 'shared',
    dataDir: opts.dshHome,
    bus,
    pool,
    getStatus: () => nodeStatus,
    getLiveCounts: () => {
      const qSnap = buildAggregatedQueueView()
      return {
        activeSandboxes: qSnap.running,
        sandboxQueued: qSnap.queued,
        activeUsers: qSnap.activeUsers,
        metadata: {
          sandboxProfile,
          bwrapAvailable: bwrapOk,
          cgroupV2: cgroupMgr.stats,
          execLimits: { cpuQuotaPct: execCpuQuotaPct, memoryMaxMb: execMemoryMaxMb, pidsMax: execPidsMax },
          limits: qSnap.limits,
          maxConcurrentGlobal: qSnap.limits.maxConcurrentGlobal,
          maxConcurrentPerUser: qSnap.limits.maxConcurrentPerUser,
          maxQueuedGlobal: qSnap.limits.maxQueuedGlobal,
          queueTimeoutMs: qSnap.limits.queueTimeoutMs,
          queuedUsers: qSnap.queuedUsers,
          totalAdmitted: qSnap.totalAdmitted,
          totalQueued: qSnap.totalQueued,
          totalTimedOut: qSnap.totalTimedOut,
          totalRejectedFull: qSnap.totalRejectedFull,
          totalCompleted,
          totalExitedNonZero,
          totalExecInfraFailed,
          totalInfraFailed: totalExecInfraFailed + qSnap.totalTimedOut,
          wallTimeoutKills,
          queueWaitP95Ms: getQueueWaitP95Ms(),
          ...(qSnap.execClasses ? { execClasses: qSnap.execClasses } : {}),
          mlfq: {
            demotions: mlfqDemotions,
            demoteCpuMs: mlfqDemoteCpuMs,
            demoteCpuQuotaPct: mlfqDemoteCpuQuotaPct,
            demoteCpuWeight: mlfqDemoteCpuWeight,
          },
          poolPressure: {
            ...lastPoolPressure,
            rejectedPressure,
          },
        },
      }
    },
  })

  if (bus) {
    bus.onControl((ev) => {
      if (ev.type === 'kill_sandbox' && (!ev.sandboxNodeId || ev.sandboxNodeId === opts.nodeId)) {
        killExecution(ev.execId)
      } else if (ev.type === 'drain_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'draining'
        void reporter.pushHeartbeat()
      } else if (ev.type === 'resume_node' && ev.nodeId === opts.nodeId) {
        nodeStatus = 'online'
        void reporter.pushHeartbeat()
      } else if (
        ev.type === 'set_sandbox_limits' &&
        (!ev.sandboxNodeId || ev.sandboxNodeId === opts.nodeId) &&
        (!ev.sandboxProfile || ev.sandboxProfile === sandboxProfile)
      ) {
        applyDynamicLimits({
          maxConcurrentGlobal: ev.maxConcurrentGlobal,
          maxConcurrentPerUser: ev.maxConcurrentPerUser,
          reason: ev.reason,
        })
      }
    })
  }

  // P2-2: Periodic stale exec cgroup directory sweep (handles tasks briefly stuck in NFS D-state past cleanup retries)
  const staleCgroupSweepTimer = cgroupMgr.isEnabled
    ? setInterval(() => {
        void cgroupMgr.sweepStaleExecDirs(new Set(active.keys()))
      }, 60_000)
    : null
  staleCgroupSweepTimer?.unref()

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })
  await reporter.start()

  const close = async () => {
    nodeStatus = 'draining'
    if (staleCgroupSweepTimer) clearInterval(staleCgroupSweepTimer)
    if (pressurePollTimer) clearInterval(pressurePollTimer)
    if (mlfqPatrolTimer) clearInterval(mlfqPatrolTimer)
    for (const id of [...active.keys()]) killExecution(id)
    for (const sock of [...openUpgradeSockets]) {
      try {
        sock.destroy()
      } catch {
        // ignore already destroyed socket
      }
    }
    openUpgradeSockets.clear()
    await reporter.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await bus?.close()
    await pool?.end()
  }

  return { server, close, killExecution, getActiveCount: () => active.size, sandboxProfile }
}

// Direct CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.SANDBOX_RUNNER_PORT ?? process.env.PORT ?? 4100)
  const host = process.env.SANDBOX_RUNNER_HOST ?? '0.0.0.0'
  const nodeId = process.env.DSH_NODE_ID ?? `sandbox-${os.hostname()}`
  const advertiseUrl = process.env.DSH_NODE_ENDPOINT_URL ?? `http://${os.hostname()}:${port}`
  const dshHome = process.env.DSH_HOME ?? '/var/lib/dsh-server'
  const usersRoot = process.env.DSH_USERS_ROOT ?? path.join(dshHome, 'users')

  const inst = await startSandboxRunnerServer({
    nodeId,
    host,
    port,
    advertiseUrl,
    dshHome,
    usersRoot,
    redisUrl: process.env.REDIS_URL,
    databaseUrl: process.env.DATABASE_URL,
  })
  console.log(
    `[sandbox-runner] ${nodeId} (profile=${inst.sandboxProfile}) listening on ${host}:${port} (advertise=${advertiseUrl})`,
  )

  const shutdown = async () => {
    console.log(`[sandbox-runner] ${nodeId} shutting down...`)
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
