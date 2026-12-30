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
  getConnectionService,
  getDirectoryPickerService,
  getTypertGatewayService,
  getWorkspaceControllerService,
  subscribeCordisEvent,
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

const stripBlockedPresetRows = (rows: unknown): unknown => {
  if (!Array.isArray(rows)) return rows
  return rows.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const rec = item as Record<string, unknown>
    if (isBlockedPresetPlugin(rec)) {
      return { ...rec, disabled: true }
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
 *  - `ctx.web.fetch` & `web_fetch` tool are guarded against SSRF
 *  - `agentPresets` strips disabled `tool-plugin-manager` so `session.create` works cleanly
 *  - Single-source Default-Deny RBAC + `QuotaConcurrencyManager` enforce all RPC boundaries!
 */
export function mountTenantBridge(
  ctx: Context,
  opts: TenantBridgeOptions,
): { getUserPeer: () => PeerScope | null; updateQuota: (nextQuota: UserQuota) => void } {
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

  // 2. Disable `tool-plugin-manager` inside all agent presets (`standard`, `ptc`, `cordis`)
  //    so `session.create` never stalls waiting for disabled host `pluginManager`.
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

        const extractRpcFields = (raw: unknown): Record<string, unknown> => {
          const rec = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}) as Record<
            string,
            unknown
          >
          const argsObj =
            rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : rec
          return argsObj.request && typeof argsObj.request === 'object'
            ? (argsObj.request as Record<string, unknown>)
            : argsObj
        }

        if (normalized === 'session.prompt') {
          const fields = extractRpcFields(input)
          const sessionId =
            typeof fields.sessionId === 'string' && fields.sessionId.trim()
              ? fields.sessionId.trim()
              : `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          return (async () => {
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
            opts.onTurnStart()
            void opts.store
              .recordUsage({ userId: opts.user.id, sessionId, action: 'prompt' })
              .catch((err) => logWarn('tenant-bridge', `recordUsage failed for user=${opts.user.id}`, err))
            opts.quotaManager.bumpCachedUsage(opts.user.id, 1, 0)
            try {
              return await runWithUserContext(staticUserCtx, () => origDispatch(endpoint, input, ...rest))
            } finally {
              opts.onTurnEnd()
              opts.quotaManager.releaseRootSession(opts.user.id, sessionId)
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
          if (typeof fields.sessionId === 'string') {
            opts.quotaManager.releaseRootSession(opts.user.id, fields.sessionId)
          }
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

          return await origOpenWireStream(endpoint, payload, ...rest)
        })
      }
    }
  })

  // 7. Track internal Cordis subagent & turn lifecycle events for QuotaConcurrencyManager accounting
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
  subscribeCordisEvent(ctx, 'agent/turn-stopping', (info: unknown) => {
    if (!info || typeof info !== 'object') return
    const rec = info as { sessionId?: string; agent?: { session?: { id?: string } } }
    const sid = rec.sessionId ?? rec.agent?.session?.id
    if (sid) opts.quotaManager.releaseRootSession(opts.user.id, sid)
  })

  // 8. Mount LLM BYOK & Platform Allowed-Models Bridge permanently scoped to this user
  installLlmByokBridge(ctx, opts.store, opts.quotaManager, {
    defaultUserContext: staticUserCtx,
  })

  // 9. Mount dual-layer SSRF guard for `web_fetch` tool inside this UserHost
  installSsrfGuard(ctx)

  // 10. Ensure user's default workspace directory exists on disk
  void fs
    .mkdir(path.join(opts.workspaceRoot, 'default'), { recursive: true, mode: 0o750 })
    .catch((err) => logWarn('tenant-bridge', `Failed ensuring default workspace dir for user=${opts.user.id}`, err))

  return {
    getUserPeer: () => cachedPeer,
    updateQuota: (nextQuota: UserQuota) => {
      staticUserCtx.quota = nextQuota
    },
  }
}
