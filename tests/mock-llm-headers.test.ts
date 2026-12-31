import { afterEach, describe, expect, it } from 'vitest'
import { installLlmByokBridge } from '@dsh-server/server-plugin'

type WaterfallListener = (
  request: { provider?: string; model?: string; sessionId?: string; purpose?: string },
  headers: Headers,
  next: () => Headers,
) => Headers

function createHeaderHookHarness() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  const ctx: any = {
    on(event: string, listener: (...args: any[]) => any) {
      const arr = listeners.get(event) ?? []
      arr.push(listener)
      listeners.set(event, arr)
      return () => {}
    },
    inject() {},
    effect() {},
  }
  const store: any = {}
  const quota: any = {}
  installLlmByokBridge(ctx, store, quota)

  const runRequestHeaders = (request: {
    provider?: string
    model?: string
    baseURL?: string
    sessionId?: string
    purpose?: string
  }): Headers => {
    const headers = new Headers()
    const chain = (listeners.get('llm-pi-ai/request-headers') ?? []) as WaterfallListener[]
    let idx = 0
    const next = (): Headers => {
      if (idx >= chain.length) return headers
      const fn = chain[idx++]!
      return fn(request, headers, next)
    }
    return next()
  }

  return { listeners, runRequestHeaders }
}

describe('INV-8: dsh-server mock-llm x-session-id / x-dsh-purpose header bridge & 1M/32k window', () => {
  const origMockUrl = process.env.DSH_MOCK_LLM_URL
  const origCtxWin = process.env.DSH_MOCK_LLM_CONTEXT_WINDOW
  const origMaxTok = process.env.DSH_MOCK_LLM_MAX_TOKENS

  afterEach(() => {
    if (origMockUrl === undefined) delete process.env.DSH_MOCK_LLM_URL
    else process.env.DSH_MOCK_LLM_URL = origMockUrl
    if (origCtxWin === undefined) delete process.env.DSH_MOCK_LLM_CONTEXT_WINDOW
    else process.env.DSH_MOCK_LLM_CONTEXT_WINDOW = origCtxWin
    if (origMaxTok === undefined) delete process.env.DSH_MOCK_LLM_MAX_TOKENS
    else process.env.DSH_MOCK_LLM_MAX_TOKENS = origMaxTok
  })

  it('injects x-session-id and x-dsh-purpose on openai-compatible calls when DSH_MOCK_LLM_URL is set', () => {
    process.env.DSH_MOCK_LLM_URL = 'http://10.168.0.10:4900/v1'
    const { runRequestHeaders } = createHeaderHookHarness()

    const agentHeaders = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'mock-llm-v1',
      baseURL: 'http://10.168.0.10:4900/v1/',
      sessionId: 'sess_abc_001',
      purpose: 'agent',
    })
    expect(agentHeaders.get('x-session-id')).toBe('sess_abc_001')
    expect(agentHeaders.get('x-dsh-purpose')).toBe('agent')

    const titleHeaders = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'mock-llm-v1',
      sessionId: 'sess_abc_001',
      purpose: 'title',
    })
    expect(titleHeaders.get('x-session-id')).toBe('sess_abc_001')
    expect(titleHeaders.get('x-dsh-purpose')).toBe('title')
  })

  it('NEVER leaks x-session-id / x-dsh-purpose to non-mock providers, mismatched baseURLs, or when DSH_MOCK_LLM_URL is unset', () => {
    process.env.DSH_MOCK_LLM_URL = 'http://10.168.0.10:4900/v1'
    const { runRequestHeaders } = createHeaderHookHarness()

    for (const provider of ['deepseek-official', 'anthropic', 'openai', 'google']) {
      const h = runRequestHeaders({
        provider,
        model: 'deepseek-chat',
        sessionId: 'sess_secret_99',
        purpose: 'agent',
      })
      expect(h.get('x-session-id')).toBeNull()
      expect(h.get('x-dsh-purpose')).toBeNull()
    }

    // P1-5 defense-in-depth: mismatched baseURL on openai-compatible must NOT receive internal headers
    const foreignBase = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'foreign-model',
      baseURL: 'https://api.third-party.example/v1',
      sessionId: 'sess_secret_foreign',
      purpose: 'agent',
    })
    expect(foreignBase.get('x-session-id')).toBeNull()
    expect(foreignBase.get('x-dsh-purpose')).toBeNull()

    delete process.env.DSH_MOCK_LLM_URL
    const prodByokHeaders = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'user-custom-vllm',
      sessionId: 'sess_prod_user',
      purpose: 'agent',
    })
    expect(prodByokHeaders.get('x-session-id')).toBeNull()
    expect(prodByokHeaders.get('x-dsh-purpose')).toBeNull()
  })

  it('sanitizes CRLF, control chars, and non-ISO-8859-1 Unicode (CJK/emoji) without throwing Fetch Headers TypeError (P1-5)', () => {
    process.env.DSH_MOCK_LLM_URL = 'http://10.168.0.10:4900/v1'
    const { runRequestHeaders } = createHeaderHookHarness()

    const h = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'mock-llm-v1',
      sessionId: 'sess_bad\r\nX-Injected: evil',
      purpose: 'title\nline2',
    })
    const sid = h.get('x-session-id')
    expect(sid).toBeTruthy()
    expect(sid).not.toMatch(/[\r\n]/)
    expect(h.get('x-injected')).toBeNull()

    // P1-5 regression: CJK & emoji (> 0xFF) previously threw TypeError in Headers.set()
    const unicodeH = runRequestHeaders({
      provider: 'openai-compatible',
      model: 'mock-llm-v1',
      sessionId: 'sess_测试_🚀_1',
      purpose: '标题_🔥',
    })
    expect(unicodeH.get('x-session-id')).toBe('sess_ _ _1')
    expect(unicodeH.get('x-dsh-purpose')).toBe('_')
    for (const val of [unicodeH.get('x-session-id') ?? '', unicodeH.get('x-dsh-purpose') ?? '']) {
      for (const ch of val) {
        expect(ch.charCodeAt(0)).toBeGreaterThanOrEqual(0x20)
        expect(ch.charCodeAt(0)).toBeLessThanOrEqual(0x7e)
      }
    }
  })

  it('configures Mock LLM model with 1,000,000 contextWindow / 32,768 maxTokens by default and clamps maxTokens <= floor(contextWindow/2) (P2-2)', async () => {
    process.env.DSH_MOCK_LLM_URL = 'http://10.168.0.10:4900/v1'
    delete process.env.DSH_MOCK_LLM_CONTEXT_WINDOW
    delete process.env.DSH_MOCK_LLM_MAX_TOKENS
    const mod = (await import('../apps/worker/src/user-host-manager.js')) as {
      resolveMockLlmModelConfig?: (env?: NodeJS.ProcessEnv) => {
        id: string
        name: string
        contextWindow: number
        maxTokens: number
      }
    }
    expect(typeof mod.resolveMockLlmModelConfig).toBe('function')
    const cfg = mod.resolveMockLlmModelConfig!(process.env)
    expect(cfg.contextWindow).toBe(1_000_000)
    expect(cfg.maxTokens).toBe(32_768)

    process.env.DSH_MOCK_LLM_CONTEXT_WINDOW = '512000'
    process.env.DSH_MOCK_LLM_MAX_TOKENS = '16384'
    const custom = mod.resolveMockLlmModelConfig!(process.env)
    expect(custom.contextWindow).toBe(512_000)
    expect(custom.maxTokens).toBe(16_384)

    // P2-2 regression: small contextWindow with unset or oversized maxTokens must clamp to contextWindow / 2
    process.env.DSH_MOCK_LLM_CONTEXT_WINDOW = '16384'
    delete process.env.DSH_MOCK_LLM_MAX_TOKENS
    const clampedDefault = mod.resolveMockLlmModelConfig!(process.env)
    expect(clampedDefault.contextWindow).toBe(16_384)
    expect(clampedDefault.maxTokens).toBe(8_192)

    process.env.DSH_MOCK_LLM_MAX_TOKENS = '65536'
    const clampedExplicit = mod.resolveMockLlmModelConfig!(process.env)
    expect(clampedExplicit.maxTokens).toBe(8_192)
  })
})
