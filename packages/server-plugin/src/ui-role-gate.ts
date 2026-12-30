import crypto from 'node:crypto'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import type {
  UserClientPluginRecord,
  UserFrontendProfile,
  UserRole,
} from '@dsh-server/storage-pg'

/**
 * Leaf client UI plugins that belong exclusively to host administrators
 * (Cordis runtime debugger, plugin/entry customization, global credentials,
 * host settings, host directory pickers, and single-host remote connection).
 *
 * Filtering these from `window.__DSH_BOOT__` for non-admin users prevents
 * admin UI panels from mounting and eliminates noisy 403/forbidden console errors
 * while preserving 100% of chat, workspace, terminal, files, subagents, and approvals.
 */
/**
 * Single-user DSH native account/model panels removed for ALL roles (including admins)
 * so login, BYOK keys, and platform model pools have one single unified source of truth.
 */
export const ALWAYS_REMOVED_CLIENT_PLUGINS = new Set<string>([
  '@deepseek-ai/dsh-client-ui-settings-account',
  '@deepseek-ai/dsh-client-ui-account-notifications',
  '@deepseek-ai/dsh-client-ui-settings-models',
  '@deepseek-ai/dsh-client-ui-creation-recommendations',
  '@deepseek-ai/dsh-client-ui-plugin-recommendations',
])

export const ADMIN_ONLY_CLIENT_PLUGINS = new Set<string>([
  '@deepseek-ai/dsh-cordis-client-runner',
  '@deepseek-ai/dsh-client-ui-cordis',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-client-ui-plugin-recommendations',
  '@deepseek-ai/dsh-client-ui-creation-recommendations',
  '@deepseek-ai/dsh-client-ui-settings-account',
  '@deepseek-ai/dsh-client-ui-account-notifications',
  '@deepseek-ai/dsh-client-ui-settings-models',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-client-ui-settings-shell',
  '@deepseek-ai/dsh-client-ui-settings-agent-loop',
  '@deepseek-ai/dsh-client-ui-settings-subagent',
  '@deepseek-ai/dsh-client-ui-settings-web-search',
  '@deepseek-ai/dsh-client-ui-connector-account',
  '@deepseek-ai/dsh-client-ui-directory-picker-native',
  '@deepseek-ai/dsh-client-remote-connection',
  '@deepseek-ai/dsh-client-ui-device-info',
  '@deepseek-ai/dsh-client-ui-entry-customization',
  '@deepseek-ai/dsh-app-cast',
  '@deepseek-ai/dsh-cua-animations',
  '@deepseek-ai/dsh-client-ui-connectors',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-client-hmr',
])

export const SIDEBAR_BROWSER_CLIENT_PLUGIN_ID = '@deepseek-ai/dsh-client-ui-sidebar-browser'

/** Baseline shell-provided modules that should not create dynamic graph edges. */
const BASELINE_CLIENT_EXTERNALS = new Set<string>([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
])

/** Map Cordis client service names to the owning DSH client package row ID. */
const SERVICE_TO_CLIENT_PACKAGE: Record<string, string> = {
  slots: '@deepseek-ai/dsh-client-ui-slots',
  sidebarRightTabs: '@deepseek-ai/dsh-client-ui-sidebar-right',
  sidebar: '@deepseek-ai/dsh-client-ui-sidebar',
  locale: '@deepseek-ai/dsh-client-locale',
}

export interface FeatureClientBundleDescriptor {
  readonly id: string
  readonly featureKey: 'user-theme' | 'openui'
  readonly url: string
  readonly rev: string
  readonly externalDeps: readonly string[]
  readonly injectServices: readonly string[]
}

export interface UserBootComposeOptions {
  readonly role: UserRole
  readonly profile: UserFrontendProfile
  readonly userPlugins: readonly UserClientPluginRecord[]
  readonly featuresCatalog?: {
    readonly userTheme?: FeatureClientBundleDescriptor
    readonly openui?: FeatureClientBundleDescriptor
  }
  readonly safeMode?: boolean
}

export interface UserBootComposeResult {
  readonly removed: string[]
  readonly added: string[]
  readonly safeMode: boolean
}

interface BootEntryLike {
  readonly id?: string
  readonly url?: string
  readonly rev?: string
  readonly inject?: readonly string[]
  readonly external?: readonly string[]
  readonly config?: Record<string, unknown>
  readonly isolation?: 'script' | 'style' | 'scriptandstyle'
  readonly [key: string]: unknown
}

interface BootBatchLike {
  readonly phase?: string
  readonly url?: string
  readonly rev?: string
  readonly entries?: readonly string[]
  readonly [key: string]: unknown
}

interface BootGraphLike {
  readonly rev?: string
  readonly entries?: readonly BootEntryLike[]
  readonly batches?: readonly BootBatchLike[]
  readonly [key: string]: unknown
}

function stripClientSuffix(spec: string): string {
  return spec.endsWith('/client') ? spec.slice(0, -'/client'.length) : spec
}

export function buildUserClientPluginBootId(ownerUserId: string, slug: string): string {
  return `user-plugin/${ownerUserId}/${slug}`
}

function mapInjectPackages(
  services: readonly string[],
  presentEntryIds: ReadonlySet<string>,
): string[] {
  const out = new Set<string>()
  for (const svc of services) {
    const pkg = svc.startsWith('@') ? stripClientSuffix(svc) : SERVICE_TO_CLIENT_PACKAGE[svc]
    if (pkg && presentEntryIds.has(pkg)) {
      out.add(pkg)
    }
  }
  return [...out]
}

function mapDynamicExternals(
  externals: readonly string[],
  presentEntryIds: ReadonlySet<string>,
): string[] {
  const out = new Set<string>()
  for (const ext of externals) {
    if (BASELINE_CLIENT_EXTERNALS.has(ext)) continue
    const pkg = stripClientSuffix(ext)
    if (presentEntryIds.has(pkg)) {
      out.add(ext)
    }
  }
  return [...out]
}

function filterBootTableByRemoveSet(
  table: IndexInjection[],
  initialToRemove: ReadonlySet<string>,
): { removed: string[]; bootRowIndex: number } {
  const removedSet = new Set<string>()
  const droppedBatchUrls = new Set<string>()
  let bootRowIndex = -1

  for (let i = 0; i < table.length; i++) {
    const row = table[i]
    if (!row || row.kind !== 'global' || row.name !== '__DSH_BOOT__') continue
    bootRowIndex = i
    const graph = row.value as BootGraphLike | undefined
    if (!graph || !Array.isArray(graph.entries)) continue

    if (initialToRemove.size === 0) continue

    // Fixed-point dependency protection: never remove a package that a kept entry imports via `external`
    const candidatesToRemove = new Set<string>()
    for (const entry of graph.entries) {
      if (entry && typeof entry.id === 'string' && initialToRemove.has(entry.id)) {
        candidatesToRemove.add(entry.id)
      }
    }
    let changed = true
    while (changed) {
      changed = false
      for (const entry of graph.entries) {
        if (!entry || typeof entry.id !== 'string' || candidatesToRemove.has(entry.id)) continue
        if (!Array.isArray(entry.external)) continue
        for (const ext of entry.external) {
          const pkg = stripClientSuffix(ext)
          if (candidatesToRemove.has(ext)) {
            candidatesToRemove.delete(ext)
            changed = true
          }
          if (candidatesToRemove.has(pkg)) {
            candidatesToRemove.delete(pkg)
            changed = true
          }
        }
      }
    }

    if (candidatesToRemove.size === 0) continue
    for (const id of candidatesToRemove) removedSet.add(id)

    const filteredEntries = graph.entries.filter(
      (entry) => !(entry && typeof entry.id === 'string' && candidatesToRemove.has(entry.id)),
    )

    let filteredBatches = graph.batches
    if (Array.isArray(graph.batches)) {
      const nextBatches: BootBatchLike[] = []
      for (const batch of graph.batches) {
        if (!batch || !Array.isArray(batch.entries)) {
          nextBatches.push(batch)
          continue
        }
        const nextIds = batch.entries.filter((id: string) => !candidatesToRemove.has(id))
        if (nextIds.length === 0) {
          if (typeof batch.url === 'string') droppedBatchUrls.add(batch.url)
          continue
        }
        nextBatches.push({
          ...batch,
          entries: nextIds,
        })
      }
      filteredBatches = nextBatches
    }

    table[i] = {
      ...row,
      value: {
        ...graph,
        entries: filteredEntries,
        ...(filteredBatches !== undefined ? { batches: filteredBatches } : {}),
      },
    }
  }

  if (droppedBatchUrls.size > 0) {
    for (let i = table.length - 1; i >= 0; i--) {
      const row = table[i] as { kind?: string; src?: string } | undefined
      if (
        row &&
        (row.kind === 'script-preload' || row.kind === 'script-src') &&
        typeof row.src === 'string' &&
        droppedBatchUrls.has(row.src)
      ) {
        table.splice(i, 1)
        if (i < bootRowIndex) bootRowIndex -= 1
      }
    }
  }

  return { removed: [...removedSet], bootRowIndex }
}

/**
 * Filter the `window.__DSH_BOOT__` global injection row in-place (cloning the graph
 * and batch arrays so the shared admin graph is never mutated) when serving an ordinary user.
 */
export function applyUiRoleGate(table: IndexInjection[], role: UserRole): { removed: string[] } {
  if (role === 'admin') return { removed: [] }
  const { removed } = filterBootTableByRemoveSet(table, ADMIN_ONLY_CLIENT_PLUGINS)
  return { removed }
}

/**
 * Per-User Boot Composer:
 * Dynamically tailors DSH 0.4.0's `window.__DSH_BOOT__` graph for each authenticated user
 * while keeping the shared Host graph untouched and upholding all `parseBootManifest` invariants:
 * 1. Strips admin-only client plugins for non-admin users.
 * 2. Respects per-user feature toggles (`sidebarBrowser`, `userTheme`, `openui`).
 * 3. Injects first-party feature bundles (`@dsh-server/feature-user-theme`, `@dsh-server/feature-openui`)
 *    and the user's own compiled Cordis frontend plugins (`user-plugin/<userId>/<slug>`).
 * 4. Honors `?safe_mode=1` by omitting all user-authored plugins and custom theme overlays for instant rescue.
 */
export function composeUserBootInjections(
  table: IndexInjection[],
  opts: UserBootComposeOptions,
): UserBootComposeResult {
  const safeMode = Boolean(opts.safeMode)
  const initialToRemove = new Set<string>(ALWAYS_REMOVED_CLIENT_PLUGINS)
  if (opts.role !== 'admin') {
    for (const id of ADMIN_ONLY_CLIENT_PLUGINS) initialToRemove.add(id)
  }
  if (opts.profile.features.sidebarBrowser === false) {
    initialToRemove.add(SIDEBAR_BROWSER_CLIENT_PLUGIN_ID)
  }

  const { removed, bootRowIndex } = filterBootTableByRemoveSet(table, initialToRemove)
  if (bootRowIndex < 0) {
    return { removed, added: [], safeMode }
  }

  const bootRow = table[bootRowIndex]
  if (!bootRow || bootRow.kind !== 'global' || bootRow.name !== '__DSH_BOOT__') {
    return { removed, added: [], safeMode }
  }
  const graph = bootRow.value as BootGraphLike | undefined
  if (!graph || !Array.isArray(graph.entries)) {
    return { removed, added: [], safeMode }
  }

  const nextEntries: BootEntryLike[] = [...graph.entries]
  const nextBatches: BootBatchLike[] = Array.isArray(graph.batches) ? [...graph.batches] : []
  const presentEntryIds = new Set<string>(
    nextEntries.map((e) => e.id).filter((id): id is string => typeof id === 'string'),
  )
  const existingBatchUrls = new Set<string>(
    nextBatches.map((b) => b.url).filter((u): u is string => typeof u === 'string'),
  )

  const added: string[] = []
  const preloadsToAdd: IndexInjection[] = []
  const hashBuilder = crypto.createHash('sha256')
  hashBuilder.update(String(graph.rev ?? 'base'))

  const appendPluginEntry = (spec: {
    id: string
    url: string
    rev: string
    injectServices: readonly string[]
    externalDeps: readonly string[]
    config?: Record<string, unknown>
    isolation?: 'script' | 'style' | 'scriptandstyle'
  }): void => {
    if (presentEntryIds.has(spec.id)) return
    const inject = mapInjectPackages(spec.injectServices, presentEntryIds)
    const external = mapDynamicExternals(spec.externalDeps, presentEntryIds)
    const isScriptIsolated = spec.isolation === 'script' || spec.isolation === 'scriptandstyle'

    const entry: BootEntryLike = {
      id: spec.id,
      url: spec.url,
      rev: spec.rev,
      ...(inject.length > 0 ? { inject } : {}),
      ...(external.length > 0 ? { external } : {}),
      ...(spec.config && Object.keys(spec.config).length > 0 ? { config: spec.config } : {}),
      ...(spec.isolation ? { isolation: spec.isolation } : {}),
    }

    nextEntries.push(entry)
    presentEntryIds.add(spec.id)
    added.push(spec.id)
    hashBuilder.update(`|${spec.id}@${spec.rev}:${JSON.stringify(spec.config ?? {})}`)

    // DSH protocol invariant (`protocol.ts:343`):
    // Non-script-isolated entries MUST belong to exactly one batch; script-isolated entries MUST belong to none.
    if (!isScriptIsolated && !existingBatchUrls.has(spec.url)) {
      nextBatches.push({
        phase: 'application',
        url: spec.url,
        rev: spec.rev,
        entries: [spec.id],
      })
      existingBatchUrls.add(spec.url)
      preloadsToAdd.push({
        kind: 'script-preload',
        src: spec.url,
      })
    }
  }

  if (!safeMode) {
    // 1) First-party declarative User Theme feature plugin
    const themeBundle = opts.featuresCatalog?.userTheme
    if (opts.profile.features.userTheme !== false && themeBundle) {
      const themeConfig: Record<string, unknown> = {
        accentColor: opts.profile.theme.accentColor,
        backgroundImage: opts.profile.theme.backgroundImage,
        backgroundOpacity: opts.profile.theme.backgroundOpacity,
        blurPx: opts.profile.theme.blurPx,
        brandName: opts.profile.theme.brandName,
        customCssVars: opts.profile.theme.customCssVars,
      }
      appendPluginEntry({
        id: themeBundle.id,
        url: themeBundle.url,
        rev: themeBundle.rev,
        injectServices: themeBundle.injectServices,
        externalDeps: themeBundle.externalDeps,
        config: themeConfig,
      })
    }

    // 2) First-party OpenUI Generative UI feature plugin
    const openuiBundle = opts.featuresCatalog?.openui
    if (opts.profile.features.openui !== false && openuiBundle) {
      appendPluginEntry({
        id: openuiBundle.id,
        url: openuiBundle.url,
        rev: openuiBundle.rev,
        injectServices: openuiBundle.injectServices,
        externalDeps: openuiBundle.externalDeps,
      })
    }

    // 3) Per-user authored & compiled frontend Cordis plugins
    for (const plugin of opts.userPlugins) {
      if (!plugin.enabled || !plugin.compiledRev) continue
      const id = buildUserClientPluginBootId(plugin.ownerUserId, plugin.slug)
      const url = `/api/dsh-server/u-plugins/${encodeURIComponent(plugin.id)}/client.js?rev=${encodeURIComponent(plugin.compiledRev)}`
      const isolation = plugin.isolationMode !== 'none' ? plugin.isolationMode : undefined
      appendPluginEntry({
        id,
        url,
        rev: plugin.compiledRev,
        injectServices: plugin.injectServices,
        externalDeps: plugin.externalDeps,
        config: plugin.config,
        isolation,
      })
    }
  }

  if (added.length > 0) {
    const revSuffix = hashBuilder.digest('hex').slice(0, 10)
    const nextRev = typeof graph.rev === 'string' && graph.rev ? `${graph.rev}-${revSuffix}` : revSuffix
    table[bootRowIndex] = {
      ...bootRow,
      value: {
        ...graph,
        rev: nextRev,
        entries: nextEntries,
        batches: nextBatches,
      },
    }
    // Insert script-preloads right before `__DSH_BOOT__` so the browser starts fetching immediately
    if (preloadsToAdd.length > 0) {
      table.splice(bootRowIndex, 0, ...preloadsToAdd)
    }
  }

  return { removed, added, safeMode }
}
