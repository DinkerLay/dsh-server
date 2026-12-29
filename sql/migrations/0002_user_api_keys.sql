-- 0002: Per-user BYOK & Admin Platform API Key Management (AES-256-GCM encrypted)
-- Supports DeepSeek, Anthropic Claude, Google Gemini, OpenAI, and OpenAI-Compatible endpoints.

ALTER TABLE user_quotas
  ADD COLUMN IF NOT EXISTS allow_byok BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS allow_platform_keys BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS provider_keys (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('user', 'platform')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('deepseek', 'anthropic', 'gemini', 'openai', 'openai-compatible')),
  label TEXT NOT NULL,
  base_url TEXT NOT NULL DEFAULT '',
  default_model TEXT NOT NULL DEFAULT '',
  key_ciphertext TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_provider_keys_scope_user CHECK (
    (scope = 'platform' AND user_id IS NULL) OR
    (scope = 'user' AND user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_keys_user
  ON provider_keys (user_id, provider, enabled)
  WHERE scope = 'user';

CREATE INDEX IF NOT EXISTS idx_provider_keys_platform
  ON provider_keys (provider, enabled)
  WHERE scope = 'platform';
