import crypto from 'node:crypto'

export type LlmProviderId = 'deepseek' | 'anthropic' | 'gemini' | 'openai' | 'openai-compatible'

export const SUPPORTED_LLM_PROVIDERS: ReadonlyArray<{
  id: LlmProviderId
  name: string
  defaultBaseUrl: string
  suggestedModels: string[]
}> = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com',
    suggestedModels: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    defaultBaseUrl: 'https://api.anthropic.com',
    suggestedModels: ['claude-sonnet-4-20250514', 'claude-opus-4-20250514', 'claude-3-7-sonnet-20250219'],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    suggestedModels: ['gpt-4.1', 'o4-mini', 'gpt-4o'],
  },
  {
    id: 'openai-compatible',
    name: 'OpenAI Compatible (Custom)',
    defaultBaseUrl: '',
    suggestedModels: [],
  },
]

const VALID_PROVIDERS = new Set<string>(SUPPORTED_LLM_PROVIDERS.map((p) => p.id))

export function assertValidProvider(raw: string): LlmProviderId {
  const normalized = raw.trim().toLowerCase()
  if (!VALID_PROVIDERS.has(normalized)) {
    throw new Error(`Unsupported provider "${raw}". Supported: ${[...VALID_PROVIDERS].join(', ')}`)
  }
  return normalized as LlmProviderId
}

const derivedKeyCache = new Map<string, Buffer>()

/**
 * Derive and cache a deterministic 32-byte AES-256 key from the configured server secret.
 * Caching avoids repeated scrypt CPU overhead on hot-path BYOK key resolution (~2000x faster).
 */
function deriveAesKey(masterSecret: string): Buffer {
  let key = derivedKeyCache.get(masterSecret)
  if (!key) {
    key = crypto.scryptSync(masterSecret, 'dsh-server-key-vault-v1', 32)
    derivedKeyCache.set(masterSecret, key)
  }
  return key
}

export function getMasterKeySecret(): string {
  const configured = (
    process.env.DSH_SERVER_KEY_ENCRYPTION_SECRET ??
    process.env.DSH_SERVER_COOKIE_SECRET ??
    ''
  ).trim()
  if (configured.length >= 16) return configured
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'DSH_SERVER_KEY_ENCRYPTION_SECRET (or DSH_SERVER_COOKIE_SECRET) must be set to at least 16 characters when NODE_ENV=production',
    )
  }
  return configured || 'dsh-server-dev-default-master-key-change-in-prod'
}

/**
 * Encrypt an API key with AES-256-GCM (random 96-bit IV + 128-bit auth tag).
 * Ciphertext format: `v1:<ivHex>:<tagHex>:<cipherHex>`
 */
export function encryptApiKey(plaintext: string, masterSecret = getMasterKeySecret()): string {
  const clean = plaintext.trim()
  if (clean.length < 8) {
    throw new Error('API key is too short (minimum 8 characters)')
  }
  const key = deriveAesKey(masterSecret)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

/**
 * Decrypt an AES-256-GCM ciphertext produced by {@link encryptApiKey}.
 */
export function decryptApiKey(ciphertext: string, masterSecret = getMasterKeySecret()): string {
  const parts = ciphertext.split(':')
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted API key format')
  }
  const key = deriveAesKey(masterSecret)
  const iv = Buffer.from(parts[1]!, 'hex')
  const tag = Buffer.from(parts[2]!, 'hex')
  const data = Buffer.from(parts[3]!, 'hex')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
  return decrypted.toString('utf8')
}

/**
 * Produce a safe display mask (e.g. `sk-a****9f2c`) so plaintext keys are never returned.
 */
export function maskApiKey(plaintext: string): string {
  const clean = plaintext.trim()
  if (clean.length <= 8) return '****' + clean.slice(-2)
  const prefix = clean.slice(0, 4)
  const suffix = clean.slice(-4)
  return `${prefix}****${suffix}`
}
