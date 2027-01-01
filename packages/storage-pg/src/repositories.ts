import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type pg from 'pg'
import {
  assertValidProvider,
  decryptApiKey,
  encryptApiKey,
  maskApiKey,
  SUPPORTED_LLM_PROVIDERS,
  type LlmProviderId,
} from './key-vault.js'
import { generateInviteCode, generateToken, hashPassword, sha256Hex, verifyPassword } from './password.js'

export type UserRole = 'admin' | 'user'
export type UserStatus = 'active' | 'disabled'
export type ResourceKind = 'session' | 'workspace' | 'attachment'

export interface ProviderKeyRecord {
  id: string
  scope: 'user' | 'platform'
  userId: string | null
  provider: LlmProviderId
  label: string
  baseUrl: string
  defaultModel: string
  allowedModels: string[]
  keyHint: string
  isDefault: boolean
  enabled: boolean
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ResolvedProviderKey {
  id: string
  scope: 'user' | 'platform'
  provider: LlmProviderId
  label: string
  apiKey: string
  baseUrl: string
  defaultModel: string
  allowedModels: string[]
}

export interface UserQuota {
  userId: string
  maxActiveSessions: number
  maxSubagentsPerTree: number
  maxTotalActiveAgents: number
  dailyRequestLimit: number
  dailyTokenLimit: number
  workspaceQuotaMb: number
  allowSandboxAuto: boolean
  allowSandboxNetwork: boolean
  allowByok: boolean
  allowPlatformKeys: boolean
  updatedAt: string
}

export interface UserRecord {
  id: string
  username: string
  email: string | null
  displayName: string
  role: UserRole
  status: UserStatus
  sandboxRoot: string
  createdAt: string
  updatedAt: string
  lastLoginAt: string | null
}

export interface UserWithQuota extends UserRecord {
  quota: UserQuota
  activeAuthSessions?: number
  ownedSessions?: number
  todayRequests?: number
  todayTokens?: number
}

export interface InviteRecord {
  code: string
  role: UserRole
  maxUses: number
  usedCount: number
  expiresAt: string | null
  disabled: boolean
  note: string
  quotaPreset: Partial<Omit<UserQuota, 'userId' | 'updatedAt'>>
  createdBy: string | null
  createdAt: string
}

export interface VerifiedAuthSession {
  sessionId: string
  user: UserRecord
  quota: UserQuota
  expiresAt: Date
}

export interface DefaultQuotaConfig {
  maxActiveSessions: number
  maxSubagentsPerTree: number
  maxTotalActiveAgents: number
  dailyRequestLimit: number
  dailyTokenLimit: number
  workspaceQuotaMb: number
  allowSandboxAuto: boolean
  allowSandboxNetwork: boolean
  allowByok: boolean
  allowPlatformKeys: boolean
}

export const DEFAULT_QUOTAS: DefaultQuotaConfig = {
  maxActiveSessions: Number(process.env.DSH_DEFAULT_MAX_ACTIVE_SESSIONS ?? 2),
  maxSubagentsPerTree: Number(process.env.DSH_DEFAULT_MAX_SUBAGENTS_PER_TREE ?? 3),
  maxTotalActiveAgents: Number(process.env.DSH_DEFAULT_MAX_TOTAL_AGENTS_PER_USER ?? 4),
  dailyRequestLimit: Number(process.env.DSH_DEFAULT_DAILY_REQUEST_LIMIT ?? 500),
  dailyTokenLimit: Number(process.env.DSH_DEFAULT_DAILY_TOKEN_LIMIT ?? 2_000_000),
  workspaceQuotaMb: Number(process.env.DSH_DEFAULT_WORKSPACE_QUOTA_MB ?? 1024),
  allowSandboxAuto: (process.env.DSH_DEFAULT_ALLOW_SANDBOX_AUTO ?? 'true') !== 'false',
  allowSandboxNetwork: (process.env.DSH_SANDBOX_ALLOW_NETWORK ?? 'false') === 'true',
  allowByok: (process.env.DSH_DEFAULT_ALLOW_BYOK ?? 'true') !== 'false',
  allowPlatformKeys: (process.env.DSH_DEFAULT_ALLOW_PLATFORM_KEYS ?? 'true') !== 'false',
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

class TimedLruCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>()
  constructor(
    private readonly maxSize: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string): T | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key)
      return undefined
    }
    // Refresh recency
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: string, value: T, customTtlMs?: number): void {
    if (this.map.has(key)) this.map.delete(key)
    while (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    this.map.set(key, { value, expiresAt: Date.now() + (customTtlMs ?? this.ttlMs) })
  }

  delete(key: string): void {
    this.map.delete(key)
  }

  deleteByPrefix(prefix: string): void {
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix)) this.map.delete(key)
    }
  }

  deleteWhere(predicate: (value: T, key: string) => boolean): void {
    for (const [key, entry] of [...this.map.entries()]) {
      if (predicate(entry.value, key)) this.map.delete(key)
    }
  }

  clear(): void {
    this.map.clear()
  }
}

interface PendingUsageEntry {
  userId: string
  sessionId: string | null
  action: string
  model: string
  promptTokens: number
  completionTokens: number
  latencyMs: number
  resolve: () => void
  reject: (err: unknown) => void
}

const MAX_PENDING_USAGE_ROWS = 10_000
const USAGE_BATCH_MAX_SIZE = 100
const KEY_LAST_USED_THROTTLE_MS = 60_000
const KEY_LAST_USED_FLUSH_DELAY_MS = 5_000

function resolveUsageBatchMs(): number {
  const raw = Number(process.env.DSH_USAGE_BATCH_MS ?? 250)
  if (!Number.isFinite(raw)) return 250
  return Math.max(0, Math.min(5_000, Math.floor(raw)))
}

function mapUserRow(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    email: row.email == null ? null : String(row.email),
    displayName: String(row.display_name),
    role: row.role as UserRole,
    status: row.status as UserStatus,
    sandboxRoot: String(row.sandbox_root),
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    lastLoginAt: row.last_login_at == null ? null : new Date(row.last_login_at as string | Date).toISOString(),
  }
}

function mapQuotaRow(row: Record<string, unknown>, userId: string): UserQuota {
  return {
    userId,
    maxActiveSessions: Number(row.max_active_sessions ?? DEFAULT_QUOTAS.maxActiveSessions),
    maxSubagentsPerTree: Number(row.max_subagents_per_tree ?? DEFAULT_QUOTAS.maxSubagentsPerTree),
    maxTotalActiveAgents: Number(row.max_total_active_agents ?? DEFAULT_QUOTAS.maxTotalActiveAgents),
    dailyRequestLimit: Number(row.daily_request_limit ?? DEFAULT_QUOTAS.dailyRequestLimit),
    dailyTokenLimit: Number(row.daily_token_limit ?? DEFAULT_QUOTAS.dailyTokenLimit),
    workspaceQuotaMb: Number(row.workspace_quota_mb ?? DEFAULT_QUOTAS.workspaceQuotaMb),
    allowSandboxAuto: Boolean(row.allow_sandbox_auto ?? DEFAULT_QUOTAS.allowSandboxAuto),
    allowSandboxNetwork: Boolean(row.allow_sandbox_network ?? DEFAULT_QUOTAS.allowSandboxNetwork),
    allowByok: Boolean(row.allow_byok ?? DEFAULT_QUOTAS.allowByok),
    allowPlatformKeys: Boolean(row.allow_platform_keys ?? DEFAULT_QUOTAS.allowPlatformKeys),
    updatedAt: row.quota_updated_at
      ? new Date(row.quota_updated_at as string | Date).toISOString()
      : new Date().toISOString(),
  }
}

export function sanitizeUsername(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(trimmed)) {
    throw new Error('Username must be 2-32 chars (lowercase letters, digits, ., _, -)')
  }
  return trimmed
}

function clampPgInt4(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0
  const n = Math.trunc(val)
  if (n < 0) return 0
  if (n > 2_147_483_647) return 2_147_483_647
  return n
}

function isPgBatchRowError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'))
}

function bumpGenMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
  if (map.size > 4096) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export class DshServerStore {
  private readonly authCache = new TimedLruCache<VerifiedAuthSession>(1024, 15_000)
  private readonly userCache = new TimedLruCache<UserWithQuota>(1024, 15_000)
  private readonly providerKeyCache = new TimedLruCache<ResolvedProviderKey | null>(2048, 20_000)
  private readonly ownerCache = new TimedLruCache<string | null>(4096, 60_000)

  // P1-1: Monotonic invalidation generations prevent stale in-flight DB reads from re-poisoning security caches
  private authGlobalGen = 0
  private readonly authTokenGen = new Map<string, number>()
  private userGlobalGen = 0
  private userAnyInvalidationGen = 0
  private readonly userGen = new Map<string, number>()
  private providerKeyGlobalGen = 0
  private readonly providerKeyUserGen = new Map<string, number>()

  private readonly pendingUsageRows: PendingUsageEntry[] = []
  private readonly usageBatchMs: number
  private usageBatchTimer: NodeJS.Timeout | null = null
  private usageFlushChain: Promise<void> = Promise.resolve()

  private readonly pendingKeyLastUsed = new Set<string>()
  private readonly keyLastUsedFlushedAt = new Map<string, number>()
  private keyLastUsedTimer: NodeJS.Timeout | null = null

  constructor(
    public readonly pool: pg.Pool,
    public readonly usersRoot: string,
    private readonly defaultQuotas: DefaultQuotaConfig = DEFAULT_QUOTAS,
  ) {
    this.usageBatchMs = resolveUsageBatchMs()
  }

  invalidateAuthCache(): void {
    this.authGlobalGen++
    this.authCache.clear()
    this.authTokenGen.clear()
  }

  /**
   * Surgically invalidate user, quota, auth session, and resolved key caches for a single user
   * (or all users when `userId` is omitted). Invoked locally on mutations AND cluster-wide via
   * Redis Pub/Sub (`invalidate_user` / `kick_user`).
   */
  invalidateUserCache(userId?: string): void {
    this.userAnyInvalidationGen++
    if (!userId) {
      this.userGlobalGen++
      this.providerKeyGlobalGen++
      this.authGlobalGen++
      this.userCache.clear()
      this.userGen.clear()
      this.providerKeyCache.clear()
      this.providerKeyUserGen.clear()
      this.authCache.clear()
      this.authTokenGen.clear()
      return
    }
    bumpGenMap(this.userGen, userId)
    bumpGenMap(this.providerKeyUserGen, userId)
    this.userCache.delete(userId)
    this.providerKeyCache.deleteByPrefix(`${userId}:`)
    this.authCache.deleteWhere((sess) => sess.user.id === userId)
  }

  /**
   * Invalidate resolved BYOK/platform API key cache entries (`userId` for user-scoped keys,
   * or omit `userId` to flush all entries when a platform-scoped key changes).
   */
  invalidateProviderKeyCache(userId?: string): void {
    if (!userId) {
      this.providerKeyGlobalGen++
      this.providerKeyCache.clear()
      this.providerKeyUserGen.clear()
      return
    }
    bumpGenMap(this.providerKeyUserGen, userId)
    this.providerKeyCache.deleteByPrefix(`${userId}:`)
  }

  private touchProviderKeyLastUsed(keyId: string): void {
    const now = Date.now()
    const prev = this.keyLastUsedFlushedAt.get(keyId) ?? 0
    if (now - prev < KEY_LAST_USED_THROTTLE_MS) return
    this.keyLastUsedFlushedAt.set(keyId, now)
    if (this.keyLastUsedFlushedAt.size > 4096) {
      const oldest = this.keyLastUsedFlushedAt.keys().next().value
      if (oldest) this.keyLastUsedFlushedAt.delete(oldest)
    }
    this.pendingKeyLastUsed.add(keyId)
    if (!this.keyLastUsedTimer) {
      this.keyLastUsedTimer = setTimeout(() => {
        this.keyLastUsedTimer = null
        void this.flushKeyLastUsed().catch((err) => {
          console.warn(
            '[storage-pg] Throttled provider_keys last_used_at batch update failed:',
            err instanceof Error ? err.message : String(err),
          )
        })
      }, KEY_LAST_USED_FLUSH_DELAY_MS)
      this.keyLastUsedTimer.unref()
    }
  }

  async flushKeyLastUsed(): Promise<void> {
    if (this.keyLastUsedTimer) {
      clearTimeout(this.keyLastUsedTimer)
      this.keyLastUsedTimer = null
    }
    if (this.pendingKeyLastUsed.size === 0) return
    const ids = [...this.pendingKeyLastUsed]
    this.pendingKeyLastUsed.clear()
    await this.pool.query('UPDATE provider_keys SET last_used_at = NOW() WHERE id = ANY($1::text[])', [ids])
  }

  /** Ensure both queued AND already in-flight batched `usage_logs` inserts commit before reading (P1-5). */
  private async ensureUsageLogsFlushed(): Promise<void> {
    if (this.pendingUsageRows.length > 0) {
      await this.flushUsageLogs()
    } else {
      await this.usageFlushChain
    }
  }

  async flushUsageLogs(): Promise<void> {
    if (this.usageBatchTimer) {
      clearTimeout(this.usageBatchTimer)
      this.usageBatchTimer = null
    }
    const op = this.usageFlushChain.then(async () => {
      while (this.pendingUsageRows.length > 0) {
        const batch = this.pendingUsageRows.splice(0, USAGE_BATCH_MAX_SIZE)
        try {
          await this.pool.query(
            `INSERT INTO usage_logs (user_id, session_id, action, model, prompt_tokens, completion_tokens, latency_ms)
             SELECT u.user_id, u.session_id, u.action, u.model, u.prompt_tokens, u.completion_tokens, u.latency_ms
             FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::int[]
             ) AS u(user_id, session_id, action, model, prompt_tokens, completion_tokens, latency_ms)
             JOIN users usr ON usr.id = u.user_id`,
            [
              batch.map((r) => r.userId),
              batch.map((r) => r.sessionId),
              batch.map((r) => r.action),
              batch.map((r) => r.model),
              batch.map((r) => r.promptTokens),
              batch.map((r) => r.completionTokens),
              batch.map((r) => r.latencyMs),
            ],
          )
          for (const entry of batch) entry.resolve()
        } catch (err) {
          // P1-5: Isolate per-row data/FK exceptions (`22*`/`23*`) so one bad/deleted tenant row
          // NEVER rolls back sibling tenants' usage rows in the same micro-batch!
          if (isPgBatchRowError(err) && batch.length > 1) {
            for (const entry of batch) {
              try {
                await this.pool.query(
                  `INSERT INTO usage_logs (user_id, session_id, action, model, prompt_tokens, completion_tokens, latency_ms)
                   SELECT $1, $2, $3, $4, $5, $6, $7
                   FROM users WHERE id = $1`,
                  [
                    entry.userId,
                    entry.sessionId,
                    entry.action,
                    entry.model,
                    entry.promptTokens,
                    entry.completionTokens,
                    entry.latencyMs,
                  ],
                )
                entry.resolve()
              } catch (rowErr) {
                entry.reject(rowErr)
              }
            }
          } else {
            for (const entry of batch) entry.reject(err)
          }
        }
      }
    })
    this.usageFlushChain = op.then(
      () => undefined,
      () => undefined,
    )
    await op
  }

  /** Flush all buffered telemetry (`usage_logs` + throttled `provider_keys.last_used_at`) on shutdown. */
  async flushPendingWrites(): Promise<void> {
    await Promise.allSettled([this.flushUsageLogs(), this.flushKeyLastUsed()])
  }

  userSandboxPath(userId: string): string {
    return path.resolve(this.usersRoot, userId, 'workspace')
  }

  async ensureUserSandboxDir(sandboxRoot: string): Promise<string> {
    const resolved = path.resolve(sandboxRoot)
    const base = path.resolve(this.usersRoot)
    if (!resolved.startsWith(base + path.sep)) {
      throw new Error(`Invalid sandbox root outside usersRoot: ${resolved}`)
    }
    await fs.mkdir(resolved, { recursive: true, mode: 0o750 })
    const tmpDir = path.resolve(path.dirname(resolved), 'tmp')
    await fs.mkdir(tmpDir, { recursive: true, mode: 0o750 })
    return resolved
  }

  async countUsers(): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users')
    return Number(rows[0]?.count ?? 0)
  }

  async createUser(input: {
    username: string
    email?: string | null
    displayName?: string
    password: string
    role?: UserRole
    quotaOverride?: Partial<DefaultQuotaConfig>
  }): Promise<UserWithQuota> {
    const username = sanitizeUsername(input.username)
    const id = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const displayName = (input.displayName?.trim() || username).slice(0, 64)
    const email = input.email?.trim() ? input.email.trim().toLowerCase() : null
    const role: UserRole = input.role ?? 'user'
    const passwordHash = await hashPassword(input.password)
    const sandboxRoot = this.userSandboxPath(id)
    const q: DefaultQuotaConfig = { ...this.defaultQuotas, ...(input.quotaOverride ?? {}) }

    await this.ensureUserSandboxDir(sandboxRoot)

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const { rows: uRows } = await client.query(
        `INSERT INTO users (id, username, email, display_name, password_hash, role, status, sandbox_root)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7)
         RETURNING *`,
        [id, username, email, displayName, passwordHash, role, sandboxRoot],
      )
      const { rows: qRows } = await client.query(
        `INSERT INTO user_quotas (
           user_id, max_active_sessions, max_subagents_per_tree, max_total_active_agents,
           daily_request_limit, daily_token_limit, workspace_quota_mb,
           allow_sandbox_auto, allow_sandbox_network, allow_byok, allow_platform_keys
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *, updated_at AS quota_updated_at`,
        [
          id,
          q.maxActiveSessions,
          q.maxSubagentsPerTree,
          q.maxTotalActiveAgents,
          q.dailyRequestLimit,
          q.dailyTokenLimit,
          q.workspaceQuotaMb,
          q.allowSandboxAuto,
          q.allowSandboxNetwork,
          q.allowByok,
          q.allowPlatformKeys,
        ],
      )
      await client.query('COMMIT')
      return {
        ...mapUserRow(uRows[0]!),
        quota: mapQuotaRow(qRows[0]!, id),
      }
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  async findUserById(userId: string, opts?: { bypassCache?: boolean }): Promise<UserWithQuota | undefined> {
    if (!opts?.bypassCache) {
      const cached = this.userCache.get(userId)
      if (cached) {
        return { ...cached, quota: { ...cached.quota } }
      }
    }
    const startUserGlobalGen = this.userGlobalGen
    const startUserGen = this.userGen.get(userId) ?? 0
    const { rows } = await this.pool.query(
      `SELECT u.*, q.max_active_sessions, q.max_subagents_per_tree, q.max_total_active_agents,
              q.daily_request_limit, q.daily_token_limit, q.workspace_quota_mb,
              q.allow_sandbox_auto, q.allow_sandbox_network, q.allow_byok, q.allow_platform_keys,
              q.updated_at AS quota_updated_at
       FROM users u
       LEFT JOIN user_quotas q ON q.user_id = u.id
       WHERE u.id = $1`,
      [userId],
    )
    if (!rows[0]) {
      this.userCache.delete(userId)
      return undefined
    }
    const user = mapUserRow(rows[0])
    const full: UserWithQuota = { ...user, quota: mapQuotaRow(rows[0], user.id) }
    if (this.userGlobalGen === startUserGlobalGen && (this.userGen.get(userId) ?? 0) === startUserGen) {
      this.userCache.set(userId, full)
    }
    return { ...full, quota: { ...full.quota } }
  }

  async findUserByUsername(username: string): Promise<UserWithQuota | undefined> {
    const { rows } = await this.pool.query(
      `SELECT u.*, q.max_active_sessions, q.max_subagents_per_tree, q.max_total_active_agents,
              q.daily_request_limit, q.daily_token_limit, q.workspace_quota_mb,
              q.allow_sandbox_auto, q.allow_sandbox_network, q.allow_byok, q.allow_platform_keys,
              q.updated_at AS quota_updated_at
       FROM users u
       LEFT JOIN user_quotas q ON q.user_id = u.id
       WHERE u.username = $1`,
      [username.trim().toLowerCase()],
    )
    if (!rows[0]) return undefined
    const user = mapUserRow(rows[0])
    return { ...user, quota: mapQuotaRow(rows[0], user.id) }
  }

  async authenticate(username: string, password: string): Promise<UserWithQuota | undefined> {
    const { rows } = await this.pool.query(
      `SELECT u.*, q.max_active_sessions, q.max_subagents_per_tree, q.max_total_active_agents,
              q.daily_request_limit, q.daily_token_limit, q.workspace_quota_mb,
              q.allow_sandbox_auto, q.allow_sandbox_network, q.allow_byok, q.allow_platform_keys,
              q.updated_at AS quota_updated_at
       FROM users u
       LEFT JOIN user_quotas q ON q.user_id = u.id
       WHERE u.username = $1`,
      [username.trim().toLowerCase()],
    )
    const row = rows[0]
    if (!row) return undefined
    if (row.status !== 'active') return undefined
    const ok = await verifyPassword(password, String(row.password_hash))
    if (!ok) return undefined
    await this.pool.query('UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [row.id])
    const user = mapUserRow({ ...row, last_login_at: new Date() })
    await this.ensureUserSandboxDir(user.sandboxRoot)
    return { ...user, quota: mapQuotaRow(row, user.id) }
  }

  async listUsers(): Promise<UserWithQuota[]> {
    await this.ensureUsageLogsFlushed()
    const { rows } = await this.pool.query(`
      SELECT u.*,
             q.max_active_sessions, q.max_subagents_per_tree, q.max_total_active_agents,
             q.daily_request_limit, q.daily_token_limit, q.workspace_quota_mb,
             q.allow_sandbox_auto, q.allow_sandbox_network, q.allow_byok, q.allow_platform_keys,
             q.updated_at AS quota_updated_at,
             COALESCE(a.active_auth_sessions, 0)::int AS active_auth_sessions,
             COALESCE(o.owned_sessions, 0)::int AS owned_sessions,
             COALESCE(us.today_requests, 0)::int AS today_requests,
             COALESCE(us.today_tokens, 0)::bigint AS today_tokens
      FROM users u
      LEFT JOIN user_quotas q ON q.user_id = u.id
      LEFT JOIN (
        SELECT user_id, COUNT(*) AS active_auth_sessions
        FROM auth_sessions
        WHERE revoked_at IS NULL AND expires_at > NOW()
        GROUP BY user_id
      ) a ON a.user_id = u.id
      LEFT JOIN (
        SELECT user_id, COUNT(*) AS owned_sessions
        FROM resource_ownership
        WHERE resource_kind = 'session'
        GROUP BY user_id
      ) o ON o.user_id = u.id
      LEFT JOIN (
        SELECT user_id,
               COUNT(*) AS today_requests,
               COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS today_tokens
        FROM usage_logs
        WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        GROUP BY user_id
      ) us ON us.user_id = u.id
      ORDER BY u.created_at ASC
    `)
    return rows.map((row) => {
      const user = mapUserRow(row)
      return {
        ...user,
        quota: mapQuotaRow(row, user.id),
        activeAuthSessions: Number(row.active_auth_sessions ?? 0),
        ownedSessions: Number(row.owned_sessions ?? 0),
        todayRequests: Number(row.today_requests ?? 0),
        todayTokens: Number(row.today_tokens ?? 0),
      }
    })
  }

  async updateUser(
    userId: string,
    patch: {
      role?: UserRole
      status?: UserStatus
      displayName?: string
      password?: string
    },
  ): Promise<UserWithQuota | undefined> {
    const sets: string[] = ['updated_at = NOW()']
    const values: unknown[] = []
    let idx = 1

    if (patch.role !== undefined) {
      sets.push(`role = $${idx++}`)
      values.push(patch.role)
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`)
      values.push(patch.status)
    }
    if (patch.displayName !== undefined) {
      sets.push(`display_name = $${idx++}`)
      values.push(patch.displayName.trim().slice(0, 64))
    }
    if (patch.password !== undefined) {
      sets.push(`password_hash = $${idx++}`)
      values.push(await hashPassword(patch.password))
    }
    values.push(userId)

    const { rowCount } = await this.pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${idx}`,
      values,
    )
    if (!rowCount) return undefined

    if (patch.status === 'disabled' || patch.password !== undefined) {
      await this.revokeAllAuthSessionsForUser(userId)
    }
    this.invalidateUserCache(userId)
    return this.findUserById(userId, { bypassCache: true })
  }

  async deleteUser(userId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('DELETE FROM users WHERE id = $1', [userId])
    this.invalidateUserCache(userId)
    this.ownerCache.clear()
    return Boolean(rowCount && rowCount > 0)
  }

  async updateQuota(
    userId: string,
    patch: Partial<Omit<UserQuota, 'userId' | 'updatedAt'>>,
  ): Promise<UserQuota | undefined> {
    const current = await this.findUserById(userId, { bypassCache: true })
    if (!current) return undefined
    const next = { ...current.quota, ...patch }
    const { rows } = await this.pool.query(
      `INSERT INTO user_quotas (
         user_id, max_active_sessions, max_subagents_per_tree, max_total_active_agents,
         daily_request_limit, daily_token_limit, workspace_quota_mb,
         allow_sandbox_auto, allow_sandbox_network, allow_byok, allow_platform_keys, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         max_active_sessions = EXCLUDED.max_active_sessions,
         max_subagents_per_tree = EXCLUDED.max_subagents_per_tree,
         max_total_active_agents = EXCLUDED.max_total_active_agents,
         daily_request_limit = EXCLUDED.daily_request_limit,
         daily_token_limit = EXCLUDED.daily_token_limit,
         workspace_quota_mb = EXCLUDED.workspace_quota_mb,
         allow_sandbox_auto = EXCLUDED.allow_sandbox_auto,
         allow_sandbox_network = EXCLUDED.allow_sandbox_network,
         allow_byok = EXCLUDED.allow_byok,
         allow_platform_keys = EXCLUDED.allow_platform_keys,
         updated_at = NOW()
       RETURNING *, updated_at AS quota_updated_at`,
      [
        userId,
        next.maxActiveSessions,
        next.maxSubagentsPerTree,
        next.maxTotalActiveAgents,
        next.dailyRequestLimit,
        next.dailyTokenLimit,
        next.workspaceQuotaMb,
        next.allowSandboxAuto,
        next.allowSandboxNetwork,
        next.allowByok,
        next.allowPlatformKeys,
      ],
    )
    this.invalidateUserCache(userId)
    return mapQuotaRow(rows[0]!, userId)
  }

  // ── Invite Codes ────────────────────────────────────────────────────────────

  async createInvite(input: {
    role?: UserRole
    maxUses?: number
    expiresAt?: Date | null
    note?: string
    quotaPreset?: Partial<Omit<UserQuota, 'userId' | 'updatedAt'>>
    createdBy?: string | null
  }): Promise<InviteRecord> {
    const code = generateInviteCode()
    const { rows } = await this.pool.query(
      `INSERT INTO invite_codes (code, role, max_uses, expires_at, note, quota_preset, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        code,
        input.role ?? 'user',
        Math.max(1, input.maxUses ?? 1),
        input.expiresAt ?? null,
        (input.note ?? '').slice(0, 200),
        JSON.stringify(input.quotaPreset ?? {}),
        input.createdBy ?? null,
      ],
    )
    return this.mapInviteRow(rows[0]!)
  }

  async listInvites(): Promise<InviteRecord[]> {
    const { rows } = await this.pool.query('SELECT * FROM invite_codes ORDER BY created_at DESC LIMIT 200')
    return rows.map((r) => this.mapInviteRow(r))
  }

  async setInviteDisabled(code: string, disabled: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE invite_codes SET disabled = $2 WHERE code = $1',
      [code.trim().toUpperCase(), disabled],
    )
    return Boolean(rowCount && rowCount > 0)
  }

  async deleteInvite(code: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('DELETE FROM invite_codes WHERE code = $1', [
      code.trim().toUpperCase(),
    ])
    return Boolean(rowCount && rowCount > 0)
  }

  async redeemInviteAndCreateUser(input: {
    code: string
    username: string
    email?: string | null
    displayName?: string
    password: string
  }): Promise<UserWithQuota> {
    const code = input.code.trim().toUpperCase()
    const username = sanitizeUsername(input.username)
    const id = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const displayName = (input.displayName?.trim() || username).slice(0, 64)
    const email = input.email?.trim() ? input.email.trim().toLowerCase() : null
    const passwordHash = await hashPassword(input.password)
    const sandboxRoot = this.userSandboxPath(id)

    await this.ensureUserSandboxDir(sandboxRoot)

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const { rows: invRows } = await client.query(
        'SELECT * FROM invite_codes WHERE code = $1 FOR UPDATE',
        [code],
      )
      const inv = invRows[0]
      if (!inv) throw new Error('Invalid invite code')
      if (inv.disabled) throw new Error('Invite code is disabled')
      if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
        throw new Error('Invite code has expired')
      }
      if (Number(inv.used_count) >= Number(inv.max_uses)) {
        throw new Error('Invite code has reached its maximum uses')
      }

      const preset = (inv.quota_preset ?? {}) as Partial<DefaultQuotaConfig>
      const q: DefaultQuotaConfig = { ...this.defaultQuotas, ...preset }

      const { rows: uRows } = await client.query(
        `INSERT INTO users (id, username, email, display_name, password_hash, role, status, sandbox_root)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7)
         RETURNING *`,
        [id, username, email, displayName, passwordHash, inv.role, sandboxRoot],
      )
      const { rows: qRows } = await client.query(
        `INSERT INTO user_quotas (
           user_id, max_active_sessions, max_subagents_per_tree, max_total_active_agents,
           daily_request_limit, daily_token_limit, workspace_quota_mb,
           allow_sandbox_auto, allow_sandbox_network, allow_byok, allow_platform_keys
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *, updated_at AS quota_updated_at`,
        [
          id,
          q.maxActiveSessions,
          q.maxSubagentsPerTree,
          q.maxTotalActiveAgents,
          q.dailyRequestLimit,
          q.dailyTokenLimit,
          q.workspaceQuotaMb,
          q.allowSandboxAuto,
          q.allowSandboxNetwork,
          q.allowByok,
          q.allowPlatformKeys,
        ],
      )
      await client.query('UPDATE invite_codes SET used_count = used_count + 1 WHERE code = $1', [code])
      await client.query('COMMIT')
      return {
        ...mapUserRow(uRows[0]!),
        quota: mapQuotaRow(qRows[0]!, id),
      }
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  private mapInviteRow(row: Record<string, unknown>): InviteRecord {
    return {
      code: String(row.code),
      role: row.role as UserRole,
      maxUses: Number(row.max_uses),
      usedCount: Number(row.used_count),
      expiresAt: row.expires_at == null ? null : new Date(row.expires_at as string | Date).toISOString(),
      disabled: Boolean(row.disabled),
      note: String(row.note ?? ''),
      quotaPreset: (row.quota_preset ?? {}) as InviteRecord['quotaPreset'],
      createdBy: row.created_by == null ? null : String(row.created_by),
      createdAt: new Date(row.created_at as string | Date).toISOString(),
    }
  }

  // ── Auth Sessions ───────────────────────────────────────────────────────────

  async createAuthSession(input: {
    userId: string
    ttlSec: number
    ip?: string
    userAgent?: string
  }): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const token = generateToken(32)
    const tokenHash = sha256Hex(token)
    const sessionId = `as_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const expiresAt = new Date(Date.now() + input.ttlSec * 1000)
    await this.pool.query(
      `INSERT INTO auth_sessions (id, user_id, token_hash, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionId, input.userId, tokenHash, (input.ip ?? '').slice(0, 128), (input.userAgent ?? '').slice(0, 300), expiresAt],
    )
    return { token, sessionId, expiresAt }
  }

  async verifyAuthToken(rawToken: string): Promise<VerifiedAuthSession | undefined> {
    if (!rawToken || rawToken.length < 16) return undefined
    const tokenHash = sha256Hex(rawToken)
    const cached = this.authCache.get(tokenHash)
    if (cached) {
      if (cached.expiresAt.getTime() > Date.now() && cached.user.status === 'active') {
        return cached
      }
      this.authCache.delete(tokenHash)
    }

    const startAuthGlobalGen = this.authGlobalGen
    const startTokenGen = this.authTokenGen.get(tokenHash) ?? 0
    const startUserAnyGen = this.userAnyInvalidationGen

    const { rows } = await this.pool.query(
      `SELECT s.id AS auth_session_id, s.expires_at,
              u.*, q.max_active_sessions, q.max_subagents_per_tree, q.max_total_active_agents,
              q.daily_request_limit, q.daily_token_limit, q.workspace_quota_mb,
              q.allow_sandbox_auto, q.allow_sandbox_network, q.allow_byok, q.allow_platform_keys,
              q.updated_at AS quota_updated_at
       FROM auth_sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN user_quotas q ON q.user_id = u.id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > NOW()
         AND u.status = 'active'`,
      [tokenHash],
    )
    const row = rows[0]
    if (!row) return undefined

    const user = mapUserRow(row)
    const verified: VerifiedAuthSession = {
      sessionId: String(row.auth_session_id),
      user,
      quota: mapQuotaRow(row, user.id),
      expiresAt: new Date(row.expires_at as string | Date),
    }
    if (
      this.authGlobalGen === startAuthGlobalGen &&
      (this.authTokenGen.get(tokenHash) ?? 0) === startTokenGen &&
      this.userAnyInvalidationGen === startUserAnyGen
    ) {
      const remainingMs = Math.max(1000, verified.expiresAt.getTime() - Date.now())
      this.authCache.set(tokenHash, verified, Math.min(15_000, remainingMs))
    }
    return verified
  }

  invalidateAuthTokenHash(tokenHash: string): void {
    bumpGenMap(this.authTokenGen, tokenHash)
    this.authCache.delete(tokenHash)
  }

  async revokeAuthTokenHash(tokenHash: string): Promise<void> {
    if (!tokenHash) return
    this.invalidateAuthTokenHash(tokenHash)
    await this.pool.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1', [tokenHash])
    this.invalidateAuthTokenHash(tokenHash)
  }

  async revokeAuthToken(rawToken: string): Promise<void> {
    const tokenHash = sha256Hex(rawToken)
    await this.revokeAuthTokenHash(tokenHash)
  }

  async revokeAllAuthSessionsForUser(userId: string): Promise<void> {
    this.invalidateAuthCache()
    await this.pool.query(
      'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
      [userId],
    )
    this.invalidateAuthCache()
  }

  // ── Resource Ownership ──────────────────────────────────────────────────────

  async claimResource(
    kind: ResourceKind,
    resourceId: string,
    userId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    if (!resourceId) return
    await this.pool.query(
      `INSERT INTO resource_ownership (resource_kind, resource_id, user_id, metadata)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (resource_kind, resource_id) DO NOTHING`,
      [kind, resourceId, userId, JSON.stringify(metadata)],
    )
    const key = `${kind}:${resourceId}`
    if (this.ownerCache.get(key) === undefined || this.ownerCache.get(key) === null) {
      this.ownerCache.set(key, userId)
    }
  }

  async getResourceOwner(kind: ResourceKind, resourceId: string): Promise<string | null> {
    if (!resourceId) return null
    const key = `${kind}:${resourceId}`
    const cached = this.ownerCache.get(key)
    if (cached !== undefined) return cached
    const { rows } = await this.pool.query<{ user_id: string }>(
      'SELECT user_id FROM resource_ownership WHERE resource_kind = $1 AND resource_id = $2',
      [kind, resourceId],
    )
    const owner = rows[0]?.user_id ?? null
    this.ownerCache.set(key, owner)
    return owner
  }

  async isResourceOwner(kind: ResourceKind, resourceId: string, userId: string): Promise<boolean> {
    const owner = await this.getResourceOwner(kind, resourceId)
    return owner === userId
  }

  async listOwnedResourceIds(kind: ResourceKind, userId: string): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ resource_id: string }>(
      'SELECT resource_id FROM resource_ownership WHERE resource_kind = $1 AND user_id = $2',
      [kind, userId],
    )
    return new Set(rows.map((r) => r.resource_id))
  }

  async deleteResourceOwnership(kind: ResourceKind, resourceId: string): Promise<void> {
    this.ownerCache.delete(`${kind}:${resourceId}`)
    await this.pool.query(
      'DELETE FROM resource_ownership WHERE resource_kind = $1 AND resource_id = $2',
      [kind, resourceId],
    )
  }

  // ── Usage & Audit ───────────────────────────────────────────────────────────

  async recordUsage(input: {
    userId: string
    sessionId?: string | null
    action: string
    model?: string
    promptTokens?: number
    completionTokens?: number
    latencyMs?: number
  }): Promise<void> {
    const promptTokens = clampPgInt4(input.promptTokens)
    const completionTokens = clampPgInt4(input.completionTokens)
    const latencyMs = clampPgInt4(input.latencyMs)
    if (this.usageBatchMs === 0) {
      await this.pool.query(
        `INSERT INTO usage_logs (user_id, session_id, action, model, prompt_tokens, completion_tokens, latency_ms)
         SELECT $1, $2, $3, $4, $5, $6, $7
         FROM users WHERE id = $1`,
        [
          input.userId,
          input.sessionId ?? null,
          input.action,
          input.model ?? '',
          promptTokens,
          completionTokens,
          latencyMs,
        ],
      )
      return
    }

    // Bound memory under prolonged PG outage while preserving newest usage telemetry
    if (this.pendingUsageRows.length >= MAX_PENDING_USAGE_ROWS) {
      const dropped = this.pendingUsageRows.shift()
      dropped?.resolve()
    }

    await new Promise<void>((resolve, reject) => {
      this.pendingUsageRows.push({
        userId: input.userId,
        sessionId: input.sessionId ?? null,
        action: input.action,
        model: input.model ?? '',
        promptTokens,
        completionTokens,
        latencyMs,
        resolve,
        reject,
      })
      if (this.pendingUsageRows.length >= USAGE_BATCH_MAX_SIZE) {
        void this.flushUsageLogs()
      } else if (!this.usageBatchTimer) {
        this.usageBatchTimer = setTimeout(() => {
          this.usageBatchTimer = null
          void this.flushUsageLogs()
        }, this.usageBatchMs)
        this.usageBatchTimer.unref()
      }
    })
  }

  async getDailyUsage(userId: string): Promise<{ requestCount: number; totalTokens: number }> {
    await this.ensureUsageLogsFlushed()
    const { rows } = await this.pool.query<{ reqs: string; tokens: string }>(
      `SELECT COUNT(*)::text AS reqs,
              COALESCE(SUM(prompt_tokens + completion_tokens), 0)::text AS tokens
       FROM usage_logs
       WHERE user_id = $1
         AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [userId],
    )
    return {
      requestCount: Number(rows[0]?.reqs ?? 0),
      totalTokens: Number(rows[0]?.tokens ?? 0),
    }
  }

  async recordAudit(input: {
    actorUserId?: string | null
    action: string
    targetType?: string
    targetId?: string
    details?: Record<string, unknown>
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.actorUserId ?? null,
        input.action,
        input.targetType ?? '',
        input.targetId ?? '',
        JSON.stringify(input.details ?? {}),
      ],
    )
  }

  async listAuditLogs(limit = 100): Promise<
    Array<{
      id: number
      actorUserId: string | null
      actorUsername: string | null
      action: string
      targetType: string
      targetId: string
      details: Record<string, unknown>
      createdAt: string
    }>
  > {
    const { rows } = await this.pool.query(
      `SELECT a.*, u.username AS actor_username
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       ORDER BY a.created_at DESC
       LIMIT $1`,
      [Math.min(500, Math.max(1, limit))],
    )
    return rows.map((r) => ({
      id: Number(r.id),
      actorUserId: r.actor_user_id == null ? null : String(r.actor_user_id),
      actorUsername: r.actor_username == null ? null : String(r.actor_username),
      action: String(r.action),
      targetType: String(r.target_type ?? ''),
      targetId: String(r.target_id ?? ''),
      details: (r.details ?? {}) as Record<string, unknown>,
      createdAt: new Date(r.created_at as string | Date).toISOString(),
    }))
  }

  async getSetting<T>(key: string, fallback: T): Promise<T> {
    const { rows } = await this.pool.query<{ value: T }>(
      'SELECT value FROM server_settings WHERE key = $1',
      [key],
    )
    return rows[0] ? rows[0].value : fallback
  }

  async setSetting(key: string, value: unknown, updatedBy?: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO server_settings (key, value, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [key, JSON.stringify(value), updatedBy ?? null],
    )
  }

  async getOverviewStats(): Promise<{
    totalUsers: number
    activeUsers: number
    totalSessions: number
    totalEvents: number
    todayRequests: number
    todayTokens: number
    activeAuthSessions: number
  }> {
    await this.ensureUsageLogsFlushed()
    const { rows } = await this.pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM users) AS total_users,
        (SELECT COUNT(*)::int FROM users WHERE status = 'active') AS active_users,
        (SELECT COUNT(*)::int FROM session_meta) AS total_sessions,
        (SELECT COALESCE(SUM(event_count), 0)::bigint FROM session_meta) AS total_events,
        (SELECT COUNT(*)::int FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > NOW()) AS active_auth_sessions,
        (SELECT COUNT(*)::int FROM usage_logs WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today_requests,
        (SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint FROM usage_logs WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today_tokens
    `)
    const r = rows[0] ?? {}
    return {
      totalUsers: Number(r.total_users ?? 0),
      activeUsers: Number(r.active_users ?? 0),
      totalSessions: Number(r.total_sessions ?? 0),
      totalEvents: Number(r.total_events ?? 0),
      activeAuthSessions: Number(r.active_auth_sessions ?? 0),
      todayRequests: Number(r.today_requests ?? 0),
      todayTokens: Number(r.today_tokens ?? 0),
    }
  }

  // ── Provider API Keys (Per-User BYOK & Platform Shared Keys) ────────────────

  private parseAllowedModels(raw: unknown): string[] {
    let arr: unknown[] = []
    if (Array.isArray(raw)) {
      arr = raw
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) arr = parsed
      } catch {
        arr = raw.split(',')
      }
    }
    const clean = new Set<string>()
    for (const item of arr) {
      if (typeof item !== 'string') continue
      const s = item.trim().slice(0, 128)
      if (s) clean.add(s)
    }
    return [...clean]
  }

  private mapProviderKeyRow(row: Record<string, unknown>): ProviderKeyRecord {
    return {
      id: String(row.id),
      scope: row.scope as 'user' | 'platform',
      userId: row.user_id == null ? null : String(row.user_id),
      provider: row.provider as LlmProviderId,
      label: String(row.label),
      baseUrl: String(row.base_url ?? ''),
      defaultModel: String(row.default_model ?? ''),
      allowedModels: this.parseAllowedModels(row.allowed_models),
      keyHint: String(row.key_hint),
      isDefault: Boolean(row.is_default),
      enabled: Boolean(row.enabled),
      lastUsedAt: row.last_used_at == null ? null : new Date(row.last_used_at as string | Date).toISOString(),
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    }
  }

  async createProviderKey(input: {
    scope: 'user' | 'platform'
    userId?: string | null
    provider: string
    label: string
    apiKey: string
    baseUrl?: string
    defaultModel?: string
    allowedModels?: string[]
    isDefault?: boolean
  }): Promise<ProviderKeyRecord> {
    const provider = assertValidProvider(input.provider)
    const providerMeta = SUPPORTED_LLM_PROVIDERS.find((p) => p.id === provider)!
    const id = `pk_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const label = (input.label.trim() || `${providerMeta.name} Key`).slice(0, 80)
    const baseUrl = (input.baseUrl?.trim() || providerMeta.defaultBaseUrl).slice(0, 256)
    const defaultModel = (input.defaultModel?.trim() || providerMeta.suggestedModels[0] || '').slice(0, 128)
    const allowedModels = this.parseAllowedModels(input.allowedModels ?? [])
    const ciphertext = encryptApiKey(input.apiKey)
    const hint = maskApiKey(input.apiKey)
    const userId = input.scope === 'platform' ? null : (input.userId ?? null)
    if (input.scope === 'user' && !userId) {
      throw new Error('userId is required for user-scoped BYOK keys')
    }

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (input.isDefault) {
        if (input.scope === 'user') {
          await client.query(
            `UPDATE provider_keys SET is_default = FALSE, updated_at = NOW()
             WHERE scope = 'user' AND user_id = $1 AND provider = $2`,
            [userId, provider],
          )
        } else {
          await client.query(
            `UPDATE provider_keys SET is_default = FALSE, updated_at = NOW()
             WHERE scope = 'platform' AND provider = $1`,
            [provider],
          )
        }
      }

      const { rows } = await client.query(
        `INSERT INTO provider_keys (
           id, scope, user_id, provider, label, base_url, default_model, allowed_models,
           key_ciphertext, key_hint, is_default, enabled
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,TRUE)
         RETURNING *`,
        [
          id,
          input.scope,
          userId,
          provider,
          label,
          baseUrl,
          defaultModel,
          JSON.stringify(allowedModels),
          ciphertext,
          hint,
          Boolean(input.isDefault),
        ],
      )
      await client.query('COMMIT')
      this.invalidateProviderKeyCache(input.scope === 'user' && userId ? userId : undefined)
      return this.mapProviderKeyRow(rows[0]!)
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  async listUserProviderKeys(userId: string): Promise<ProviderKeyRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM provider_keys
       WHERE scope = 'user' AND user_id = $1
       ORDER BY provider ASC, is_default DESC, created_at DESC`,
      [userId],
    )
    return rows.map((r) => this.mapProviderKeyRow(r))
  }

  async listPlatformProviderKeys(): Promise<ProviderKeyRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM provider_keys
       WHERE scope = 'platform'
       ORDER BY provider ASC, is_default DESC, created_at DESC`,
    )
    return rows.map((r) => this.mapProviderKeyRow(r))
  }

  /** Sanitized summary of enabled platform providers visible to ordinary users (NO key material or hints). */
  async listAvailablePlatformProviders(): Promise<
    Array<{ provider: LlmProviderId; label: string; defaultModel: string; allowedModels: string[] }>
  > {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (provider) provider, label, default_model, allowed_models
       FROM provider_keys
       WHERE scope = 'platform' AND enabled = TRUE
       ORDER BY provider ASC, is_default DESC, updated_at DESC`,
    )
    return rows.map((r) => ({
      provider: r.provider as LlmProviderId,
      label: String(r.label),
      defaultModel: String(r.default_model ?? ''),
      allowedModels: this.parseAllowedModels(r.allowed_models),
    }))
  }

  async getDecryptedProviderKeyById(
    keyId: string,
    actorUserId: string,
    isAdmin: boolean,
  ): Promise<ResolvedProviderKey | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM provider_keys WHERE id = $1', [keyId])
    const r = rows[0]
    if (!r) return undefined
    if (r.scope === 'platform' && !isAdmin) {
      throw new Error('Only administrators may access platform API keys')
    }
    if (r.scope === 'user' && r.user_id !== actorUserId && !isAdmin) {
      throw new Error('Access denied: key belongs to another user')
    }
    return {
      id: String(r.id),
      scope: r.scope as 'user' | 'platform',
      provider: r.provider as LlmProviderId,
      label: String(r.label),
      apiKey: decryptApiKey(String(r.key_ciphertext)),
      baseUrl: String(r.base_url ?? ''),
      defaultModel: String(r.default_model ?? ''),
      allowedModels: this.parseAllowedModels(r.allowed_models),
    }
  }

  async updateProviderKey(
    keyId: string,
    actorUserId: string,
    isAdmin: boolean,
    patch: {
      label?: string
      apiKey?: string
      baseUrl?: string
      defaultModel?: string
      allowedModels?: string[]
      isDefault?: boolean
      enabled?: boolean
    },
  ): Promise<ProviderKeyRecord | undefined> {
    const { rows: existingRows } = await this.pool.query('SELECT * FROM provider_keys WHERE id = $1', [keyId])
    const existing = existingRows[0]
    if (!existing) return undefined

    // Strict ownership enforcement: standard users may ONLY edit their own user-scoped keys
    if (existing.scope === 'platform' && !isAdmin) {
      throw new Error('Only administrators may modify platform API keys')
    }
    if (existing.scope === 'user' && existing.user_id !== actorUserId && !isAdmin) {
      throw new Error('Access denied: key belongs to another user')
    }

    const sets: string[] = ['updated_at = NOW()']
    const values: unknown[] = []
    let idx = 1

    if (patch.label !== undefined) {
      sets.push(`label = $${idx++}`)
      values.push(patch.label.trim().slice(0, 80))
    }
    if (patch.baseUrl !== undefined) {
      sets.push(`base_url = $${idx++}`)
      values.push(patch.baseUrl.trim().slice(0, 256))
    }
    if (patch.defaultModel !== undefined) {
      sets.push(`default_model = $${idx++}`)
      values.push(patch.defaultModel.trim().slice(0, 128))
    }
    if (patch.allowedModels !== undefined) {
      sets.push(`allowed_models = $${idx++}::jsonb`)
      values.push(JSON.stringify(this.parseAllowedModels(patch.allowedModels)))
    }
    if (patch.apiKey !== undefined && patch.apiKey.trim().length > 0) {
      sets.push(`key_ciphertext = $${idx++}`)
      values.push(encryptApiKey(patch.apiKey))
      sets.push(`key_hint = $${idx++}`)
      values.push(maskApiKey(patch.apiKey))
    }
    if (patch.enabled !== undefined) {
      sets.push(`enabled = $${idx++}`)
      values.push(Boolean(patch.enabled))
    }
    if (patch.isDefault !== undefined) {
      sets.push(`is_default = $${idx++}`)
      values.push(Boolean(patch.isDefault))
    }

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (patch.isDefault === true) {
        if (existing.scope === 'user') {
          await client.query(
            `UPDATE provider_keys SET is_default = FALSE WHERE scope = 'user' AND user_id = $1 AND provider = $2 AND id <> $3`,
            [existing.user_id, existing.provider, keyId],
          )
        } else {
          await client.query(
            `UPDATE provider_keys SET is_default = FALSE WHERE scope = 'platform' AND provider = $1 AND id <> $2`,
            [existing.provider, keyId],
          )
        }
      }
      values.push(keyId)
      const { rows } = await client.query(
        `UPDATE provider_keys SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
        values,
      )
      await client.query('COMMIT')
      this.invalidateProviderKeyCache(
        existing.scope === 'user' && existing.user_id ? String(existing.user_id) : undefined,
      )
      return rows[0] ? this.mapProviderKeyRow(rows[0]) : undefined
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  async deleteProviderKey(keyId: string, actorUserId: string, isAdmin: boolean): Promise<boolean> {
    const { rows } = await this.pool.query('SELECT scope, user_id FROM provider_keys WHERE id = $1', [keyId])
    const existing = rows[0]
    if (!existing) return false
    if (existing.scope === 'platform' && !isAdmin) {
      throw new Error('Only administrators may delete platform API keys')
    }
    if (existing.scope === 'user' && existing.user_id !== actorUserId && !isAdmin) {
      throw new Error('Access denied: key belongs to another user')
    }
    const { rowCount } = await this.pool.query('DELETE FROM provider_keys WHERE id = $1', [keyId])
    if (rowCount && rowCount > 0) {
      this.invalidateProviderKeyCache(
        existing.scope === 'user' && existing.user_id ? String(existing.user_id) : undefined,
      )
      return true
    }
    return false
  }

  /**
   * Resolve the effective decrypted API key for `userId` and `provider` at runtime:
   *   1. User's own active BYOK key (if `quota.allowByok` is true)
   *   2. Fallback to Admin's active Platform key (if `quota.allowPlatformKeys` is true)
   * Plaintext is decrypted ONLY in memory and never exposed to other users or sandboxes.
   *
   * Hot-path invariants (INV-HP-2):
   *   - Pure read: NEVER issues per-call `UPDATE provider_keys SET last_used_at` row locks!
   *   - 20s bounded LRU cache (`providerKeyCache`) invalidated immediately on local & Pub/Sub mutations.
   *   - `last_used_at` is updated asynchronously via a 60s-throttled batch flush (`touchProviderKeyLastUsed`).
   */
  async resolveEffectiveProviderKey(
    userId: string,
    rawProvider: string,
    opts?: { bypassCache?: boolean },
  ): Promise<ResolvedProviderKey | undefined> {
    const provider = assertValidProvider(rawProvider)
    const cacheKey = `${userId}:${provider}`
    if (!opts?.bypassCache) {
      const cached = this.providerKeyCache.get(cacheKey)
      if (cached !== undefined) {
        if (cached === null) return undefined
        this.touchProviderKeyLastUsed(cached.id)
        return { ...cached, allowedModels: [...cached.allowedModels] }
      }
    }

    const startKeyGlobalGen = this.providerKeyGlobalGen
    const startKeyUserGen = this.providerKeyUserGen.get(userId) ?? 0
    const startUserGlobalGen = this.userGlobalGen
    const startUserGen = this.userGen.get(userId) ?? 0
    const canCache = (): boolean =>
      this.providerKeyGlobalGen === startKeyGlobalGen &&
      (this.providerKeyUserGen.get(userId) ?? 0) === startKeyUserGen &&
      this.userGlobalGen === startUserGlobalGen &&
      (this.userGen.get(userId) ?? 0) === startUserGen

    const user = await this.findUserById(userId, opts)
    if (!user || user.status !== 'active') {
      if (canCache()) this.providerKeyCache.set(cacheKey, null)
      return undefined
    }

    if (user.quota.allowByok || user.role === 'admin') {
      const { rows } = await this.pool.query(
        `SELECT * FROM provider_keys
         WHERE scope = 'user' AND user_id = $1 AND provider = $2 AND enabled = TRUE
         ORDER BY is_default DESC, updated_at DESC
         LIMIT 1`,
        [userId, provider],
      )
      if (rows[0]) {
        const r = rows[0]
        const resolved: ResolvedProviderKey = {
          id: String(r.id),
          scope: 'user',
          provider,
          label: String(r.label),
          apiKey: decryptApiKey(String(r.key_ciphertext)),
          baseUrl: String(r.base_url ?? ''),
          defaultModel: String(r.default_model ?? ''),
          allowedModels: this.parseAllowedModels(r.allowed_models),
        }
        if (canCache()) this.providerKeyCache.set(cacheKey, resolved)
        this.touchProviderKeyLastUsed(resolved.id)
        return { ...resolved, allowedModels: [...resolved.allowedModels] }
      }
    }

    if (user.quota.allowPlatformKeys || user.role === 'admin') {
      const { rows } = await this.pool.query(
        `SELECT * FROM provider_keys
         WHERE scope = 'platform' AND provider = $1 AND enabled = TRUE
         ORDER BY is_default DESC, updated_at DESC
         LIMIT 1`,
        [provider],
      )
      if (rows[0]) {
        const r = rows[0]
        const resolved: ResolvedProviderKey = {
          id: String(r.id),
          scope: 'platform',
          provider,
          label: String(r.label),
          apiKey: decryptApiKey(String(r.key_ciphertext)),
          baseUrl: String(r.base_url ?? ''),
          defaultModel: String(r.default_model ?? ''),
          allowedModels: this.parseAllowedModels(r.allowed_models),
        }
        if (canCache()) this.providerKeyCache.set(cacheKey, resolved)
        this.touchProviderKeyLastUsed(resolved.id)
        return { ...resolved, allowedModels: [...resolved.allowedModels] }
      }
    }

    if (canCache()) this.providerKeyCache.set(cacheKey, null)
    return undefined
  }

  /**
   * List ALL effective authorized providers for `userId` (user BYOK overrides platform per provider).
   * Used to dynamically construct per-user `models/catalog` and `credentials.listRecords()`.
   */
  async listEffectiveProvidersForUser(userId: string): Promise<ResolvedProviderKey[]> {
    const user = await this.findUserById(userId)
    if (!user || user.status !== 'active') return []
    const byProvider = new Map<LlmProviderId, ResolvedProviderKey>()

    if (user.quota.allowPlatformKeys || user.role === 'admin') {
      const { rows } = await this.pool.query(
        `SELECT DISTINCT ON (provider) *
         FROM provider_keys
         WHERE scope = 'platform' AND enabled = TRUE
         ORDER BY provider ASC, is_default DESC, updated_at DESC`,
      )
      for (const r of rows) {
        const provider = r.provider as LlmProviderId
        byProvider.set(provider, {
          id: String(r.id),
          scope: 'platform',
          provider,
          label: String(r.label),
          apiKey: decryptApiKey(String(r.key_ciphertext)),
          baseUrl: String(r.base_url ?? ''),
          defaultModel: String(r.default_model ?? ''),
          allowedModels: this.parseAllowedModels(r.allowed_models),
        })
      }
    }

    if (user.quota.allowByok || user.role === 'admin') {
      const { rows } = await this.pool.query(
        `SELECT DISTINCT ON (provider) *
         FROM provider_keys
         WHERE scope = 'user' AND user_id = $1 AND enabled = TRUE
         ORDER BY provider ASC, is_default DESC, updated_at DESC`,
        [userId],
      )
      for (const r of rows) {
        const provider = r.provider as LlmProviderId
        byProvider.set(provider, {
          id: String(r.id),
          scope: 'user',
          provider,
          label: String(r.label),
          apiKey: decryptApiKey(String(r.key_ciphertext)),
          baseUrl: String(r.base_url ?? ''),
          defaultModel: String(r.default_model ?? ''),
          allowedModels: this.parseAllowedModels(r.allowed_models),
        })
      }
    }

    return [...byProvider.values()]
  }

  /**
   * Self-service password change: verifies current password, updates scrypt hash,
   * and revokes all OTHER auth sessions for this user (optionally keeping current session).
   */
  async changeOwnPassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepRawToken?: string,
    keepTokenHash?: string,
  ): Promise<void> {
    if (!newPassword || newPassword.length < 6) {
      throw new Error('新密码长度至少 6 位')
    }
    const { rows } = await this.pool.query<{ password_hash: string; status: string }>(
      'SELECT password_hash, status FROM users WHERE id = $1',
      [userId],
    )
    const row = rows[0]
    if (!row || row.status !== 'active') {
      throw new Error('用户不存在或已被禁用')
    }
    const valid = await verifyPassword(currentPassword, row.password_hash)
    if (!valid) {
      throw new Error('当前密码不正确')
    }
    const nextHash = await hashPassword(newPassword)
    await this.pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [nextHash, userId],
    )
    this.invalidateUserCache(userId)
    const keepHash = keepTokenHash?.trim() || (keepRawToken ? sha256Hex(keepRawToken) : '')
    if (keepHash) {
      await this.pool.query(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL AND token_hash <> $2',
        [userId, keepHash],
      )
    } else {
      await this.revokeAllAuthSessionsForUser(userId)
    }
  }

  /**
   * Detailed per-user usage breakdown for today + last N days (requests, prompt/completion tokens,
   * sandbox execs, and daily rollup rows) for `/account` self-service visibility.
   */
  async getUserUsageSummary(
    userId: string,
    days = 7,
  ): Promise<{
    today: { requests: number; promptTokens: number; completionTokens: number; totalTokens: number; sandboxExecs: number }
    period: { days: number; requests: number; promptTokens: number; completionTokens: number; totalTokens: number; sandboxExecs: number }
    daily: Array<{ date: string; requests: number; promptTokens: number; completionTokens: number; totalTokens: number; sandboxExecs: number }>
  }> {
    await this.ensureUsageLogsFlushed()
    const safeDays = Math.min(90, Math.max(1, Math.floor(days)))
    const { rows } = await this.pool.query<{
      day: string
      requests: string
      prompt_tokens: string
      completion_tokens: string
      sandbox_execs: string
    }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              COUNT(*)::text AS requests,
              COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::text AS completion_tokens,
              COUNT(*) FILTER (WHERE action = 'sandbox_exec')::text AS sandbox_execs
       FROM usage_logs
       WHERE user_id = $1 AND created_at >= NOW() - ($2::int || ' days')::interval
       GROUP BY 1
       ORDER BY 1 DESC`,
      [userId, safeDays],
    )
    const todayIso = new Date().toISOString().slice(0, 10)
    const daily = rows.map((r) => {
      const promptTokens = Number(r.prompt_tokens)
      const completionTokens = Number(r.completion_tokens)
      return {
        date: r.day,
        requests: Number(r.requests),
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        sandboxExecs: Number(r.sandbox_execs),
      }
    })
    const todayRow = daily.find((d) => d.date === todayIso) ?? {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      sandboxExecs: 0,
    }
    const period = daily.reduce(
      (acc, d) => ({
        days: safeDays,
        requests: acc.requests + d.requests,
        promptTokens: acc.promptTokens + d.promptTokens,
        completionTokens: acc.completionTokens + d.completionTokens,
        totalTokens: acc.totalTokens + d.totalTokens,
        sandboxExecs: acc.sandboxExecs + d.sandboxExecs,
      }),
      { days: safeDays, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, sandboxExecs: 0 },
    )
    return {
      today: {
        requests: todayRow.requests,
        promptTokens: todayRow.promptTokens,
        completionTokens: todayRow.completionTokens,
        totalTokens: todayRow.totalTokens,
        sandboxExecs: todayRow.sandboxExecs,
      },
      period,
      daily,
    }
  }

  /**
   * Archive or purge a deleted user's workspace directory safely under `usersRoot`.
   */
  async handleDeletedUserWorkspace(
    userId: string,
    dshHome: string,
    action: 'keep' | 'archive' | 'purge',
  ): Promise<{ action: string; archivePath?: string }> {
    if (action === 'keep') return { action: 'keep' }
    const userDir = path.resolve(this.usersRoot, userId)
    if (!userDir.startsWith(path.resolve(this.usersRoot) + path.sep)) {
      throw new Error('Refusing workspace operation outside usersRoot')
    }
    try {
      await fs.access(userDir)
    } catch {
      return { action }
    }
    if (action === 'purge') {
      await fs.rm(userDir, { recursive: true, force: true })
      return { action: 'purge' }
    }
    const archivesDir = path.resolve(dshHome, 'archives')
    await fs.mkdir(archivesDir, { recursive: true, mode: 0o750 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const archivePath = path.join(archivesDir, `${userId}_${stamp}`)
    await fs.rename(userDir, archivePath)
    return { action: 'archive', archivePath }
  }

  // ── Per-User Frontend Profiles & Client Cordis Plugins ──────────────────────

  async getUserFrontendProfile(userId: string): Promise<UserFrontendProfile> {
    const { rows } = await this.pool.query<{ profile_json: unknown; updated_at: string | Date }>(
      'SELECT profile_json, updated_at FROM user_frontend_profiles WHERE user_id = $1',
      [userId],
    )
    const row = rows[0]
    if (!row) return normalizeUserFrontendProfile({})
    return normalizeUserFrontendProfile(row.profile_json, new Date(row.updated_at).toISOString())
  }

  async upsertUserFrontendProfile(
    userId: string,
    patch: Partial<UserFrontendProfile>,
  ): Promise<UserFrontendProfile> {
    const current = await this.getUserFrontendProfile(userId)
    const merged = normalizeUserFrontendProfile({
      theme: { ...current.theme, ...(patch.theme ?? {}) },
      features: { ...current.features, ...(patch.features ?? {}) },
      slotPreferences: { ...current.slotPreferences, ...(patch.slotPreferences ?? {}) },
    })
    const { rows } = await this.pool.query<{ updated_at: string | Date }>(
      `INSERT INTO user_frontend_profiles (user_id, profile_json, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET profile_json = EXCLUDED.profile_json,
             updated_at = NOW()
       RETURNING updated_at`,
      [userId, JSON.stringify({ theme: merged.theme, features: merged.features, slotPreferences: merged.slotPreferences })],
    )
    return { ...merged, updatedAt: new Date(rows[0]!.updated_at).toISOString() }
  }

  async listUserClientPlugins(userId: string, includeCompiled = false): Promise<UserClientPluginRecord[]> {
    const cols = includeCompiled
      ? '*'
      : `id, owner_user_id, slug, name, description, target_slots, source_code, '' AS compiled_js,
         compiled_rev, external_deps, inject_services, isolation_mode, config_json, enabled, visibility, created_at, updated_at`
    const { rows } = await this.pool.query(
      `SELECT ${cols}
       FROM user_client_plugins
       WHERE owner_user_id = $1
       ORDER BY created_at ASC`,
      [userId],
    )
    return rows.map((r) => mapUserClientPluginRow(r))
  }

  async listEnabledUserClientPlugins(userId: string): Promise<UserClientPluginRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT id, owner_user_id, slug, name, description, target_slots, '' AS source_code, '' AS compiled_js,
              compiled_rev, external_deps, inject_services, isolation_mode, config_json, enabled, visibility, created_at, updated_at
       FROM user_client_plugins
       WHERE owner_user_id = $1 AND enabled = TRUE AND compiled_rev <> ''
       ORDER BY created_at ASC`,
      [userId],
    )
    return rows.map((r) => mapUserClientPluginRow(r))
  }

  async getUserClientPluginById(pluginId: string): Promise<UserClientPluginRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM user_client_plugins WHERE id = $1', [pluginId])
    return rows[0] ? mapUserClientPluginRow(rows[0]) : undefined
  }

  async createUserClientPlugin(input: {
    ownerUserId: string
    slug: string
    name: string
    description?: string
    targetSlots?: string[]
    sourceCode: string
    compiledJs: string
    compiledRev: string
    externalDeps: string[]
    injectServices: string[]
    isolationMode?: ClientPluginIsolationMode
    config?: Record<string, unknown>
    enabled?: boolean
  }): Promise<UserClientPluginRecord> {
    const slug = sanitizePluginSlug(input.slug)
    const cleanName = input.name.trim().slice(0, 80)
    if (!cleanName) throw new Error('Plugin name is required')
    const id = `uplug_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const isolation = normalizeIsolationMode(input.isolationMode)
    const { rows } = await this.pool.query(
      `INSERT INTO user_client_plugins (
         id, owner_user_id, slug, name, description, target_slots,
         source_code, compiled_js, compiled_rev, external_deps, inject_services,
         isolation_mode, config_json, enabled, visibility
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'private')
       RETURNING *`,
      [
        id,
        input.ownerUserId,
        slug,
        cleanName,
        (input.description ?? '').trim().slice(0, 300),
        (input.targetSlots ?? []).slice(0, 20),
        input.sourceCode,
        input.compiledJs,
        input.compiledRev,
        input.externalDeps,
        input.injectServices,
        isolation,
        JSON.stringify(input.config ?? {}),
        input.enabled ?? true,
      ],
    )
    return mapUserClientPluginRow(rows[0]!)
  }

  async updateUserClientPlugin(
    pluginId: string,
    actorUserId: string,
    isAdmin: boolean,
    patch: {
      name?: string
      description?: string
      targetSlots?: string[]
      sourceCode?: string
      compiledJs?: string
      compiledRev?: string
      externalDeps?: string[]
      injectServices?: string[]
      isolationMode?: ClientPluginIsolationMode
      config?: Record<string, unknown>
      enabled?: boolean
      visibility?: 'private' | 'published'
    },
  ): Promise<UserClientPluginRecord | undefined> {
    const existing = await this.getUserClientPluginById(pluginId)
    if (!existing) return undefined
    if (existing.ownerUserId !== actorUserId && !isAdmin) {
      throw new Error('Access denied: cannot modify another user\'s frontend plugin')
    }
    if (patch.visibility === 'published' && !isAdmin) {
      throw new Error('Only administrators may publish a frontend plugin globally')
    }

    const sets: string[] = ['updated_at = NOW()']
    const vals: unknown[] = []
    const push = (col: string, val: unknown): void => {
      vals.push(val)
      sets.push(`${col} = $${vals.length}`)
    }

    if (patch.name !== undefined) push('name', patch.name.trim().slice(0, 80))
    if (patch.description !== undefined) push('description', patch.description.trim().slice(0, 300))
    if (patch.targetSlots !== undefined) push('target_slots', patch.targetSlots.slice(0, 20))
    if (patch.sourceCode !== undefined) push('source_code', patch.sourceCode)
    if (patch.compiledJs !== undefined) push('compiled_js', patch.compiledJs)
    if (patch.compiledRev !== undefined) push('compiled_rev', patch.compiledRev)
    if (patch.externalDeps !== undefined) push('external_deps', patch.externalDeps)
    if (patch.injectServices !== undefined) push('inject_services', patch.injectServices)
    if (patch.isolationMode !== undefined) push('isolation_mode', normalizeIsolationMode(patch.isolationMode))
    if (patch.config !== undefined) push('config_json', JSON.stringify(patch.config))
    if (patch.enabled !== undefined) push('enabled', Boolean(patch.enabled))
    if (patch.visibility !== undefined) push('visibility', patch.visibility)

    vals.push(pluginId)
    const { rows } = await this.pool.query(
      `UPDATE user_client_plugins SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals,
    )
    return rows[0] ? mapUserClientPluginRow(rows[0]) : undefined
  }

  async deleteUserClientPlugin(pluginId: string, actorUserId: string, isAdmin: boolean): Promise<boolean> {
    const existing = await this.getUserClientPluginById(pluginId)
    if (!existing) return false
    if (existing.ownerUserId !== actorUserId && !isAdmin) {
      throw new Error('Access denied: cannot delete another user\'s frontend plugin')
    }
    const res = await this.pool.query('DELETE FROM user_client_plugins WHERE id = $1', [pluginId])
    return (res.rowCount ?? 0) > 0
  }
}

export type ClientPluginIsolationMode = 'none' | 'style' | 'script' | 'scriptandstyle'

export interface UserFrontendThemeConfig {
  accentColor: string
  backgroundImage: string
  backgroundOpacity: number
  blurPx: number
  brandName: string
  customCssVars: Record<string, string>
}

export interface UserFrontendFeatureFlags {
  openui: boolean
  sidebarBrowser: boolean
  userTheme: boolean
}

export interface UserFrontendProfile {
  theme: UserFrontendThemeConfig
  features: UserFrontendFeatureFlags
  slotPreferences: Record<string, unknown>
  updatedAt?: string
}

export interface UserClientPluginRecord {
  id: string
  ownerUserId: string
  slug: string
  name: string
  description: string
  targetSlots: string[]
  sourceCode: string
  compiledJs: string
  compiledRev: string
  externalDeps: string[]
  injectServices: string[]
  isolationMode: ClientPluginIsolationMode
  config: Record<string, unknown>
  enabled: boolean
  visibility: 'private' | 'published'
  createdAt: string
  updatedAt: string
}

export const DEFAULT_USER_FRONTEND_PROFILE: UserFrontendProfile = {
  theme: {
    accentColor: '',
    backgroundImage: '',
    backgroundOpacity: 0.22,
    blurPx: 0,
    brandName: '',
    customCssVars: {},
  },
  features: {
    openui: true,
    sidebarBrowser: true,
    userTheme: true,
  },
  slotPreferences: {},
}

export function sanitizePluginSlug(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  if (clean.length < 2) {
    throw new Error('插件标识 (slug) 须包含至少 2 个小写字母或数字')
  }
  return clean
}

function normalizeIsolationMode(raw: unknown): ClientPluginIsolationMode {
  if (raw === 'style' || raw === 'script' || raw === 'scriptandstyle') return raw
  return 'none'
}

function sanitizeSafeCssUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().slice(0, 1000)
  if (!trimmed) return ''
  // Allow clean CSS gradients or https:// / http:// image URLs only
  if (/^(linear-gradient|radial-gradient|conic-gradient)\([^;{}<>]{1,400}\)$/i.test(trimmed)) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
  } catch {
    // reject invalid / javascript: / data:text/html
  }
  return ''
}

function sanitizeSafeColor(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().slice(0, 64)
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed
  if (/^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(trimmed)) return trimmed
  return ''
}

export function normalizeUserFrontendProfile(raw: unknown, updatedAt?: string): UserFrontendProfile {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const t = rec.theme && typeof rec.theme === 'object' ? (rec.theme as Record<string, unknown>) : {}
  const f = rec.features && typeof rec.features === 'object' ? (rec.features as Record<string, unknown>) : {}
  const sp =
    rec.slotPreferences && typeof rec.slotPreferences === 'object' && !Array.isArray(rec.slotPreferences)
      ? (rec.slotPreferences as Record<string, unknown>)
      : {}

  const customCssVars: Record<string, string> = {}
  if (t.customCssVars && typeof t.customCssVars === 'object' && !Array.isArray(t.customCssVars)) {
    for (const [k, v] of Object.entries(t.customCssVars as Record<string, unknown>)) {
      if (/^--[a-zA-Z0-9_-]{1,64}$/.test(k) && typeof v === 'string' && !/[;{}<>]|url\s*\(/i.test(v)) {
        customCssVars[k] = v.trim().slice(0, 120)
      }
    }
  }

  const opacityNum = Number(t.backgroundOpacity)
  const blurNum = Number(t.blurPx)

  return {
    theme: {
      accentColor: sanitizeSafeColor(t.accentColor),
      backgroundImage: sanitizeSafeCssUrl(t.backgroundImage),
      backgroundOpacity: Number.isFinite(opacityNum) ? Math.min(0.95, Math.max(0.05, opacityNum)) : 0.22,
      blurPx: Number.isFinite(blurNum) ? Math.min(32, Math.max(0, Math.round(blurNum))) : 0,
      brandName: typeof t.brandName === 'string' ? t.brandName.trim().slice(0, 40) : '',
      customCssVars,
    },
    features: {
      openui: f.openui === undefined ? true : Boolean(f.openui),
      sidebarBrowser: f.sidebarBrowser === undefined ? true : Boolean(f.sidebarBrowser),
      userTheme: f.userTheme === undefined ? true : Boolean(f.userTheme),
    },
    slotPreferences: sp,
    ...(updatedAt ? { updatedAt } : {}),
  }
}

function mapUserClientPluginRow(row: Record<string, unknown>): UserClientPluginRecord {
  return {
    id: String(row.id),
    ownerUserId: String(row.owner_user_id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ''),
    targetSlots: Array.isArray(row.target_slots) ? row.target_slots.map(String) : [],
    sourceCode: String(row.source_code ?? ''),
    compiledJs: String(row.compiled_js ?? ''),
    compiledRev: String(row.compiled_rev ?? ''),
    externalDeps: Array.isArray(row.external_deps) ? row.external_deps.map(String) : [],
    injectServices: Array.isArray(row.inject_services) ? row.inject_services.map(String) : [],
    isolationMode: normalizeIsolationMode(row.isolation_mode),
    config:
      row.config_json && typeof row.config_json === 'object' && !Array.isArray(row.config_json)
        ? (row.config_json as Record<string, unknown>)
        : {},
    enabled: Boolean(row.enabled),
    visibility: row.visibility === 'published' ? 'published' : 'private',
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  }
}
