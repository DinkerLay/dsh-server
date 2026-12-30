import { AsyncLocalStorage } from 'node:async_hooks'
import type { UserQuota, UserRecord } from '@dsh-server/storage-pg'

export interface UserRequestContext {
  readonly user: UserRecord
  readonly quota: UserQuota
  readonly sessionId?: string
  readonly provider?: string
}

/**
 * Process-local async context propagating the authenticated caller's identity
 * and sandbox root across HTTP requests, WebSocket mux streams, LLM turns,
 * credential lookups, and Strict-FS operations with zero cross-user leakage.
 */
export const userContextStorage = new AsyncLocalStorage<UserRequestContext>()

export function getCurrentUserContext(): UserRequestContext | undefined {
  return userContextStorage.getStore()
}

export function runWithUserContext<T>(ctx: UserRequestContext, fn: () => T): T {
  return userContextStorage.run(ctx, fn)
}

const CORDIS_ORIGINAL_SYMBOL = Symbol.for('cordis.original')

/**
 * Unwrap a Cordis 4.3 `createTraceable` service proxy to its canonical underlying
 * service instance so method hooks apply globally across all sibling plugins
 * instead of being diverted onto a throwaway shadow object.
 */
export function unwrapCordisService<T>(service: T): T {
  let cur: unknown = service
  while (cur && (typeof cur === 'object' || typeof cur === 'function')) {
    const orig = (cur as Record<symbol, unknown>)[CORDIS_ORIGINAL_SYMBOL]
    if (!orig || orig === cur) break
    cur = orig
  }
  return cur as T
}
