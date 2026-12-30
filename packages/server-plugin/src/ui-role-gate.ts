import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import type { UserRole } from '@dsh-server/storage-pg'

/**
 * Leaf client UI plugins that belong exclusively to host administrators
 * (Cordis runtime debugger, plugin/entry customization, global credentials,
 * host settings, host directory pickers, and single-host remote connection).
 *
 * Filtering these from `window.__DSH_BOOT__` for non-admin users prevents
 * admin UI panels from mounting and eliminates noisy 403/forbidden console errors
 * while preserving 100% of chat, workspace, terminal, files, subagents, and approvals.
 */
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
  '@deepseek-ai/dsh-client-ui-directory-picker-browse',
  '@deepseek-ai/dsh-client-ui-directory-picker-native',
  '@deepseek-ai/dsh-host-directory-picker-auto',
  '@deepseek-ai/dsh-client-remote-connection',
  '@deepseek-ai/dsh-client-ui-device-info',
  '@deepseek-ai/dsh-client-ui-entry-customization',
  '@deepseek-ai/dsh-app-cast',
  '@deepseek-ai/dsh-cua-animations',
  '@deepseek-ai/dsh-client-ui-connectors',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-client-hmr',
])

interface BootEntryLike {
  readonly id?: string
  readonly external?: readonly string[]
}

interface BootBatchLike {
  readonly phase?: string
  readonly url?: string
  readonly rev?: string
  readonly entries?: readonly string[]
  readonly [key: string]: unknown
}

interface BootGraphLike {
  readonly entries?: readonly BootEntryLike[]
  readonly batches?: readonly BootBatchLike[]
  readonly [key: string]: unknown
}

/**
 * Filter the `window.__DSH_BOOT__` global injection row in-place (cloning the graph
 * and batch arrays so the shared admin graph is never mutated) when serving an ordinary user.
 *
 * Preserves full DSH `parseBootManifest` invariants:
 * - Never strips an entry that is referenced in `external` by a kept entry.
 * - Filters removed IDs out of every `graph.batches[i].entries` and drops empty batches
 *   along with any `script-preload` / `script-src` row targeting a dropped batch URL.
 */
export function applyUiRoleGate(table: IndexInjection[], role: UserRole): { removed: string[] } {
  if (role === 'admin') return { removed: [] }
  const removedSet = new Set<string>()
  const droppedBatchUrls = new Set<string>()

  for (let i = 0; i < table.length; i++) {
    const row = table[i]
    if (!row || row.kind !== 'global' || row.name !== '__DSH_BOOT__') continue
    const graph = row.value as BootGraphLike | undefined
    if (!graph || !Array.isArray(graph.entries)) continue

    // Fixed-point dependency protection: never remove a package that a kept entry imports via `external`
    const candidatesToRemove = new Set<string>()
    for (const entry of graph.entries) {
      if (entry && typeof entry.id === 'string' && ADMIN_ONLY_CLIENT_PLUGINS.has(entry.id)) {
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
          if (candidatesToRemove.has(ext)) {
            candidatesToRemove.delete(ext)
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
      }
    }
  }

  return { removed: [...removedSet] }
}
