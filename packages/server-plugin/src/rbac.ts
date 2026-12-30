import type { UserQuota, UserRecord } from '@dsh-server/storage-pg'

/**
 * Exhaustive RBAC classification for the DSH 0.4.0-rc.2 Typert wire surface.
 *
 * Principle: default-deny for ordinary users. Any Cordis plugin management,
 * credential access, global settings mutation, desktop/host takeover, or
 * arbitrary host filesystem browsing is strictly ADMIN-ONLY.
 */

/** Namespaces completely locked down for ordinary (non-admin) users. */
export const ADMIN_ONLY_NAMESPACES = new Set<string>([
  'pluginManager',
  'pluginMarket',
  'pluginInventory',
  'pluginEvents',
  'pluginRecommendations',
  'pluginRegistryProbe',
  'dynamicCordisRunner',
  'credentials',
  'account',
  'connectorAccounts',
  'connectors',
  'mcpManager',
  'cuaAccess',
  'appCast',
  'desktopFiles',
  'remoteConnection',
  'liveshareShares',
  'execHostOption',
  'officePreview',
  'frameForwarding',
  'readAloud',
  'sessionAutoResume',
])

/** Exact `namespace.method` or `namespace/method` allow-list for ordinary users. */
export const USER_ALLOWED_METHODS = new Set<string>([
  // Sessions (ownership-checked + list-filtered)
  'session.create',
  'session.fork',
  'session.list',
  'session.searchStream',
  'session.prompt',
  'session.cancel',
  'session.control',
  'session.events',
  'session.follow',
  'session.observeEvent',
  'session.observeProjections',
  'session.observeState',
  'session.projections',
  'session.rename',
  'session.resumeQueue',
  'session.selectModel',
  'session.state',
  'session.updateQueue',
  'session.wait',
  'session.attachment',

  // Workspaces & sandbox-jailed directory browser (ownership-checked + cwd forced inside user sandbox)
  'workspace.create',
  'workspace.initializeDefault',
  'workspace.follow',
  'workspace.list',
  'workspace.archiveAllSessions',
  'workspace.archiveSession',
  'workspace.checkResources',
  'workspace.delete',
  'workspace.insertBefore',
  'workspace.insertSessionBefore',
  'workspace.pinSession',
  'workspace.rename',
  'workspace.unarchiveSession',
  'workspace.unpinSession',
  'workspace.updateEnvironment',
  'directoryPicker.list',
  'directoryPicker.createDirectory',

  // Workspace files & uploads (ownership + strict path containment)
  'workspaceFiles.changes',
  'workspaceFiles.list',
  'workspaceFiles.read',
  'workspaceFiles.readBytes',
  'workspaceFiles.search',
  'workspaceFiles.stat',
  'fileReferences.list',
  'fileUploads.upload',

  // Permission presets (danger-full-access & auto hard-blocked!)
  'permissionPresets.catalog',
  'permissionPresets.set',

  // Subagents (ownership + per-user & global concurrency cap)
  'subagents.interruptByUser',
  'subagents.prompt',
  'subagents.selectModelByUser',

  // Commands & interactions (ownership + dangerous slash command filter)
  'commands.list',
  'commands.execute',
  'userQuestions.answer',
  'userQuestions.attachWait',
  'userQuestions.holdTimeout',
  'userQuestions.watchTimeout',
  'actionCards.act',

  // Read-only catalogs & session helpers
  'models.catalog',
  'llm.listProviders',
  'llm.listConfigurableProviders',
  'llm.discoverModels',
  'agentPresets.list',
  'agentPresets.read',
  'agentPresets.label',
  'agentPresets.composed',
  'agentPresets.select',
  'skills.list',
  'web.listProviders',
  'remoteAccess.follow',
  'sessionStatus.follow',
  'sessionStatus.mark',
  'sessionReferenceResolver.candidates',
  'sessionFeedback.record',
  'messageFeedback.delete',
  'messageFeedback.list',
  'messageFeedback.put',
  'goals.clear',
  'goals.complete',
  'goals.create',
  'goals.edit',
  'goals.get',
  'goals.pause',
  'goals.resume',
  'job.follow',
  'job.kill',
  'job.list',
  'toolResults.watch',
  'cotTranslation.limits',
  'cotTranslation.translate',
  'officeKit.generation',
  'officeKit.render',
  'productAnalytics.enabled',
  'productAnalytics.report',
  'productAnalytics.watchPolicy',
  'deviceHub.presence',
  'deviceHub.reportBrowserDetails',
  'deviceHub.reportRecognition',
  'settings.describe',
  'terminal.attach',
  'terminal.close',
  'terminal.create',
  'terminal.environment',
  'terminal.handBack',
  'terminal.list',
  'terminal.rename',
  'terminal.retain',
  'terminal.shells',
  'terminal.watch',
  // Per-user filtered remote event stream & approval/question answer replies
  '$events',
  '$events.stream',
  '$events.result',
])

/** Methods whose responses return newly created session/workspace IDs to bind ownership. */
export const OWNERSHIP_RECORD_METHODS = new Set<string>([
  'session.create',
  'session.fork',
  'workspace.create',
  'workspace.initializeDefault',
])

/** Methods whose responses list sessions/workspaces and must be filtered to the caller. */
export const OWNERSHIP_FILTER_METHODS = new Set<string>([
  'session.list',
  'workspace.list',
])

/** Methods that take a sessionId argument and require session ownership for non-admins. */
export const SESSION_SCOPED_METHODS = new Set<string>([
  'session.prompt',
  'session.cancel',
  'session.control',
  'session.events',
  'session.follow',
  'session.fork',
  'session.observeEvent',
  'session.observeProjections',
  'session.observeState',
  'session.projections',
  'session.rename',
  'session.resumeQueue',
  'session.selectModel',
  'session.state',
  'session.updateQueue',
  'session.wait',
  'session.attachment',
  'permissionPresets.set',
  'subagents.interruptByUser',
  'subagents.prompt',
  'subagents.selectModelByUser',
  'commands.execute',
  'userQuestions.answer',
  'userQuestions.attachWait',
  'userQuestions.holdTimeout',
  'userQuestions.watchTimeout',
  'actionCards.act',
  'goals.clear',
  'goals.complete',
  'goals.create',
  'goals.edit',
  'goals.get',
  'goals.pause',
  'goals.resume',
  'job.follow',
  'job.kill',
  'job.list',
  'sessionStatus.mark',
  'messageFeedback.delete',
  'messageFeedback.list',
  'messageFeedback.put',
  'sessionFeedback.record',
  'fileUploads.upload',
])

export const WORKSPACE_SCOPED_METHODS = new Set<string>([
  'workspace.archiveAllSessions',
  'workspace.archiveSession',
  'workspace.checkResources',
  'workspace.delete',
  'workspace.insertBefore',
  'workspace.insertSessionBefore',
  'workspace.pinSession',
  'workspace.rename',
  'workspace.unarchiveSession',
  'workspace.unpinSession',
  'workspace.updateEnvironment',
  'workspaceFiles.changes',
  'workspaceFiles.list',
  'workspaceFiles.read',
  'workspaceFiles.readBytes',
  'workspaceFiles.search',
  'workspaceFiles.stat',
])

/** Normalize `/api/session/create` or `session/create` to `session.create`. */
export function normalizeEndpointMethod(pathname: string): string {
  let clean = pathname.replace(/^\/api\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (clean.includes('/')) {
    const parts = clean.split('/')
    if (parts.length >= 2) clean = `${parts[0]}.${parts[1]}`
  }
  return clean
}

export interface MethodDecision {
  allowed: boolean
  reason?: string
}

/**
 * Evaluate whether `user` may call DSH wire method `endpoint` with `args`.
 * Enforces Cordis lockdown AND blocks `danger-full-access` / `auto` preset escalation.
 */
export function evaluateMethodPolicy(
  user: Pick<UserRecord, 'id' | 'role'>,
  quota: UserQuota,
  rawEndpoint: string,
  args?: unknown,
): MethodDecision {
  const endpoint = normalizeEndpointMethod(rawEndpoint)

  // Even for admins, keep check clean — admins have full Cordis access.
  if (user.role === 'admin') {
    return { allowed: true }
  }

  const ns = endpoint.split('.')[0] ?? ''
  if (ADMIN_ONLY_NAMESPACES.has(ns)) {
    return {
      allowed: false,
      reason: `Namespace "${ns}" is restricted to administrators (Cordis runtime protected)`,
    }
  }

  if (!USER_ALLOWED_METHODS.has(endpoint)) {
    return {
      allowed: false,
      reason: `Method "${endpoint}" is not allowed for standard users`,
    }
  }

  const collectStrings = (val: unknown, out: string[], depth = 0): void => {
    if (val === null || val === undefined || depth > 8) return
    if (typeof val === 'string') {
      out.push(val)
      return
    }
    if (Array.isArray(val)) {
      for (const item of val) collectStrings(item, out, depth + 1)
      return
    }
    if (typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        collectStrings(v, out, depth + 1)
      }
    }
  }

  // Enforce sandboxed permission ceiling: NEVER allow danger-full-access or auto
  if (endpoint === 'permissionPresets.set') {
    const leaves: string[] = []
    collectStrings(args, leaves)
    const normalizedLeaves = leaves.map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase())
    const combined = normalizedLeaves.join(' ')
    if (
      normalizedLeaves.some((s) => s === 'auto' || s === 'danger-full-access' || s.includes('danger-full-access')) ||
      /\bdanger-full-access\b/.test(combined)
    ) {
      return {
        allowed: false,
        reason: 'Host-level danger-full-access is disabled on multi-user server; use workspace-auto (沙箱内完全授权) instead',
      }
    }
    if (normalizedLeaves.some((s) => s === 'workspace-auto' || s.includes('workspace-auto')) && !quota.allowSandboxAuto) {
      return {
        allowed: false,
        reason: 'Sandboxed full access (workspace-auto) is disabled for your account quota',
      }
    }
  }

  if (endpoint === 'commands.execute') {
    const leaves: string[] = []
    collectStrings(args, leaves)
    const normalizedLeaves = leaves.map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase())
    const combined = normalizedLeaves.join(' ')
    if (
      normalizedLeaves.some((s) => /(?:^|\s)\/permission\s+(danger-full-access|auto)\b/.test(s)) ||
      /(?:^|\s)\/permission\s+(danger-full-access|auto)\b/.test(combined) ||
      (normalizedLeaves.some((s) => s === 'danger-full-access' || s === 'auto') &&
        normalizedLeaves.some((s) => s === '/permission' || s === 'permission')) ||
      ((/(?:^|\s)\/permission\s+workspace-auto\b/.test(combined) ||
        (normalizedLeaves.some((s) => s === 'workspace-auto') &&
          normalizedLeaves.some((s) => s === '/permission' || s === 'permission'))) &&
        !quota.allowSandboxAuto)
    ) {
      return {
        allowed: false,
        reason: 'Permission escalation beyond user sandbox is prohibited',
      }
    }
  }

  return { allowed: true }
}

/** Extract `sessionId` or `workspaceId` from common DSH Typert RPC argument payloads. */
export function extractResourceIds(body: unknown): {
  sessionIds: string[]
  workspaceIds: string[]
  attachmentIds: string[]
} {
  const sessionIds = new Set<string>()
  const workspaceIds = new Set<string>()
  const attachmentIds = new Set<string>()

  const visit = (val: unknown, depth = 0): void => {
    if (!val || typeof val !== 'object' || depth > 5) return
    if (Array.isArray(val)) {
      for (const item of val) visit(item, depth + 1)
      return
    }
    const rec = val as Record<string, unknown>
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v === 'string' && v.length > 0) {
        if (k === 'sessionId' || k === 'parentSessionId' || k === 'childId') sessionIds.add(v)
        if (k === 'workspaceId') workspaceIds.add(v)
        if (k === 'attachmentId' || k === 'imageId') attachmentIds.add(v)
      } else if (v && typeof v === 'object') {
        visit(v, depth + 1)
      }
    }
  }

  visit(body)
  return {
    sessionIds: [...sessionIds],
    workspaceIds: [...workspaceIds],
    attachmentIds: [...attachmentIds],
  }
}

export function deriveUserCapabilities(user: Pick<UserRecord, 'id' | 'username' | 'displayName' | 'role' | 'sandboxRoot'>, quota: UserQuota) {
  return {
    user: {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      sandboxRoot: user.sandboxRoot,
    },
    quota,
    isAdmin: user.role === 'admin',
    lockedCordisNamespaces: user.role === 'admin' ? [] : [...ADMIN_ONLY_NAMESPACES],
    allowedPermissionPresets:
      user.role === 'admin'
        ? ['read-only', 'workspace-write', 'workspace-auto']
        : quota.allowSandboxAuto
          ? ['read-only', 'workspace-write', 'workspace-auto']
          : ['read-only', 'workspace-write'],
  }
}
