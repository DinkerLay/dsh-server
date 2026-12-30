import type { Context } from '@deepseek-ai/cordis'
import type { QuotaConcurrencyManager } from '@dsh-server/quota'
import type { DshServerStore, LlmProviderId } from '@dsh-server/storage-pg'
import {
  getCurrentUserContext,
  runWithUserContext,
  unwrapCordisService,
  type UserRequestContext,
} from './user-context.js'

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

interface CredentialServiceLike {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
  describe(ref: string): Promise<{ configured: boolean; source?: string; writable: boolean }>
  readRecord(key: string): Promise<{ kind: string; key?: string; env?: Record<string, string>; payload?: unknown } | undefined>
  describeRecord?(key: string): Promise<{ configured: boolean; kind?: string; writable: boolean }>
}

/**
 * Install the multi-tenant BYOK Credential & LLM Stream Bridge:
 *
 * 1. Hooks `ctx.credentials` (`resolve`, `describe`, `readRecord`, `describeRecord`) so
 *    whenever an LLM provider adapter (`dsh-llm-deepseek-api-key`, `dsh-llm-pi-ai` for
 *    Claude/Gemini/OpenAI/OpenAI-compatible) resolves an API key inside a user's execution
 *    context, it receives THAT user's decrypted AES-256-GCM BYOK key (or admin-authorized
 *    platform fallback key) — with ZERO cross-user contamination and ZERO mutation of host files.
 * 2. Hooks DSH 0.4.0's `llm/stream` waterfall to:
 *    - Resolve the session owner and bind `AsyncLocalStorage` user context before the adapter runs.
 *    - Enforce real `dailyTokenLimit` & `dailyRequestLimit` budgets before upstream LLM I/O.
 *    - Stream every chunk through untouched (100% native real-time streaming) while capturing
 *      authoritative `usage` chunks (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`,
 *      `outputTokens`) and persisting real token consumption to PostgreSQL `usage_logs`.
 */
export function installLlmByokBridge(
  ctx: Context,
  store: DshServerStore,
  quota: QuotaConcurrencyManager,
): void {
  const resolveForCurrentUser = async (
    provider: LlmProviderId,
  ): Promise<{ apiKey: string; scope: 'user' | 'platform'; baseUrl: string; defaultModel: string } | null | undefined> => {
    const reqCtx = getCurrentUserContext()
    if (!reqCtx) return undefined // outside user execution context -> defer to host credentials
    const resolved = await store.resolveEffectiveProviderKey(reqCtx.user.id, provider)
    if (resolved) {
      return {
        apiKey: resolved.apiKey,
        scope: resolved.scope,
        baseUrl: resolved.baseUrl,
        defaultModel: resolved.defaultModel,
      }
    }
    // Non-admins without platform key permission must NEVER fall back to host `.credentials.yaml` / env
    if (reqCtx.user.role !== 'admin' && !reqCtx.quota.allowPlatformKeys) {
      return null
    }
    return undefined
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
        return origDescribeRecord(key)
      }
    }

    credCtx.effect(() => () => {
      creds.resolve = origResolve
      if (origDescribe) creds.describe = origDescribe
      if (origReadRecord) creds.readRecord = origReadRecord
      if (origDescribeRecord) creds.describeRecord = origDescribeRecord
    })
  }

  const injectFn = (ctx as unknown as { inject?: (deps: string[], cb: (c: Context) => void) => void }).inject
  if (typeof injectFn === 'function') {
    injectFn.call(ctx, ['credentials'], installCredentialHook)
  }

  // ── 2. Hook `llm/stream` waterfall for user binding, budget gate & real token accounting ──
  const on = (
    ctx as unknown as {
      on?: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => () => void
    }
  ).on
  if (typeof on !== 'function') return

  on.call(
    ctx,
    'llm/stream',
    (options: GenerateOptionsLike, next: () => AsyncIterable<StreamChunkLike>): AsyncIterable<StreamChunkLike> => {
      async function* wrappedStream(): AsyncGenerator<StreamChunkLike> {
        const startedAt = Date.now()
        let reqCtx: UserRequestContext | undefined = getCurrentUserContext()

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

        // Enforce daily request & real token budget before hitting upstream LLM API
        if (reqCtx && reqCtx.user.role !== 'admin') {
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

        const innerStream = reqCtx
          ? runWithUserContext(
              { ...reqCtx, sessionId: options?.sessionId ?? reqCtx.sessionId, provider: options?.provider },
              () => next(),
            )
          : next()

        // Note: pull each chunk inside `runWithUserContext` so lazy async generators
        // inside adapters (`resolveAuth`, `credentialStoreFrom.read`) always see this user!
        const iterator = innerStream[Symbol.asyncIterator]()
        try {
          while (true) {
            const step = reqCtx
              ? await runWithUserContext(
                  { ...reqCtx, sessionId: options?.sessionId ?? reqCtx.sessionId, provider: options?.provider },
                  () => iterator.next(),
                )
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
              // Some adapters emit cumulative usage chunks; keep max observed per call
              if (inTok > promptTokens) promptTokens = inTok
              if (outTok > completionTokens) completionTokens = outTok
            }
            yield chunk
          }
        } finally {
          if (reqCtx && (promptTokens > 0 || completionTokens > 0)) {
            const totalTokens = promptTokens + completionTokens
            quota.bumpCachedUsage(reqCtx.user.id, 0, totalTokens)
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
              .catch(() => {})
          }
        }
      }

      return wrappedStream()
    },
    { prepend: true },
  )
}
