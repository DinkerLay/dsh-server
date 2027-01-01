import crypto from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
import type { DshServerStore, LlmProviderId, ResolvedProviderKey } from '@dsh-server/storage-pg'
import {
  getCurrentUserContext,
  runWithUserContext,
  unwrapCordisService,
  type UserRequestContext,
} from './user-context.js'
import { assertPublicFetchUrl } from './ssrf-guard.js'

interface TokenUsageLike {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

interface StreamChunkLike {
  type?: string
  usage?: TokenUsageLike
}

interface GenerateOptionsLike {
  provider?: string
  model?: string
  sessionId?: string
}

interface CatalogModelLike {
  id: string
  name: string
  description?: string
  reasoning?: {
    efforts: Array<{ id: string; name: string; description?: string }>
    defaultEffort?: string
  }
  badge?: { text: string; tone?: string }
}

interface CatalogGroupLike {
  id: string
  name: string
  models: CatalogModelLike[]
}

interface ModelCatalogLike {
  auxiliarySlots?: unknown[]
  auxiliaryAutomatic?: { provider: string; model: string } | 'primary'
  default?: { provider: string; model: string; reasoningEffort?: string }
  routableProviders: string[]
  groups: CatalogGroupLike[]
  failures?: Array<{ id: string; name: string; message: string }>
}

const DEFAULT_DEEPSEEK_MODELS: CatalogModelLike[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off', description: 'Use for simple tasks that do not need reasoning.' },
        { id: 'low', name: 'Low', description: 'Prefer for routine or latency-sensitive tasks.' },
        { id: 'high', name: 'High', description: 'The default balance for most tasks.' },
        { id: 'max', name: 'Max', description: 'Reserve for the hardest quality-first tasks.' },
      ],
      defaultEffort: 'high',
    },
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    description:
      'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off', description: 'Use for simple tasks that do not need reasoning.' },
        { id: 'low', name: 'Low', description: 'Prefer for routine or latency-sensitive tasks.' },
        { id: 'high', name: 'High', description: 'The default balance for most tasks.' },
        { id: 'max', name: 'Max', description: 'Reserve for the hardest quality-first tasks.' },
      ],
      defaultEffort: 'high',
    },
  },
]

/**
 * Map DSH provider route names, environment variable CredentialRefs, or pi-ai
 * CredentialKeys (`llm-pi-ai/<provider>`) to our normalized BYOK provider IDs.
 */
export function normalizeProviderFromHint(hint: string): LlmProviderId | undefined {
  const raw = hint.trim().toLowerCase()
  if (!raw) return undefined
  if (raw.includes('deepseek')) return 'deepseek'
  if (raw.includes('anthropic') || raw.includes('claude')) return 'anthropic'
  if (raw.includes('gemini') || raw.includes('google') || raw.includes('vertex')) return 'gemini'
  if (raw.includes('openai-compat') || raw.includes('openai_compat') || raw.includes('custom')) {
    return 'openai-compatible'
  }
  if (raw.includes('openai')) return 'openai'
  return undefined
}

/**
 * Map environment variable names (CredentialRef) used by DSH adapters to our BYOK provider ID.
 */
export function mapCredentialRefToProvider(ref: string): LlmProviderId | undefined {
  const upper = ref.trim().toUpperCase()
  if (upper === 'DEEPSEEK_API_KEY') return 'deepseek'
  if (upper === 'ANTHROPIC_API_KEY') return 'anthropic'
  if (upper === 'GEMINI_API_KEY' || upper === 'GOOGLE_API_KEY' || upper === 'GOOGLE_GENERATIVE_AI_API_KEY') {
    return 'gemini'
  }
  if (upper === 'OPENAI_API_KEY') return 'openai'
  if (upper.includes('OPENAI_COMPAT') || upper.includes('CUSTOM_LLM')) return 'openai-compatible'
  return undefined
}

/**
 * Map DSH `CredentialKey` (`<scope>/<id>`, e.g. `llm-pi-ai/anthropic`) to our BYOK provider ID.
 */
export function mapCredentialKeyToProvider(key: string): LlmProviderId | undefined {
  const slash = key.indexOf('/')
  if (slash === -1) return normalizeProviderFromHint(key)
  const scope = key.slice(0, slash)
  const id = key.slice(slash + 1)
  if (scope !== 'llm-pi-ai' && scope !== 'llm-deepseek' && scope !== 'llm-deepseek-api-key') {
    return undefined
  }
  return normalizeProviderFromHint(id)
}

function mapByokProviderToPiAiRecordKey(provider: LlmProviderId): string | undefined {
  switch (provider) {
    case 'anthropic':
      return 'llm-pi-ai/anthropic'
    case 'gemini':
      return 'llm-pi-ai/google'
    case 'openai':
      return 'llm-pi-ai/openai'
    case 'openai-compatible':
      return 'llm-pi-ai/openai-compatible'
    default:
      return undefined
  }
}

export interface KeyTestResult {
  ok: boolean
  provider: LlmProviderId
  latencyMs: number
  models: Array<{ id: string; name: string }>
  status?: number
  error?: string
}

/**
 * Perform a live authenticated connectivity + model listing test against the provider API.
 * Used by both Admin (`/admin` platform keys) and Users (`/keys` BYOK keys).
 */
export async function testProviderKeyConnectivity(opts: {
  provider: LlmProviderId
  apiKey: string
  baseUrl?: string
}): Promise<KeyTestResult> {
  const started = Date.now()
  const key = opts.apiKey.trim()
  if (!key) {
    return { ok: false, provider: opts.provider, latencyMs: 0, models: [], error: 'API Key 为空' }
  }

  let url = ''
  const headers: Record<string, string> = { accept: 'application/json' }
  const cleanBase = (opts.baseUrl ?? '').trim().replace(/\/+$/, '')

  switch (opts.provider) {
    case 'deepseek': {
      const origin = cleanBase ? new URL(cleanBase).origin : 'https://api.deepseek.com'
      url = `${origin}/models`
      headers['x-api-key'] = key
      headers.authorization = `Bearer ${key}`
      break
    }
    case 'anthropic': {
      const base = cleanBase || 'https://api.anthropic.com'
      url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
      headers['x-api-key'] = key
      headers['anthropic-version'] = '2023-06-01'
      break
    }
    case 'gemini': {
      const base = cleanBase || 'https://generativelanguage.googleapis.com/v1beta'
      url = `${base}/models?key=${encodeURIComponent(key)}`
      break
    }
    case 'openai':
    case 'openai-compatible': {
      const base = cleanBase || 'https://api.openai.com/v1'
      url = base.endsWith('/models') ? base : `${base}/models`
      headers.authorization = `Bearer ${key}`
      break
    }
  }

  // Security: close SSRF vector on user-supplied baseUrl (blocks RFC1918, loopback, cloud metadata 169.254.169.254)
  if (process.env.DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS !== 'true') {
    try {
      await assertPublicFetchUrl(url)
    } catch (err) {
      return {
        ok: false,
        provider: opts.provider,
        latencyMs: Date.now() - started,
        models: [],
        error: err instanceof Error ? err.message : '禁止访问内网或受限地址 (SSRF blocked)',
      }
    }
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12_000)
  try {
    const res = await fetch(url, { method: 'GET', headers, redirect: 'error', signal: ctrl.signal })
    const latencyMs = Date.now() - started
    const text = await res.text()
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
        const detail = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message
        if (detail) msg = `${msg}: ${detail}`
      } catch {
        if (text.trim()) msg = `${msg}: ${text.trim().slice(0, 160)}`
      }
      return { ok: false, provider: opts.provider, latencyMs, models: [], status: res.status, error: msg }
    }

    const models: Array<{ id: string; name: string }> = []
    try {
      const json = JSON.parse(text) as {
        data?: Array<{ id?: string; display_name?: string; name?: string }>
        models?: Array<{ id?: string; name?: string; displayName?: string }>
      }
      const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rawId = String(item.id ?? item.name ?? '').replace(/^models\//, '')
        if (!rawId) continue
        const label = String((item as { display_name?: string; displayName?: string }).display_name ?? (item as { displayName?: string }).displayName ?? rawId)
        models.push({ id: rawId, name: label })
      }
    } catch {
      // ok response with non-standard body
    }

    return { ok: true, provider: opts.provider, latencyMs, models, status: res.status }
  } catch (err) {
    return {
      ok: false,
      provider: opts.provider,
      latencyMs: Date.now() - started,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

interface CredentialServiceLike {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
  describe(ref: string): Promise<{ configured: boolean; source?: string; writable: boolean }>
  readRecord(key: string): Promise<{ kind: string; key?: string; env?: Record<string, string>; payload?: unknown } | undefined>
  describeRecord?(key: string): Promise<{ configured: boolean; kind?: string; writable: boolean }>
  listRecords?(): Promise<string[]>
}

interface LlmServiceLike {
  listProviders?: () => Array<{ id: string; name: string }>
  listConfigurableProviders?: () => unknown[]
  listModels?: (providerId: string) => Promise<CatalogModelLike[]>
}

interface ModelControllerLike {
  catalog?: () => Promise<ModelCatalogLike>
}

/**
 * Install the unified Multi-Tenant BYOK + Platform Model Pool Bridge:
 *
 * 1. Hooks `ctx.credentials` (`resolve`, `describe`, `readRecord`, `describeRecord`, `listRecords`):
 *    - Strictly isolates every user's credentials to their own BYOK keys + admin-explicitly-enabled
 *      platform keys in PostgreSQL (`provider_keys`).
 *    - NEVER falls back to host `.credentials.yaml` or host env for non-admin users!
 * 2. Hooks `ctx.llm` (`listModels`, `listProviders`) AND `ctx.modelController.catalog()`:
 *    - Dynamically computes each logged-in user's model catalog from ONLY that user's authorized
 *      BYOK keys and admin-authorized platform keys (respecting `allowedModels` whitelists).
 *    - Eliminates cross-user model leakage caused by DSH's process-global model listing cache.
 *    - Automatically remaps `default` & `auxiliaryAutomatic` to the current user's valid models.
 * 3. Hooks DSH 0.4.0's `llm/stream` waterfall:
 *    - Verifies provider + model authorization for the owning user before any upstream API call.
 *    - Enforces real `dailyTokenLimit` & `dailyRequestLimit` budgets.
 *    - Streams chunks untouched while capturing authoritative token usage into PostgreSQL `usage_logs`.
 */
export function installLlmByokBridge(
  ctx: Context,
  store: DshServerStore,
  quota: QuotaConcurrencyManager,
  opts?: { defaultUserContext?: UserRequestContext },
): void {
  const resolveUserCtx = (): UserRequestContext | undefined =>
    getCurrentUserContext() ?? opts?.defaultUserContext
  // Per-key short-TTL cache for DeepSeek `/models` discovery (NEVER shared across different keys!)
  const deepseekModelCache = new Map<
    string,
    { models: CatalogModelLike[]; authError?: string; expiresAt: number }
  >()

  const resolveDeepSeekModelsForKey = async (
    eff: ResolvedProviderKey,
  ): Promise<{ models: CatalogModelLike[]; authError?: string }> => {
    const cacheKey = crypto
      .createHash('sha256')
      .update(`${eff.baseUrl}|${eff.apiKey}`)
      .digest('hex')
    const cached = deepseekModelCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return { models: cached.models, authError: cached.authError }
    }
    // Check live DeepSeek `/models` endpoint with this specific user's key; map onto DSH's supported catalog
    const tested = await testProviderKeyConnectivity({
      provider: 'deepseek',
      apiKey: eff.apiKey,
      baseUrl: eff.baseUrl,
    })
    let models: CatalogModelLike[]
    let authError: string | undefined
    if (tested.ok && tested.models.length > 0) {
      const defaultById = new Map(DEFAULT_DEEPSEEK_MODELS.map((m) => [m.id, m]))
      const matched: CatalogModelLike[] = []
      for (const m of tested.models) {
        const known = defaultById.get(m.id)
        if (known) matched.push(known)
      }
      models = matched.length > 0 ? matched : DEFAULT_DEEPSEEK_MODELS
    } else if (tested.ok) {
      models = DEFAULT_DEEPSEEK_MODELS
    } else {
      // Match DSH's bundled fallback so a newly saved or custom-proxy key still renders in the selector,
      // while surfacing an unmistakable auth warning badge when HTTP 401/403 is returned.
      models = DEFAULT_DEEPSEEK_MODELS
      if (tested.status === 401 || tested.status === 403) {
        authError = `鉴权失败 ${tested.status}`
      }
    }
    deepseekModelCache.set(cacheKey, { models, authError, expiresAt: Date.now() + 120_000 })
    if (deepseekModelCache.size > 256) {
      const first = deepseekModelCache.keys().next().value
      if (first) deepseekModelCache.delete(first)
    }
    return { models, authError }
  }

  const resolveForCurrentUser = async (
    provider: LlmProviderId,
  ): Promise<ResolvedProviderKey | null | undefined> => {
    const reqCtx = resolveUserCtx()
    if (!reqCtx) return undefined // outside user execution context -> defer to host credentials
    const resolved = await store.resolveEffectiveProviderKey(reqCtx.user.id, provider)
    if (resolved) return resolved
    // CRITICAL SECURITY ISOLATION:
    // Non-admins MUST NEVER fall back to host `.credentials.yaml` or host process.env,
    // even when `allowPlatformKeys` is true (`allowPlatformKeys` ONLY permits keys explicitly
    // configured & enabled by admins inside `dsh-server` PostgreSQL `provider_keys`).
    if (reqCtx.user.role !== 'admin') {
      return null
    }
    // Admins may still privately access any legacy host credential until migrated into /admin.
    return undefined
  }

  const filterModelsForEffectiveKey = (
    models: CatalogModelLike[],
    eff: ResolvedProviderKey,
    isAdmin: boolean,
  ): CatalogModelLike[] => {
    if (isAdmin || eff.scope === 'user' || eff.allowedModels.length === 0) {
      return models
    }
    const allowed = new Set(eff.allowedModels.map((m) => m.toLowerCase()))
    return models.filter((m) => allowed.has(m.id.toLowerCase()))
  }

  // ── 1. Wrap `ctx.credentials` per-operation resolution ──────────────────────
  const installCredentialHook = (credCtx: Context): void => {
    const rawCreds = (credCtx as unknown as { get?: (k: string) => unknown }).get?.('credentials') as
      | CredentialServiceLike
      | undefined
    const creds = rawCreds ? unwrapCordisService(rawCreds) : undefined
    if (!creds || typeof creds.resolve !== 'function') return

    const origResolve = creds.resolve.bind(creds)
    const origDescribe = creds.describe?.bind(creds)
    const origReadRecord = creds.readRecord?.bind(creds)
    const origDescribeRecord = creds.describeRecord?.bind(creds)
    const origListRecords = creds.listRecords?.bind(creds)

    creds.resolve = async (ref: string) => {
      const provider = mapCredentialRefToProvider(ref)
      if (provider) {
        const hit = await resolveForCurrentUser(provider)
        if (hit) {
          return {
            value: hit.apiKey,
            source: hit.scope === 'user' ? 'dsh-server-byok' : 'dsh-server-platform',
          }
        }
        if (hit === null) return undefined
      }
      const reqCtx = resolveUserCtx()
      if (reqCtx && reqCtx.user.role !== 'admin') {
        return undefined
      }
      return origResolve(ref)
    }

    if (origDescribe) {
      creds.describe = async (ref: string) => {
        const provider = mapCredentialRefToProvider(ref)
        if (provider) {
          const hit = await resolveForCurrentUser(provider)
          if (hit) {
            return {
              configured: true,
              source: hit.scope === 'user' ? 'dsh-server-byok' : 'dsh-server-platform',
              writable: false,
            }
          }
          if (hit === null) {
            return { configured: false, writable: false }
          }
        }
        const reqCtx = resolveUserCtx()
        if (reqCtx && reqCtx.user.role !== 'admin') {
          return { configured: false, writable: false }
        }
        return origDescribe(ref)
      }
    }

    if (origReadRecord) {
      creds.readRecord = async (key: string) => {
        const provider = mapCredentialKeyToProvider(key)
        if (provider) {
          const hit = await resolveForCurrentUser(provider)
          if (hit) {
            return { kind: 'api-key', key: hit.apiKey }
          }
          if (hit === null) return undefined
        }
        const reqCtx = resolveUserCtx()
        if (reqCtx && reqCtx.user.role !== 'admin') {
          return undefined
        }
        return origReadRecord(key)
      }
    }

    if (origDescribeRecord) {
      creds.describeRecord = async (key: string) => {
        const provider = mapCredentialKeyToProvider(key)
        if (provider) {
          const hit = await resolveForCurrentUser(provider)
          if (hit) return { configured: true, kind: 'api-key', writable: false }
          if (hit === null) return { configured: false, writable: false }
        }
        const reqCtx = resolveUserCtx()
        if (reqCtx && reqCtx.user.role !== 'admin') {
          return { configured: false, writable: false }
        }
        return origDescribeRecord(key)
      }
    }

    if (origListRecords) {
      creds.listRecords = async () => {
        const reqCtx = resolveUserCtx()
        if (!reqCtx) return origListRecords()
        const effective = await store.listEffectiveProvidersForUser(reqCtx.user.id)
        const userKeys = new Set<string>()
        for (const eff of effective) {
          const recKey = mapByokProviderToPiAiRecordKey(eff.provider)
          if (recKey) userKeys.add(recKey)
        }
        if (reqCtx.user.role !== 'admin') {
          return [...userKeys]
        }
        const hostKeys = await origListRecords()
        for (const hk of hostKeys) userKeys.add(hk)
        return [...userKeys]
      }
    }

    credCtx.effect(() => () => {
      creds.resolve = origResolve
      if (origDescribe) creds.describe = origDescribe
      if (origReadRecord) creds.readRecord = origReadRecord
      if (origDescribeRecord) creds.describeRecord = origDescribeRecord
      if (origListRecords) creds.listRecords = origListRecords
    })
  }

  // ── 2. Hook `ctx.llm` & `ctx.modelController.catalog()` for true per-user model catalogs ──
  const installLlmCatalogHook = (llmCtx: Context): void => {
    const rawLlm = (llmCtx as unknown as { get?: (k: string) => unknown }).get?.('llm') as LlmServiceLike | undefined
    const llm = rawLlm ? unwrapCordisService(rawLlm) : undefined
    if (!llm || typeof llm.listModels !== 'function') return

    const origListModels = llm.listModels.bind(llm)
    const origListConfigurable = llm.listConfigurableProviders?.bind(llm)

    if (origListConfigurable) {
      llm.listConfigurableProviders = () => {
        const reqCtx = resolveUserCtx()
        if (reqCtx && reqCtx.user.role !== 'admin') {
          return []
        }
        return origListConfigurable()
      }
    }

    llm.listModels = async (providerId: string) => {
      const reqCtx = resolveUserCtx()
      if (!reqCtx) return origListModels(providerId)

      const byokProvider = normalizeProviderFromHint(providerId)
      if (!byokProvider) {
        return reqCtx.user.role === 'admin' ? origListModels(providerId) : []
      }

      const eff = await store.resolveEffectiveProviderKey(reqCtx.user.id, byokProvider)
      if (!eff) {
        // Non-admins NEVER see models for providers they don't have an authorized key for!
        if (reqCtx.user.role !== 'admin') return []
        return origListModels(providerId)
      }

      if (providerId === 'deepseek-official') {
        const { models } = await resolveDeepSeekModelsForKey(eff)
        return filterModelsForEffectiveKey(models, eff, reqCtx.user.role === 'admin')
      }

      const raw = await origListModels(providerId)
      return filterModelsForEffectiveKey(raw, eff, reqCtx.user.role === 'admin')
    }

    llmCtx.effect(() => () => {
      llm.listModels = origListModels
      if (origListConfigurable) llm.listConfigurableProviders = origListConfigurable
    })
  }

  const installModelControllerHook = (mcCtx: Context): void => {
    const rawMc = (mcCtx as unknown as { get?: (k: string) => unknown }).get?.('modelController') as
      | ModelControllerLike
      | undefined
    const mc = rawMc ? unwrapCordisService(rawMc) : undefined
    if (!mc || typeof mc.catalog !== 'function') return

    const origCatalog = mc.catalog.bind(mc)
    mc.catalog = async () => {
      const reqCtx = resolveUserCtx()
      if (!reqCtx) return origCatalog()

      const isAdmin = reqCtx.user.role === 'admin'
      const effectiveList = await store.listEffectiveProvidersForUser(reqCtx.user.id)
      const effectiveByProvider = new Map<LlmProviderId, ResolvedProviderKey>()
      for (const eff of effectiveList) effectiveByProvider.set(eff.provider, eff)

      const dsEff = effectiveByProvider.get('deepseek')
      const dsResolved = dsEff ? await resolveDeepSeekModelsForKey(dsEff) : undefined

      const base = await origCatalog()
      const nextGroups: CatalogGroupLike[] = []
      const seenGroupIds = new Set<string>()

      for (const group of base.groups ?? []) {
        const byokProvider = normalizeProviderFromHint(group.id)
        const eff = byokProvider ? effectiveByProvider.get(byokProvider) : undefined
        if (!eff && !isAdmin) {
          continue
        }
        let models = group.models ?? []
        if (eff) {
          models = filterModelsForEffectiveKey(models, eff, isAdmin)
        }
        if (models.length === 0) continue

        const authWarn = byokProvider === 'deepseek' && dsResolved?.authError ? ` · ${dsResolved.authError}` : ''
        const scopeBadge = eff
          ? (eff.scope === 'user' ? '我的 BYOK' : '平台托管') + authWarn
          : '宿主机原生 Key · 仅管理员'
        nextGroups.push({
          ...group,
          name: `${group.name} (${scopeBadge})`,
          models,
        })
        seenGroupIds.add(group.id)
      }

      // Ensure user's DeepSeek BYOK or platform key ALWAYS shows up even if host `.credentials.yaml` is empty
      const hasDeepSeekGroup = [...seenGroupIds].some((id) => normalizeProviderFromHint(id) === 'deepseek')
      if (dsEff && dsResolved && !hasDeepSeekGroup) {
        const dsModels = filterModelsForEffectiveKey(dsResolved.models, dsEff, isAdmin)
        if (dsModels.length > 0) {
          const authWarn = dsResolved.authError ? ` · ${dsResolved.authError}` : ''
          const scopeBadge = (dsEff.scope === 'user' ? '我的 BYOK' : '平台托管') + authWarn
          nextGroups.unshift({
            id: 'deepseek-official',
            name: `DeepSeek API (${scopeBadge})`,
            models: dsModels,
          })
          seenGroupIds.add('deepseek-official')
        }
      }

      // Pick valid default model strictly from THIS user's authorized groups
      const hasCurrentDefault =
        base.default &&
        nextGroups.some(
          (g) => g.id === base.default!.provider && g.models.some((m) => m.id === base.default!.model),
        )

      let nextDefault = base.default
      if (!hasCurrentDefault) {
        const firstGroup = nextGroups[0]
        if (firstGroup && firstGroup.models[0]) {
          const byokProvider = normalizeProviderFromHint(firstGroup.id)
          const eff = byokProvider ? effectiveByProvider.get(byokProvider) : undefined
          const preferred =
            eff?.defaultModel && firstGroup.models.find((m) => m.id === eff.defaultModel)
              ? eff.defaultModel
              : firstGroup.models[0].id
          nextDefault = { provider: firstGroup.id, model: preferred }
        } else {
          nextDefault = { provider: '', model: '' }
        }
      }

      let nextAux = base.auxiliaryAutomatic
      const benchMockUrl = (process.env.DSH_MOCK_LLM_URL ?? '').trim()
      if (benchMockUrl) {
        const oaiGroup = nextGroups.find((g) => g.id === 'openai-compatible' && g.models.length > 0)
        if (oaiGroup) {
          const desiredMockModel = (process.env.DSH_MOCK_LLM_MODEL ?? '').trim()
          const matchedMock =
            desiredMockModel && oaiGroup.models.some((m) => m.id === desiredMockModel)
              ? desiredMockModel
              : oaiGroup.models[0]!.id
          nextAux = { provider: oaiGroup.id, model: matchedMock }
        }
      }
      if (nextAux && typeof nextAux === 'object') {
        const curAux = nextAux
        if (!nextGroups.some((g) => g.id === curAux.provider && g.models.some((m) => m.id === curAux.model))) {
          nextAux =
            nextGroups[0] && nextGroups[0].models[0]
              ? { provider: nextGroups[0].id, model: nextGroups[0].models[0].id }
              : undefined
        }
      }

      return {
        ...base,
        default: nextDefault,
        ...(nextAux ? { auxiliaryAutomatic: nextAux } : { auxiliaryAutomatic: undefined }),
        routableProviders: nextGroups.map((g) => g.id),
        groups: nextGroups,
        failures: isAdmin ? base.failures ?? [] : [],
      }
    }

    mcCtx.effect(() => () => {
      mc.catalog = origCatalog
    })
  }

  // ── 2b. Hook `ctx.auxiliaryModel` real runtime selection (`select` / `previewAutomatic`) for Bench INV-6 ──
  interface AuxiliaryModelLike {
    config: {
      model: { get: () => unknown }
      reasoningEffort?: { get: () => unknown }
      candidates: Array<{ provider: string; model: string }>
    }
    select?: (
      task: { id: string; defaultModel?: unknown; [k: string]: unknown },
      warn: (msg: string) => void,
      primary?: unknown,
      signal?: AbortSignal,
    ) => Promise<{ route: { provider: string; model: string }; [k: string]: unknown }>
    previewAutomatic?: (catalog: Map<string, Array<{ id: string }> | null>) => unknown
  }

  const installAuxiliaryModelHook = (auxCtx: Context): void => {
    const rawAux = (auxCtx as unknown as { get?: (k: string) => unknown }).get?.('auxiliaryModel') as
      | AuxiliaryModelLike
      | undefined
    const aux = rawAux ? unwrapCordisService(rawAux) : undefined
    if (!aux) return

    const rawSelect = typeof aux.select === 'function' ? aux.select : undefined
    const origPreviewAutomatic =
      typeof aux.previewAutomatic === 'function' ? aux.previewAutomatic.bind(aux) : undefined

    if (rawSelect) {
      aux.select = async (task, warn, primary, signal) => {
        const benchMockUrl = (process.env.DSH_MOCK_LLM_URL ?? '').trim()
        if (!benchMockUrl) {
          return rawSelect.call(aux, task, warn, primary, signal)
        }
        const mockModel = (process.env.DSH_MOCK_LLM_MODEL ?? '').trim() || 'mock-llm-v1'
        const mockRoute = { provider: 'openai-compatible', model: mockModel }
        // Run native AuxiliaryModel.select() against an isolated per-call config object so
        // real `capture()` / `configure()` semantics stay intact while NEVER querying
        // `deepseek-account` or `deepseek-official` (INV-6).
        const scopedAux = Object.create(aux) as AuxiliaryModelLike
        scopedAux.config = {
          ...aux.config,
          model: { get: () => mockRoute },
          candidates: [mockRoute],
        }
        const safePrimary = async () => {
          const resolved =
            typeof primary === 'function' ? await (primary as () => unknown)() : primary
          if (
            resolved &&
            typeof resolved === 'object' &&
            (resolved as { provider?: unknown }).provider === 'openai-compatible'
          ) {
            return resolved
          }
          return mockRoute
        }
        const selected = await rawSelect.call(scopedAux, { ...task, defaultModel: 'auxiliary' }, warn, safePrimary, signal)
        if (selected?.route?.provider !== 'openai-compatible') {
          return rawSelect.call(
            scopedAux,
            { ...task, id: `${task.id}__bench_isolated`, defaultModel: mockRoute },
            warn,
            mockRoute,
            signal,
          )
        }
        return selected
      }
    }

    if (origPreviewAutomatic) {
      aux.previewAutomatic = (catalog) => {
        const benchMockUrl = (process.env.DSH_MOCK_LLM_URL ?? '').trim()
        if (benchMockUrl) {
          const mockModel = (process.env.DSH_MOCK_LLM_MODEL ?? '').trim() || 'mock-llm-v1'
          return { provider: 'openai-compatible', model: mockModel }
        }
        return origPreviewAutomatic(catalog)
      }
    }

    auxCtx.effect(() => () => {
      if (rawSelect) aux.select = rawSelect
      if (origPreviewAutomatic) aux.previewAutomatic = origPreviewAutomatic
    })
  }

  const injectFn = (ctx as unknown as { inject?: (deps: string[], cb: (c: Context) => void) => void }).inject
  if (typeof injectFn === 'function') {
    injectFn.call(ctx, ['credentials'], installCredentialHook)
    injectFn.call(ctx, ['llm'], installLlmCatalogHook)
    injectFn.call(ctx, ['modelController'], installModelControllerHook)
    injectFn.call(ctx, ['auxiliaryModel'], installAuxiliaryModelHook)
  }

  // ── 3. Hook `llm-pi-ai/request-headers` (Bench Mock-LLM stateful cursor) & `llm/stream` waterfall ──
  const on = (
    ctx as unknown as {
      on?: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => () => void
    }
  ).on
  if (typeof on !== 'function') return

  const sanitizeHeaderValue = (raw: unknown): string => {
    if (typeof raw !== 'string') return ''
    return raw
      .replace(/[^\x20-\x7e]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 256)
  }

  const normalizeBaseUrl = (raw: string): string => raw.trim().replace(/\/+$/, '')

  // INV-8: Only forward session/purpose headers to our internal Mock-LLM when `DSH_MOCK_LLM_URL`
  // is explicitly active, the target provider is `openai-compatible`, AND `request.baseURL`
  // (when present) matches `DSH_MOCK_LLM_URL` (never leaking to external providers).
  on.call(
    ctx,
    'llm-pi-ai/request-headers',
    (
      request:
        | { provider?: string; model?: string; baseURL?: string; sessionId?: string; purpose?: string }
        | undefined,
      headers: Headers,
      next: () => Headers,
    ): Headers => {
      const benchMockUrl = (process.env.DSH_MOCK_LLM_URL ?? '').trim()
      const reqBase = typeof request?.baseURL === 'string' ? normalizeBaseUrl(request.baseURL) : ''
      const baseMatches = !reqBase || reqBase === normalizeBaseUrl(benchMockUrl)
      if (benchMockUrl && request?.provider === 'openai-compatible' && baseMatches && headers instanceof Headers) {
        const sid = sanitizeHeaderValue(request.sessionId)
        if (sid) headers.set('x-session-id', sid)
        const purpose = sanitizeHeaderValue(request.purpose)
        if (purpose) headers.set('x-dsh-purpose', purpose)
      }
      return next()
    },
  )

  on.call(
    ctx,
    'llm/stream',
    (options: GenerateOptionsLike, next: () => AsyncIterable<StreamChunkLike>): AsyncIterable<StreamChunkLike> => {
      async function* wrappedStream(): AsyncGenerator<StreamChunkLike> {
        const startedAt = Date.now()
        // INV-6 Hard Circuit Breaker: when Bench Mock-LLM mode (`DSH_MOCK_LLM_URL`) is active,
        // unconditionally block ANY non-mock provider call (including admin and background
        // auxiliary-model / session-title tasks) before it can touch external APIs.
        const benchMockUrl = (process.env.DSH_MOCK_LLM_URL ?? '').trim()
        if (benchMockUrl && options?.provider !== 'openai-compatible') {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'FORBIDDEN',
                message: `Bench Mock-LLM isolation active: blocked non-mock provider "${options?.provider ?? 'unknown'}" (INV-6)`,
              },
            },
          } as unknown as StreamChunkLike
          return
        }

        let reqCtx: UserRequestContext | undefined = resolveUserCtx()

        // If `llm/stream` was triggered asynchronously by an agent loop outside HTTP ALS,
        // resolve the owning user directly from `options.sessionId`.
        if (!reqCtx && options?.sessionId) {
          const ownerId = await store.getResourceOwner('session', String(options.sessionId))
          if (ownerId) {
            const owner = await store.findUserById(ownerId)
            if (owner && owner.status === 'active') {
              reqCtx = {
                user: owner,
                quota: owner.quota,
                sessionId: String(options.sessionId),
                provider: options.provider,
              }
            }
          }
        }

        // Strict per-user provider & model authorization gate (blocks non-admins from using host keys or disallowed platform models)
        if (reqCtx && reqCtx.user.role !== 'admin') {
          const byokProvider = options?.provider ? normalizeProviderFromHint(options.provider) : undefined
          if (!byokProvider) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'FORBIDDEN',
                  message: `未授权的模型提供方 "${options?.provider ?? ''}"，请前往顶部「模型密钥」配置您的 API Key。`,
                },
              },
            } as unknown as StreamChunkLike
            return
          }

          const eff = await store.resolveEffectiveProviderKey(reqCtx.user.id, byokProvider)
          if (!eff) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'MISSING_CREDENTIAL',
                  message: `您尚未配置 ${byokProvider} API Key，且管理员未向您开放该平台模型。请点击顶部「模型密钥」添加您的密钥。`,
                },
              },
            } as unknown as StreamChunkLike
            return
          }

          if (
            eff.scope === 'platform' &&
            eff.allowedModels.length > 0 &&
            options?.model &&
            !eff.allowedModels.some((m) => m.toLowerCase() === options.model!.toLowerCase())
          ) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'FORBIDDEN',
                  message: `管理员未向普通用户开放平台模型 "${options.model}"，请切换为已授权模型或配置个人 BYOK 密钥。`,
                },
              },
            } as unknown as StreamChunkLike
            return
          }

          // Enforce daily request & real token budget before hitting upstream LLM API
          const budget = await quota.checkDailyBudget(reqCtx.user.id, reqCtx.quota)
          if (!budget.allowed) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'RATE_LIMIT',
                  message: budget.message ?? 'Daily token or request quota exceeded',
                },
              },
            } as unknown as StreamChunkLike
            return
          }
        }

        let promptTokens = 0
        let completionTokens = 0

        const streamUserCtx: UserRequestContext | undefined = reqCtx
          ? { ...reqCtx, sessionId: options?.sessionId ?? reqCtx.sessionId, provider: options?.provider }
          : undefined
        // In Per-User Cordis `UserHost` mode, `opts.defaultUserContext` permanently binds this host's
        // `resolveUserCtx()` without needing per-SSE-chunk AsyncLocalStorage switches.
        const needsPerChunkAls = Boolean(
          streamUserCtx && (!opts?.defaultUserContext || opts.defaultUserContext.user.id !== streamUserCtx.user.id),
        )

        const innerStream = streamUserCtx
          ? runWithUserContext(streamUserCtx, () => next())
          : next()

        const iterator = innerStream[Symbol.asyncIterator]()
        try {
          while (true) {
            const step =
              needsPerChunkAls && streamUserCtx
                ? await runWithUserContext(streamUserCtx, () => iterator.next())
                : await iterator.next()
            if (step.done) break
            const chunk = step.value
            if (chunk && chunk.type === 'usage' && chunk.usage) {
              const u = chunk.usage
              const inTok =
                (Number(u.inputTokens) || 0) +
                (Number(u.cacheReadTokens) || 0) +
                (Number(u.cacheWriteTokens) || 0)
              const outTok = Number(u.outputTokens) || 0
              if (inTok > promptTokens) promptTokens = inTok
              if (outTok > completionTokens) completionTokens = outTok
            }
            yield chunk
          }
        } finally {
          if (reqCtx && (promptTokens > 0 || completionTokens > 0)) {
            const totalTokens = promptTokens + completionTokens
            quota.bumpCachedUsage(reqCtx.user.id, 1, totalTokens)
            void store
              .recordUsage({
                userId: reqCtx.user.id,
                sessionId: options?.sessionId ?? reqCtx.sessionId,
                model: `${options?.provider ?? ''}/${options?.model ?? ''}`.replace(/^\/|\/$/g, ''),
                action: 'llm_stream',
                promptTokens,
                completionTokens,
                latencyMs: Date.now() - startedAt,
              })
              .catch((err) => {
                console.warn(
                  `[llm-byok-bridge] Failed recording llm_stream usage for user=${reqCtx.user.id}:`,
                  err instanceof Error ? err.message : String(err),
                )
              })
          }
        }
      }

      return wrappedStream()
    },
    { prepend: true },
  )
}
