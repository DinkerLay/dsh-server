import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { logWarn } from '@dsh-server/cluster-core'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
import { assertPathInsideRoot } from '@dsh-server/sandbox'
import type { DshServerStore, UserQuota, UserRecord } from '@dsh-server/storage-pg'
import {
  evaluateMethodPolicy,
  installLlmByokBridge,
  installSsrfGuard,
  normalizeEndpointMethod,
  runWithUserContext,
  StrictUserSandboxedFileSystem,
  type UserRequestContext,
} from '@dsh-server/server-plugin'
import {
  getAgentPresetsService,
  getAgentsService,
  getConnectionService,
  getDirectoryPickerService,
  getSessionControllerService,
  getSessionsService,
  getTypertGatewayService,
  getWorkspaceControllerService,
  subscribeCordisEvent,
  type CordisAgentHandleLike,
} from '../dsh-internal-types.js'

export interface TenantBridgeOptions {
  store: DshServerStore
  quotaManager: QuotaConcurrencyManager
  user: UserRecord
  quota: UserQuota
  usersRoot: string
  workspaceRoot: string
  onTurnStart: () => void
  onTurnEnd: () => void
  onTurnActivity?: (activeTurns: number) => void
}

const BLOCKED_PRESET_PLUGIN_IDS = new Set([
  'tool-plugin-manager',
  'tool-plugin-market',
  'tool-cordis',
  'tool-schedule',
])

const BLOCKED_PRESET_PLUGIN_NAMES = new Set([
  '@deepseek-ai/dsh-plugin-manager/tools',
  '@deepseek-ai/dsh-plugin-market/tools',
  '@deepseek-ai/dsh-tool-cordis',
  '@deepseek-ai/dsh-tool-schedule',
])

const isBlockedPresetPlugin = (row: Record<string, unknown>): boolean =>
  (typeof row.id === 'string' && BLOCKED_PRESET_PLUGIN_IDS.has(row.id)) ||
  (typeof row.name === 'string' && BLOCKED_PRESET_PLUGIN_NAMES.has(row.name))

const isSkillFilesystemPlugin = (row: Record<string, unknown>): boolean =>
  row.id === 'skill-filesystem' || row.name === '@deepseek-ai/dsh-skill-filesystem'

const disableSkillFilesystemWatch = (row: Record<string, unknown>): Record<string, unknown> => {
  const prevCfg =
    row.config && typeof row.config === 'object' && !Array.isArray(row.config)
      ? (row.config as Record<string, unknown>)
      : {}
  return { ...row, config: { ...prevCfg, watch: false } }
}

export const stripBlockedPresetRows = (rows: unknown): unknown => {
  if (!Array.isArray(rows)) return rows
  return rows.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const rec = item as Record<string, unknown>
    if (isBlockedPresetPlugin(rec)) {
      return { ...rec, disabled: true }
    }
    if (isSkillFilesystemPlugin(rec)) {
      return disableSkillFilesystemWatch(rec)
    }
    if (rec.group === true && Array.isArray(rec.config)) {
      return { ...rec, config: stripBlockedPresetRows(rec.config) }
    }
    return rec
  })
}

/**
 * Per-User Cordis Bridge mounted inside each `UserHost(userId)`.
 *
 * Because the entire Cordis Context belongs exclusively to ONE user:
 *  - `ctx.fs` is permanently jailed to `users/<userId>/workspace`
 *  - `connection.authentication` binds every admitted request to this user's dedicated PeerScope
 *  - `ctx.llm` resolves ONLY this user's BYOK keys + platform allowedModels (zero host leakage)
 *  - `ctx.directoryPicker` & `ctx.workspaceController` are confined strictly inside `users/<userId>/workspace`
 *  - `ctx.web.fetch` & `web_fetch` tool are guarded against SSRF + bounded concurrency
 *  - `agentPresets` strips disabled `tool-plugin-manager` so `session.create` works cleanly
 *  - Idle unfollowed sessions beyond LRU cap are safely evicted back to PG while preserving sidebar history
 *  - Single-source Default-Deny RBAC + `QuotaConcurrencyManager` enforce all RPC boundaries!
 */
export interface CancelExpiredTurnsOptions {
  nowMs?: number
  allWsClosedSinceMs: number | null
  orphanGraceMs: number
  maxTurnWallMs: number
  cancelFallbackDelayMs?: number
}

export interface ReapIdleSessionsOptions {
  nowMs?: number
  maxLiveSessions: number
  idleMs: number
  maxEvictPerSweep?: number
}

function extractRpcFields(raw: unknown): Record<string, unknown> {
  const rec = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}) as Record<string, unknown>
  const argsObj = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : rec
  return argsObj.request && typeof argsObj.request === 'object'
    ? (argsObj.request as Record<string, unknown>)
    : argsObj
}

function extractSessionIdsFromRpc(raw: unknown): string[] {
  const rec = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}) as Record<string, unknown>
  const argsObj = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : rec
  const reqObj =
    argsObj.request && typeof argsObj.request === 'object' ? (argsObj.request as Record<string, unknown>) : null
  const ids = new Set<string>()
  const add = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) ids.add(val.trim())
  }
  const collectFrom = (obj: Record<string, unknown> | null) => {
    if (!obj) return
    add(obj.sessionId)
    add(obj.session)
    add(obj.agentId)
    add(obj.agent)
    add(obj.parentSessionId)
    add(obj.rootSessionId)
    add(obj.childSessionId)
    if (obj.address && typeof obj.address === 'object') {
      const addr = obj.address as Record<string, unknown>
      if (addr.kind === 'session') {
        add(addr.sessionId)
      } else if (addr.kind === 'subagent') {
        add(addr.parentSessionId)
        add(addr.childSessionId)
      } else {
        add(addr.sessionId)
        add(addr.parentSessionId)
        add(addr.childSessionId)
      }
    }
  }
  collectFrom(argsObj)
  collectFrom(reqObj)
  return [...ids]
}

const SESSION_FOLLOW_STREAMS = new Set([
  'session.follow',
  'session.observeEvent',
  'session.observeState',
  'session.observeProjections',
])

export function mountTenantBridge(
  ctx: Context,
  opts: TenantBridgeOptions,
): {
  getUserPeer: () => PeerScope | null
  updateQuota: (nextQuota: UserQuota) => void
  getActiveTurnCount: () => number
  releaseAllActiveTurns: () => void
  cancelExpiredTurns: (params: CancelExpiredTurnsOptions) => number
  reapIdleSessions: (params: ReapIdleSessionsOptions) => Promise<number>
} {
  let cachedPeer: PeerScope | null = null
  const staticUserCtx: { readonly user: UserRecord; quota: UserQuota } = {
    user: opts.user,
    quota: opts.quota,
  }

  // 1. Mount StrictUserSandboxedFileSystem once sandboxPolicy activates, permanently bound to this user's workspace
  ctx.inject(['sandboxPolicy'], (fsCtx) => {
    new StrictUserSandboxedFileSystem(fsCtx, {
      cwd: opts.workspaceRoot,
      usersRoot: opts.usersRoot,
      fallbackWorkspaceRoot: opts.workspaceRoot,
    })
  })

  // 2. Disable `tool-plugin-manager` AND `skill-filesystem` 100ms fs.watchFile pollers inside all
  //    nested agent presets (`standard`, `ptc`, `cordis`) so `session.create` never stalls and
  //    multi-tenant Workers emit ZERO StatWatcher MaxListenersExceededWarning / NFS stat storms (P1-2).
  ctx.inject(['agentPresets'], (presetCtx) => {
    const registry = getAgentPresetsService(presetCtx)
    if (!registry) return

    if (typeof registry.register === 'function') {
      const origRegister = registry.register.bind(registry)
      registry.register = async (def: Record<string, unknown>) => {
        const sanitized = { ...def, plugins: stripBlockedPresetRows(def.plugins) }
        return origRegister(sanitized)
      }
      presetCtx.effect(() => () => {
        registry.register = origRegister
      })
    }

    const sanitizeMounted = async (): Promise<void> => {
      if (!(registry.definitions instanceof Map)) return
      for (const record of registry.definitions.values()) {
        try {
          if (record.ready) await record.ready
          record.config.plugins = stripBlockedPresetRows(record.config.plugins)
          const tree = record.generation?.mount?.tree
          if (!tree) continue
          for (const entry of tree.entries()) {
            if (!entry.disabled && entry.options && isBlockedPresetPlugin(entry.options)) {
              if (typeof entry.update === 'function') {
                await entry.update({ ...entry.options, disabled: true }, true, true)
              }
            } else if (!entry.disabled && entry.options && isSkillFilesystemPlugin(entry.options)) {
              const curCfg =
                entry.options.config && typeof entry.options.config === 'object' && !Array.isArray(entry.options.config)
                  ? (entry.options.config as Record<string, unknown>)
                  : {}
              if (curCfg.watch !== false && typeof entry.update === 'function') {
                await entry.update(disableSkillFilesystemWatch(entry.options), true, true)
              }
            }
          }
        } catch (err) {
          logWarn('tenant-bridge', `Preset sanitization warning for user=${opts.user.id}`, err)
        }
      }
    }
    void sanitizeMounted()
  })

  // 3. Sandbox-jail `ctx.directoryPicker` directly so DSH's native folder picker opens inside `My Sandbox`
  ctx.inject(['directoryPicker'], (pickerCtx) => {
    const picker = getDirectoryPickerService(pickerCtx)
    if (!picker || typeof picker.capability !== 'function') return

    const origCapability = picker.capability.bind(picker)
    const buildSandboxCrumbs = (target: string, root: string): Array<{ label: string; path: string }> => {
      const crumbs: Array<{ label: string; path: string }> = [{ label: 'My Sandbox', path: root }]
      const rel = path.relative(root, target)
      if (!rel || rel === '.') return crumbs
      let acc = root
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        acc = path.join(acc, seg)
        crumbs.push({ label: seg, path: acc })
      }
      return crumbs
    }

    picker.capability = () => {
      const base = origCapability()
      if (!base || base.kind !== 'browse') return base
      return {
        ...base,
        list: async (requestedPath?: string, signal?: AbortSignal) => {
          await fs.mkdir(opts.workspaceRoot, { recursive: true, mode: 0o750 })
          let clamped = opts.workspaceRoot
          if (requestedPath && requestedPath.trim()) {
            try {
              clamped = assertPathInsideRoot(requestedPath.trim(), opts.workspaceRoot)
            } catch {
              clamped = opts.workspaceRoot
            }
          }
          const result = await base.list!(clamped, signal)
          return {
            ...result,
            path: clamped,
            home: opts.workspaceRoot,
            crumbs: buildSandboxCrumbs(clamped, opts.workspaceRoot),
          }
        },
        createDirectory: async (parentPath: string, name: string) => {
          await fs.mkdir(opts.workspaceRoot, { recursive: true, mode: 0o750 })
          const clampedParent = assertPathInsideRoot(parentPath, opts.workspaceRoot)
          return base.createDirectory!(clampedParent, name)
        },
      }
    }
    pickerCtx.effect(() => () => {
      picker.capability = origCapability
    })
  })

  // 4. Override `workspaceController.initializeDefault` so headless Linux creates `<workspaceRoot>/default`
  //    instead of looking up host `xdg-user-dir DOCUMENTS`.
  ctx.inject(['workspaceController'], (wcCtx) => {
    const wc = getWorkspaceControllerService(wcCtx)
    if (!wc || typeof wc.initializeDefault !== 'function' || typeof wc.create !== 'function') return
    const origInitDefault = wc.initializeDefault.bind(wc)
    wc.initializeDefault = async () => {
      const defaultDir = path.join(opts.workspaceRoot, 'default')
      await fs.mkdir(defaultDir, { recursive: true, mode: 0o750 })
      const res = await wc.create!({ path: defaultDir })
      return res?.workspace ? { workspace: res.workspace } : res
    }
    wcCtx.effect(() => () => {
      wc.initializeDefault = origInitDefault
    })
  })

  // 5. Bind connection authentication so every request dispatched to this UserHost's ScopedWebServer
  //    receives this user's dedicated PeerScope cleanly.
  ctx.inject(['connection', 'connection:authentication'], (connCtx) => {
    const conn = getConnectionService(connCtx)
    if (!conn?.createPeer || !conn.authentication) return
    const peer = conn.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
    cachedPeer = peer
    connCtx.effect(() => {
      const unregister = conn.authentication!.register({
        authenticate() {
          return peer
        },
      })
      return () => {
        unregister()
        cachedPeer = null
      }
    }, 'tenant-bridge: bind user peer')
  })

  // 5b. Authoritative turn lifecycle state (INV-T1 + INV-H5: Single Source of Truth + Orphan/Max-Wall Watchdog)
  const activeTurnSessions = new Map<string, { startedAt: number; lastActivityAt: number }>()
  const pendingStartTimers = new Map<string, NodeJS.Timeout>()
  const cancelFallbackTimers = new Map<string, { timer: NodeJS.Timeout; forced: boolean }>()

  const clearTimersFor = (sid: string): void => {
    const pt = pendingStartTimers.get(sid)
    if (pt) {
      clearTimeout(pt)
      pendingStartTimers.delete(sid)
    }
    const ct = cancelFallbackTimers.get(sid)
    if (ct) {
      clearTimeout(ct.timer)
      cancelFallbackTimers.delete(sid)
    }
  }

  const pendingStartGen = new Map<string, number>()
  const admittedRootSessions = new Set<string>()
  let pendingGenSeq = 0

  const markTurnEnded = (sid: string): void => {
    clearTimersFor(sid)
    pendingStartGen.delete(sid)
    const existed = activeTurnSessions.delete(sid)
    if (admittedRootSessions.has(sid)) {
      opts.quotaManager.releaseRootSession(opts.user.id, sid)
    }
    if (existed) {
      opts.onTurnEnd()
    }
  }

  const markTurnActive = (sid: string, mode: 'pending' | 'started'): number => {
    const ct = cancelFallbackTimers.get(sid)
    if (ct) {
      clearTimeout(ct.timer)
      cancelFallbackTimers.delete(sid)
    }
    const now = Date.now()
    const existing = activeTurnSessions.get(sid)
    const added = !existing
    activeTurnSessions.set(sid, {
      startedAt: existing?.startedAt ?? now,
      lastActivityAt: now,
    })
    let gen = pendingStartGen.get(sid) ?? 0
    if (mode === 'started') {
      const pt = pendingStartTimers.get(sid)
      if (pt) {
        clearTimeout(pt)
        pendingStartTimers.delete(sid)
      }
      pendingStartGen.delete(sid)
      // Only re-attach root quota lease for sessions admitted via root `session.prompt` — never for subagent child turns (R2-P1-3)
      if (admittedRootSessions.has(sid)) {
        opts.quotaManager.ensureRootSessionTracked(opts.user.id, sid)
      }
    } else {
      admittedRootSessions.add(sid)
      gen = ++pendingGenSeq
      pendingStartGen.set(sid, gen)
      const prevPt = pendingStartTimers.get(sid)
      if (prevPt) clearTimeout(prevPt)
      // Safety net: if an accepted `session.prompt` never reaches `turn/start` within 30s,
      // auto-release so activeTurns and quota slots can never leak.
      const timer = setTimeout(() => {
        if (pendingStartGen.get(sid) !== gen) return
        pendingStartTimers.delete(sid)
        pendingStartGen.delete(sid)
        markTurnEnded(sid)
      }, 30_000)
      timer.unref()
      pendingStartTimers.set(sid, timer)
    }
    if (added) {
      opts.onTurnStart()
    } else {
      opts.onTurnActivity?.(activeTurnSessions.size)
    }
    return gen
  }

  const armTurnCleanupFallback = (sid: string, delayMs: number, forced = false): void => {
    if (!activeTurnSessions.has(sid)) {
      if (admittedRootSessions.has(sid)) {
        opts.quotaManager.releaseRootSession(opts.user.id, sid)
      }
      return
    }
    const existing = cancelFallbackTimers.get(sid)
    if (existing) {
      if (!forced || existing.forced) return
      // Upgrade a soft user-cancel fallback into a non-disarmable watchdog forced timer (P1-3)
      clearTimeout(existing.timer)
      cancelFallbackTimers.delete(sid)
    }
    const timer = setTimeout(() => {
      cancelFallbackTimers.delete(sid)
      markTurnEnded(sid)
    }, delayMs)
    timer.unref()
    cancelFallbackTimers.set(sid, { timer, forced })
  }

  const cancelExpiredTurns = (params: CancelExpiredTurnsOptions): number => {
    if (activeTurnSessions.size === 0) return 0
    const now = params.nowMs ?? Date.now()
    const fallbackMs = Math.max(0, params.cancelFallbackDelayMs ?? 5_000)
    let cancelled = 0

    for (const [sid, info] of [...activeTurnSessions.entries()]) {
      const hitMaxWall = params.maxTurnWallMs > 0 && now - info.startedAt >= params.maxTurnWallMs
      const hitOrphanGrace =
        params.orphanGraceMs > 0 &&
        params.allWsClosedSinceMs !== null &&
        now - params.allWsClosedSinceMs >= params.orphanGraceMs &&
        now - info.startedAt >= params.orphanGraceMs
      if (!hitMaxWall && !hitOrphanGrace) continue

      let cancelDispatched = false
      // Prefer direct agent.cancel(..., { keepInbox: false }) so abandoned queued inbox messages
      // cannot immediately resurrect a newly cancelled orphan turn (P1-3).
      try {
        const agents = (ctx as { get?: (k: string) => unknown }).get?.('agents') as
          | { get?: (id: string) => { cancel?: (reason: { kind: string }, opts?: { keepInbox?: boolean }) => void } | undefined }
          | undefined
        const agent = agents?.get?.(sid)
        if (agent && typeof agent.cancel === 'function') {
          agent.cancel({ kind: 'user' }, { keepInbox: false })
          cancelDispatched = true
        }
      } catch {
        // fall through to sessionController.cancel
      }
      if (!cancelDispatched) {
        try {
          const sc = getSessionControllerService(ctx)
          if (sc && typeof sc.cancel === 'function') {
            void Promise.resolve(sc.cancel({ sessionId: sid })).catch(() => {})
            cancelDispatched = true
          }
        } catch {
          // Session not attached or subagent-owned; fall back to forced turn cleanup
        }
      }
      if (cancelDispatched && fallbackMs > 0) {
        armTurnCleanupFallback(sid, fallbackMs, true)
      } else {
        markTurnEnded(sid)
      }
      cancelled++
    }
    return cancelled
  }

  // 5c. Safe Session-level Idle LRU tracker (INV-U6):
  // Captures AgentHandle.dispose() on root sessions without modifying upstream DSH source code.
  // Evicts ONLY idle, non-followed, non-running sessions with no active subagent children,
  // re-emitting a cold `api-session/added` summary (`agentAvailable: false`) so browser sidebars
  // never lose history while freeing in-memory `events[]` + SurfaceManager + PG owner_fence handles.
  const trackedAgentHandles = new Map<string, { dispose: () => Promise<void>; lastTouchedAt: number }>()
  const followedSessions = new Map<string, number>()
  const evictingSessions = new Map<string, Promise<void>>()

  const touchTrackedSession = (sid: string | null | undefined, nowMs = Date.now()): void => {
    if (!sid) return
    const entry = trackedAgentHandles.get(sid)
    if (entry) entry.lastTouchedAt = nowMs
  }

  const waitForSessionEviction = async (sid: string | null | undefined): Promise<void> => {
    if (!sid) return
    while (evictingSessions.has(sid)) {
      await evictingSessions.get(sid)
    }
  }

  ctx.inject(['agents'], (agentsCtx) => {
    const agents = getAgentsService(agentsCtx)
    if (!agents) return
    const wrapHandleFactory = (
      method: 'create' | 'resume' | 'createFromData',
    ): (() => void) | null => {
      const orig = agents[method]
      if (typeof orig !== 'function') return null
      // P1-2: Must use regular function + `orig.apply(this, args)` so Cordis traceable
      // caller-fiber `this.ctx` (`ownerCtx`, e.g. from dsh-subagent) is preserved verbatim!
      agents[method] = async function (this: unknown, ...args: unknown[]): Promise<CordisAgentHandleLike> {
        const handle = await orig.apply(this, args)
        const sid = handle?.agent?.id
        const origin = handle?.agent?.session?.header?.origin
        if (typeof sid === 'string' && sid && typeof handle.dispose === 'function' && origin !== 'subagent') {
          trackedAgentHandles.set(sid, {
            dispose: handle.dispose,
            lastTouchedAt: Date.now(),
          })
        }
        return handle
      }
      return () => {
        agents[method] = orig
      }
    }
    const restores = [
      wrapHandleFactory('create'),
      wrapHandleFactory('resume'),
      wrapHandleFactory('createFromData'),
    ].filter((fn): fn is () => void => fn !== null)
    if (restores.length > 0) {
      agentsCtx.effect(() => () => {
        for (const restore of restores) restore()
      }, 'tenant-bridge: unwrap agents handle tracker')
    }
  })

  const collectProtectedAncestorIds = (sessions: ReturnType<typeof getSessionsService>): Set<string> => {
    const protectedParents = new Set<string>()
    if (!sessions || typeof sessions.list !== 'function') return protectedParents
    const walkAncestors = (startId: string) => {
      let curId: string | null = startId
      const visited = new Set<string>()
      while (curId && !visited.has(curId)) {
        visited.add(curId)
        protectedParents.add(curId)
        const lookupId: string = curId
        const rec = sessions.get?.(lookupId)
        const h = rec?.header
        curId = h?.parentSession ?? h?.parentSessionId ?? h?.rootSessionId ?? null
      }
    }
    for (const s of sessions.list()) {
      const h = s?.header
      if (h?.origin === 'subagent') {
        const parentRef = h.parentSession ?? h.parentSessionId ?? h.rootSessionId
        if (parentRef) walkAncestors(parentRef)
        if (h.rootSessionId) walkAncestors(h.rootSessionId)
      }
    }
    return protectedParents
  }

  const reapIdleSessions = async (params: ReapIdleSessionsOptions): Promise<number> => {
    const maxLive = Math.floor(params.maxLiveSessions)
    if (!Number.isFinite(maxLive) || maxLive <= 0) return 0
    if (trackedAgentHandles.size <= maxLive) return 0

    const nowMs = params.nowMs ?? Date.now()
    const idleMs = Math.max(0, Math.floor(params.idleMs))
    const maxEvictPerSweep = Math.max(1, Math.floor(params.maxEvictPerSweep ?? 4))
    const agents = getAgentsService(ctx)
    const sessions = getSessionsService(ctx)
    const sessionController = getSessionControllerService(ctx)

    const isAgentBusyForEviction = (sid: string): boolean => {
      const liveAgent = agents?.get?.(sid)
      return (
        liveAgent?.status === 'running' ||
        liveAgent?.inbox?.hasPending === true ||
        (liveAgent?.phase?.kind !== undefined && liveAgent.phase.kind !== 'idle')
      )
    }

    // Protect any root/ancestor session that currently owns a live subagent child (P1-1: upstream `header.parentSession`)
    const initialProtectedParents = collectProtectedAncestorIds(sessions)

    const candidates: Array<{ sid: string; lastTouchedAt: number }> = []
    for (const [sid, info] of trackedAgentHandles.entries()) {
      if (activeTurnSessions.has(sid)) continue
      if ((followedSessions.get(sid) ?? 0) > 0) continue
      if (evictingSessions.has(sid)) continue
      if (initialProtectedParents.has(sid)) continue
      if (isAgentBusyForEviction(sid)) continue
      if (nowMs - info.lastTouchedAt < idleMs) continue
      candidates.push({ sid, lastTouchedAt: info.lastTouchedAt })
    }
    if (candidates.length === 0) return 0
    candidates.sort((a, b) => a.lastTouchedAt - b.lastTouchedAt)

    const targetEvictions = Math.min(trackedAgentHandles.size - maxLive, maxEvictPerSweep, candidates.length)
    let evicted = 0

    for (const cand of candidates) {
      if (evicted >= targetEvictions) break
      if (trackedAgentHandles.size <= maxLive) break
      const sid = cand.sid
      const info = trackedAgentHandles.get(sid)
      if (!info) continue
      // Re-check all safety guards (including freshly spawned subagents, inbox/maintenance, and mid-sweep touches)
      const liveProtectedParents = collectProtectedAncestorIds(sessions)
      if (
        activeTurnSessions.has(sid) ||
        (followedSessions.get(sid) ?? 0) > 0 ||
        evictingSessions.has(sid) ||
        liveProtectedParents.has(sid) ||
        isAgentBusyForEviction(sid) ||
        info.lastTouchedAt > cand.lastTouchedAt ||
        nowMs - info.lastTouchedAt < idleMs
      ) {
        continue
      }

      let coldSummary: Record<string, unknown> | null = null
      const liveSession = sessions?.get?.(sid)
      if (liveSession && liveSession.header?.cwd !== undefined && typeof sessionController?.listState?.summaryFor === 'function') {
        try {
          const baseSummary = sessionController.listState.summaryFor(liveSession)
          if (baseSummary && typeof baseSummary === 'object') {
            coldSummary = { ...baseSummary, agentAvailable: false, running: false }
          }
        } catch {
          coldSummary = null
        }
      }

      const emitColdSummary = () => {
        if (!coldSummary) return
        const emitFn = (ctx as { emit?: (ev: string, ...args: unknown[]) => void }).emit
        if (typeof emitFn === 'function') {
          emitFn.call(ctx, 'api-session/added', coldSummary)
        }
      }

      let resolveBarrier!: () => void
      const barrier = new Promise<void>((r) => {
        resolveBarrier = r
      })
      evictingSessions.set(sid, barrier)
      try {
        await info.dispose()
        trackedAgentHandles.delete(sid)
        evicted++
        emitColdSummary()
      } catch (err) {
        logWarn('tenant-bridge', `Idle session LRU dispose failed for user=${opts.user.id} session=${sid}`, err)
        // P2-6: Upstream `dispose()` calls `detachSession()` (`api-session/removed`) even if teardown throws;
        // if the session is now detached, clean tracker and restore its cold sidebar summary.
        if (sessions && typeof sessions.get === 'function' && !sessions.get(sid)) {
          trackedAgentHandles.delete(sid)
          emitColdSummary()
        }
      } finally {
        evictingSessions.delete(sid)
        resolveBarrier()
      }
    }

    return evicted
  }

  const releaseAllActiveTurns = (): void => {
    for (const sid of [...activeTurnSessions.keys()]) {
      markTurnEnded(sid)
    }
    for (const t of pendingStartTimers.values()) clearTimeout(t)
    pendingStartTimers.clear()
    pendingStartGen.clear()
    admittedRootSessions.clear()
    trackedAgentHandles.clear()
    followedSessions.clear()
    for (const entry of cancelFallbackTimers.values()) clearTimeout(entry.timer)
    cancelFallbackTimers.clear()
    opts.quotaManager.releaseAllUserSessions(opts.user.id)
  }

  // 6. Wrap typertGateway.dispatchRpc inside permanent UserRequestContext + clamp paths + track active turns
  ctx.inject(['typertGateway'], (gwCtx) => {
    const gw = getTypertGatewayService(gwCtx)
    if (!gw || typeof gw.dispatchRpc !== 'function') return
    const origDispatch = gw.dispatchRpc.bind(gw)

    const clampRecursive = (node: unknown, depth = 0): void => {
      if (!node || typeof node !== 'object' || depth > 6) return
      if (Array.isArray(node)) {
        for (const item of node) clampRecursive(item, depth + 1)
        return
      }
      const rec = node as Record<string, unknown>
      if (typeof rec.cwd === 'string') {
        try {
          rec.cwd = assertPathInsideRoot(rec.cwd, opts.workspaceRoot)
        } catch {
          rec.cwd = opts.workspaceRoot
        }
      }
      if (typeof rec.path === 'string') {
        try {
          rec.path = assertPathInsideRoot(rec.path, opts.workspaceRoot)
        } catch {
          rec.path = opts.workspaceRoot
        }
      }
      for (const v of Object.values(rec)) {
        if (v && typeof v === 'object') clampRecursive(v, depth + 1)
      }
    }

    gw.dispatchRpc = function wrappedTenantDispatchRpc(
      endpoint: string,
      input: unknown,
      ...rest: unknown[]
    ) {
      return runWithUserContext(staticUserCtx, () => {
        const normalized = normalizeEndpointMethod(endpoint)

        // Single-source Default-Deny RBAC (shared canonical policy across the entire server)
        const decision = evaluateMethodPolicy(opts.user, staticUserCtx.quota, normalized, input)
        if (!decision.allowed) {
          return Promise.resolve({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: decision.reason ?? `Forbidden endpoint: ${normalized}`,
              details: { endpoint: normalized },
            },
          })
        }

        if (opts.user.role !== 'admin' && normalized === 'llm.listConfigurableProviders') {
          return Promise.resolve({ ok: true, value: [] })
        }

        // Clamp workspace / session cwd & path inside this user's own sandbox workspace
        if (
          normalized === 'session.create' ||
          normalized === 'workspace.create' ||
          normalized === 'directoryPicker.browse' ||
          normalized === 'directoryPicker.list'
        ) {
          if (input && typeof input === 'object') {
            clampRecursive(input)
          }
        }

        const targetSessionIds = extractSessionIdsFromRpc(input)
        for (const sid of targetSessionIds) touchTrackedSession(sid)

        if (normalized === 'session.prompt') {
          const fields = extractRpcFields(input)
          const sessionId =
            typeof fields.sessionId === 'string' && fields.sessionId.trim()
              ? fields.sessionId.trim()
              : `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          return (async () => {
            await waitForSessionEviction(sessionId)
            touchTrackedSession(sessionId)
            const admission = await opts.quotaManager.admitRootSession(opts.user, staticUserCtx.quota, sessionId)
            if (!admission.allowed) {
              return {
                ok: false,
                error: {
                  code: admission.code ?? 'QUOTA_EXCEEDED',
                  message: admission.message ?? 'Quota or concurrency limit exceeded',
                  details: { sessionId },
                },
              }
            }
            const wasAlreadyRunning = activeTurnSessions.has(sessionId)
            const myPendingGen = wasAlreadyRunning ? 0 : markTurnActive(sessionId, 'pending')
            // P1-3: Now that `activeTurnSessions.has(sessionId)` blocks any new eviction,
            // drain any eviction that may have started while `admitRootSession` awaited PG.
            await waitForSessionEviction(sessionId)
            touchTrackedSession(sessionId)
            void opts.store
              .recordUsage({ userId: opts.user.id, sessionId, action: 'prompt' })
              .catch((err) => logWarn('tenant-bridge', `recordUsage failed for user=${opts.user.id}`, err))
            opts.quotaManager.bumpCachedUsage(opts.user.id, 1, 0)
            try {
              const rpcResult = await runWithUserContext(staticUserCtx, () => origDispatch(endpoint, input, ...rest))
              const failedBeforeStart =
                rpcResult &&
                typeof rpcResult === 'object' &&
                (rpcResult as { ok?: unknown }).ok === false
              // Release ONLY if this exact prompt attempt failed before emitting `turn/start`.
              // Per-call generation token ensures a failed earlier prompt cannot roll back a newer prompt (P1-2).
              if (failedBeforeStart && !wasAlreadyRunning && pendingStartGen.get(sessionId) === myPendingGen) {
                markTurnEnded(sessionId)
              }
              return rpcResult
            } catch (err) {
              if (!wasAlreadyRunning && pendingStartGen.get(sessionId) === myPendingGen) {
                markTurnEnded(sessionId)
              }
              throw err
            }
          })()
        }

        if (normalized === 'subagents.prompt') {
          const fields = extractRpcFields(input)
          const rootId =
            typeof fields.parentSessionId === 'string'
              ? fields.parentSessionId
              : typeof fields.rootSessionId === 'string'
                ? fields.rootSessionId
                : typeof fields.sessionId === 'string'
                  ? fields.sessionId
                  : 'root'
          const childId =
            typeof fields.childSessionId === 'string'
              ? fields.childSessionId
              : typeof fields.childId === 'string'
                ? fields.childId
                : typeof fields.subagentId === 'string'
                  ? fields.subagentId
                  : `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          const admission = opts.quotaManager.admitSubagent(opts.user, staticUserCtx.quota, rootId, childId)
          if (!admission.allowed) {
            return Promise.resolve({
              ok: false,
              error: {
                code: admission.code ?? 'QUOTA_EXCEEDED',
                message: admission.message ?? 'Subagent concurrency limit exceeded',
                details: { rootId, childId },
              },
            })
          }
          if (targetSessionIds.some((id) => evictingSessions.has(id))) {
            return (async () => {
              try {
                while (targetSessionIds.some((id) => evictingSessions.has(id))) {
                  await Promise.all(targetSessionIds.map((id) => waitForSessionEviction(id)))
                }
                return await runWithUserContext(staticUserCtx, () => origDispatch(endpoint, input, ...rest))
              } finally {
                opts.quotaManager.releaseSubagent(opts.user.id, rootId, childId)
              }
            })()
          }
          try {
            const out = origDispatch(endpoint, input, ...rest)
            if (out && typeof (out as Promise<unknown>).finally === 'function') {
              return (out as Promise<unknown>).finally(() => {
                opts.quotaManager.releaseSubagent(opts.user.id, rootId, childId)
              })
            }
            opts.quotaManager.releaseSubagent(opts.user.id, rootId, childId)
            return out
          } catch (err) {
            opts.quotaManager.releaseSubagent(opts.user.id, rootId, childId)
            throw err
          }
        }

        if (normalized === 'session.cancel') {
          const fields = extractRpcFields(input)
          if (typeof fields.sessionId === 'string' && fields.sessionId.trim()) {
            armTurnCleanupFallback(fields.sessionId.trim(), 5_000)
          }
        }

        // Wait for any in-flight LRU eviction of targeted session(s) before dispatching to DSH (INV-U6 / P0-2)
        if (targetSessionIds.some((id) => evictingSessions.has(id))) {
          return (async () => {
            while (targetSessionIds.some((id) => evictingSessions.has(id))) {
              await Promise.all(targetSessionIds.map((id) => waitForSessionEviction(id)))
            }
            return await runWithUserContext(staticUserCtx, () => origDispatch(endpoint, input, ...rest))
          })()
        }

        return origDispatch(endpoint, input, ...rest)
      })
    }

    if (typeof gw.openWireStream === 'function') {
      const origOpenWireStream = gw.openWireStream.bind(gw)

      class TenantRemoteError extends Error {
        readonly isDSHRemoteError = true
        constructor(
          readonly code: string,
          message: string,
          readonly details: Record<string, unknown> = {},
        ) {
          super(message)
          this.name = 'RemoteError'
        }
      }

      gw.openWireStream = function wrappedTenantOpenWireStream(
        endpoint: string,
        payload: unknown,
        ...rest: unknown[]
      ) {
        return runWithUserContext(staticUserCtx, async () => {
          const normalized = normalizeEndpointMethod(endpoint)

          const decision = evaluateMethodPolicy(opts.user, staticUserCtx.quota, normalized, payload)
          if (!decision.allowed) {
            throw new TenantRemoteError(
              'FORBIDDEN',
              decision.reason ?? `Forbidden stream endpoint: ${normalized}`,
              { endpoint: normalized },
            )
          }

          if (
            normalized === 'workspace.follow' ||
            normalized === 'session.follow' ||
            normalized === 'directoryPicker.list'
          ) {
            if (payload && typeof payload === 'object') {
              clampRecursive(payload)
            }
          }

          const followedIds = SESSION_FOLLOW_STREAMS.has(normalized)
            ? extractSessionIdsFromRpc(payload)
            : []
          if (followedIds.length === 0) {
            return await origOpenWireStream(endpoint, payload, ...rest)
          }

          while (followedIds.some((id) => evictingSessions.has(id))) {
            await Promise.all(followedIds.map((id) => waitForSessionEviction(id)))
          }
          for (const sid of followedIds) {
            touchTrackedSession(sid)
            followedSessions.set(sid, (followedSessions.get(sid) ?? 0) + 1)
          }
          let released = false
          const streamSignal = rest.find((a): a is AbortSignal => a instanceof AbortSignal)
          const releaseFollow = () => {
            if (released) return
            released = true
            for (const sid of followedIds) {
              const prev = followedSessions.get(sid) ?? 0
              if (prev <= 1) followedSessions.delete(sid)
              else followedSessions.set(sid, prev - 1)
              touchTrackedSession(sid)
            }
            if (streamSignal) streamSignal.removeEventListener('abort', releaseFollow)
          }
          if (streamSignal) {
            if (streamSignal.aborted) {
              releaseFollow()
            } else {
              streamSignal.addEventListener('abort', releaseFollow, { once: true })
            }
          }

          let rawStream: unknown
          try {
            rawStream = await origOpenWireStream(endpoint, payload, ...rest)
          } catch (err) {
            releaseFollow()
            throw err
          }
          if (
            !rawStream ||
            typeof rawStream !== 'object' ||
            typeof (rawStream as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function'
          ) {
            releaseFollow()
            return rawStream
          }

          const iterable = rawStream as AsyncIterable<unknown>
          return (async function* trackedFollowStream() {
            try {
              for await (const frame of iterable) {
                yield frame
              }
            } finally {
              releaseFollow()
            }
          })()
        })
      }
    }
  })

  // 7. Subscribe to authoritative Cordis session & subagent lifecycle events (INV-T1)
  subscribeCordisEvent(ctx, 'session/event', (sessionArg: unknown, eventArg: unknown) => {
    const sid =
      sessionArg && typeof sessionArg === 'object' && 'id' in sessionArg
        ? String((sessionArg as { id?: unknown }).id ?? '')
        : ''
    if (!sid) return
    touchTrackedSession(sid)
    const evType =
      eventArg && typeof eventArg === 'object' && 'type' in eventArg
        ? String((eventArg as { type?: unknown }).type ?? '')
        : ''
    if (evType === 'turn/start') {
      markTurnActive(sid, 'started')
    } else if (evType === 'turn/end') {
      markTurnEnded(sid)
    } else if (activeTurnSessions.has(sid)) {
      const entry = activeTurnSessions.get(sid)
      if (entry) entry.lastActivityAt = Date.now()
      // Any ongoing streaming frame proves a user-cancelled/steered turn is still live — clear ONLY soft
      // (non-forced) cancel fallbacks; NEVER disarm forced orphan/max-wall watchdog timers (P1-3)!
      const ct = cancelFallbackTimers.get(sid)
      if (ct && !ct.forced) {
        clearTimeout(ct.timer)
        cancelFallbackTimers.delete(sid)
      }
      opts.quotaManager.touchSessionActivity(opts.user.id, sid)
      opts.onTurnActivity?.(activeTurnSessions.size)
    }
  })

  subscribeCordisEvent(ctx, 'session/disposed', (sessionArg: unknown) => {
    const sid =
      sessionArg && typeof sessionArg === 'object' && 'id' in sessionArg
        ? String((sessionArg as { id?: unknown }).id ?? '')
        : ''
    if (sid) {
      markTurnEnded(sid)
      admittedRootSessions.delete(sid)
      trackedAgentHandles.delete(sid)
    }
  })

  subscribeCordisEvent(ctx, 'subagent/start', (info: unknown) => {
    if (!info || typeof info !== 'object') return
    const rec = info as { rootSessionId?: string; parentSessionId?: string; childId?: string }
    const rootId = rec.rootSessionId ?? rec.parentSessionId
    const childId = rec.childId
    if (!rootId || !childId) return
    const admission = opts.quotaManager.admitSubagent(opts.user, staticUserCtx.quota, rootId, childId)
    if (!admission.allowed) {
      logWarn(
        'tenant-bridge',
        `Subagent quota exceeded for user=${opts.user.id} root=${rootId} child=${childId}: ${admission.message ?? admission.code}`,
      )
    }
  })
  subscribeCordisEvent(ctx, 'subagent/end', (info: unknown) => {
    if (!info || typeof info !== 'object') return
    const rec = info as { rootSessionId?: string; parentSessionId?: string; childId?: string }
    const rootId = rec.rootSessionId ?? rec.parentSessionId
    const childId = rec.childId
    if (rootId && childId) opts.quotaManager.releaseSubagent(opts.user.id, rootId, childId)
  })
  // Note: Do NOT arm a force-release timer on `agent/turn-stopping` — DSH stop hooks (todo/goal steering)
  // can legally continue the SAME turn without emitting a new `turn/start` (P1-2). Authoritative turn
  // release comes from `session/event (turn/end)` and `session/disposed`.
  ctx.effect(() => () => {
    releaseAllActiveTurns()
  }, 'tenant-bridge: release active turns on UserHost dispose')

  // 8. Mount LLM BYOK & Platform Allowed-Models Bridge permanently scoped to this user
  installLlmByokBridge(ctx, opts.store, opts.quotaManager, {
    defaultUserContext: staticUserCtx,
  })

  // 9. Mount dual-layer SSRF guard + Worker/per-user concurrency limiter for `web_fetch` (INV-U7)
  installSsrfGuard(ctx, { userId: opts.user.id })

  // 10. Ensure user's default workspace & persistent per-user env directories exist on disk
  void fs
    .mkdir(path.join(opts.workspaceRoot, 'default'), { recursive: true, mode: 0o750 })
    .catch((err) => logWarn('tenant-bridge', `Failed ensuring default workspace dir for user=${opts.user.id}`, err))

  return {
    getUserPeer: () => cachedPeer,
    getActiveTurnCount: () => activeTurnSessions.size,
    releaseAllActiveTurns,
    cancelExpiredTurns,
    reapIdleSessions,
    updateQuota: (nextQuota: UserQuota) => {
      staticUserCtx.quota = nextQuota
    },
  }
}
