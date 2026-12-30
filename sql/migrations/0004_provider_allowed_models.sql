-- Add per-provider allowed models whitelist for platform keys (empty array = allow all models from that provider)
ALTER TABLE provider_keys
  ADD COLUMN IF NOT EXISTS allowed_models JSONB NOT NULL DEFAULT '[]'::jsonb;
