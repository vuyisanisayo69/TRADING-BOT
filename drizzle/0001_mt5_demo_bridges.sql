-- Apex Trader AI: durable MT5 Demo bridge metadata.
-- Safe to apply more than once. Live quotes, candles and positions remain in memory only.

CREATE TABLE IF NOT EXISTS public.mt5_demo_bridges (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE
    REFERENCES public.users(id) ON DELETE CASCADE,
  bridge_token_hash TEXT NOT NULL UNIQUE,
  bridge_token_preview TEXT NOT NULL,
  profile_json JSONB NOT NULL,
  revoked_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS mt5_demo_bridges_active_token_idx
  ON public.mt5_demo_bridges (bridge_token_hash)
  WHERE revoked_at IS NULL;
