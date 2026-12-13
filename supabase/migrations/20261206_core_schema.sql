-- Engram core schema (idempotent — safe to run multiple times)
-- Requires: pgvector extension

CREATE EXTENSION IF NOT EXISTS vector;

-- ─── engram_memories ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS engram_memories (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     TEXT NOT NULL,
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS embedding   vector(768);
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS mem_type    TEXT NOT NULL DEFAULT 'fact';
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS category    TEXT NOT NULL DEFAULT 'other';
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS src_agent   TEXT;
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS tgt_agent   TEXT;
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS strength    FLOAT DEFAULT 1.0;
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS is_latest   BOOLEAN DEFAULT TRUE;
ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS expires_at  TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_em_user_latest  ON engram_memories (user_id, is_latest);
CREATE INDEX IF NOT EXISTS idx_em_user_created ON engram_memories (user_id, created_at DESC);

ALTER TABLE engram_memories ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='engram_memories' AND policyname='em_service_all') THEN
    CREATE POLICY em_service_all ON engram_memories USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── engram_profiles ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS engram_profiles (
  user_id      TEXT PRIMARY KEY,
  static_facts TEXT[] DEFAULT '{}',
  dynamic_ctx  TEXT[] DEFAULT '{}',
  updated_at   TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE engram_profiles ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='engram_profiles' AND policyname='ep_service_all') THEN
    CREATE POLICY ep_service_all ON engram_profiles USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── engram_api_keys ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS engram_api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  name         TEXT,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ak_user ON engram_api_keys (user_id);
CREATE INDEX IF NOT EXISTS idx_ak_hash ON engram_api_keys (key_hash);

ALTER TABLE engram_api_keys ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='engram_api_keys' AND policyname='ak_service_all') THEN
    CREATE POLICY ak_service_all ON engram_api_keys USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── engram_audit_log ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS engram_audit_log (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    TEXT NOT NULL,
  action     TEXT NOT NULL,
  query      TEXT,
  ai_model   TEXT,
  risk_score INT DEFAULT 0,
  flags      TEXT[] DEFAULT '{}',
  metadata   JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_al_user_created ON engram_audit_log (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_al_risk         ON engram_audit_log (risk_score DESC);

ALTER TABLE engram_audit_log ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='engram_audit_log' AND policyname='al_service_all') THEN
    CREATE POLICY al_service_all ON engram_audit_log USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── engram_webhook_configs ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS engram_webhook_configs (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    TEXT NOT NULL,
  name       TEXT,
  type       TEXT NOT NULL,
  url        TEXT NOT NULL,
  secret     TEXT,
  enabled    BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wh_user ON engram_webhook_configs (user_id);

ALTER TABLE engram_webhook_configs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='engram_webhook_configs' AND policyname='wh_service_all') THEN
    CREATE POLICY wh_service_all ON engram_webhook_configs USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── memory_spaces ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory_spaces (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  color       TEXT DEFAULT '#22c55e',
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ms_user ON memory_spaces (user_id);

ALTER TABLE memory_spaces ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='memory_spaces' AND policyname='ms_service_all') THEN
    CREATE POLICY ms_service_all ON memory_spaces USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── usage_monthly ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS usage_monthly (
  user_id      TEXT NOT NULL,
  month        TEXT NOT NULL,
  store_count  INT DEFAULT 0,
  search_count INT DEFAULT 0,
  ask_count    INT DEFAULT 0,
  PRIMARY KEY (user_id, month)
);

ALTER TABLE usage_monthly ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='usage_monthly' AND policyname='um_service_all') THEN
    CREATE POLICY um_service_all ON usage_monthly USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── user_subscriptions ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS user_subscriptions (
  user_id                TEXT PRIMARY KEY,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  plan                   TEXT DEFAULT 'free',
  status                 TEXT DEFAULT 'inactive',
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE user_subscriptions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='user_subscriptions' AND policyname='us_service_all') THEN
    CREATE POLICY us_service_all ON user_subscriptions USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ─── RPC: engram_search ───────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION engram_search(
  p_user_id  TEXT,
  p_embedding TEXT,
  p_limit    INT DEFAULT 5
)
RETURNS TABLE (
  id        UUID,
  content   TEXT,
  mem_type  TEXT,
  category  TEXT,
  src_agent TEXT,
  tgt_agent TEXT,
  score     FLOAT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    id,
    content,
    mem_type,
    category,
    src_agent,
    tgt_agent,
    1 - (embedding <=> p_embedding::vector) AS score
  FROM engram_memories
  WHERE user_id = p_user_id
    AND is_latest = TRUE
    AND (expires_at IS NULL OR expires_at > NOW())
    AND embedding IS NOT NULL
  ORDER BY embedding <=> p_embedding::vector
  LIMIT p_limit;
$$;

-- ─── RPC: engram_find_dup ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION engram_find_dup(
  p_user_id  TEXT,
  p_embedding TEXT
)
RETURNS TABLE (
  id         UUID,
  similarity FLOAT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    id,
    1 - (embedding <=> p_embedding::vector) AS similarity
  FROM engram_memories
  WHERE user_id = p_user_id
    AND is_latest = TRUE
    AND embedding IS NOT NULL
  ORDER BY embedding <=> p_embedding::vector
  LIMIT 1;
$$;

-- ─── RPC: increment_usage ────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION increment_usage(
  p_user_id   TEXT,
  p_month     TEXT,
  p_operation TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO usage_monthly (user_id, month, store_count, search_count, ask_count)
    VALUES (
      p_user_id, p_month,
      CASE WHEN p_operation = 'store'  THEN 1 ELSE 0 END,
      CASE WHEN p_operation = 'search' THEN 1 ELSE 0 END,
      CASE WHEN p_operation = 'ask'    THEN 1 ELSE 0 END
    )
  ON CONFLICT (user_id, month) DO UPDATE SET
    store_count  = usage_monthly.store_count  + CASE WHEN p_operation = 'store'  THEN 1 ELSE 0 END,
    search_count = usage_monthly.search_count + CASE WHEN p_operation = 'search' THEN 1 ELSE 0 END,
    ask_count    = usage_monthly.ask_count    + CASE WHEN p_operation = 'ask'    THEN 1 ELSE 0 END;
END;
$$;
