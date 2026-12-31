-- Cross-agent memory namespaces
-- Multiple agents writing to the same namespace share a memory pool.
-- Default namespace 'default' preserves full backwards compatibility.

-- ─── 1. Add namespace column ──────────────────────────────────────────────────

ALTER TABLE engram_memories
  ADD COLUMN IF NOT EXISTS namespace TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS engram_memories_namespace_idx
  ON engram_memories (user_id, namespace);

-- ─── 2. Update engram_search (pure vector) to filter by namespace ─────────────

CREATE OR REPLACE FUNCTION engram_search(
  p_user_id   TEXT,
  p_embedding TEXT,
  p_limit     INT  DEFAULT 5,
  p_namespace TEXT DEFAULT 'default'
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
LANGUAGE sql STABLE AS $$
  SELECT
    id, content, mem_type, category, src_agent, tgt_agent,
    1 - (embedding <=> p_embedding::vector) AS score
  FROM engram_memories
  WHERE user_id   = p_user_id
    AND namespace = p_namespace
    AND is_latest = TRUE
    AND (expires_at IS NULL OR expires_at > NOW())
    AND embedding IS NOT NULL
  ORDER BY embedding <=> p_embedding::vector
  LIMIT p_limit;
$$;

-- ─── 3. Update engram_search_hybrid to filter by namespace ───────────────────

CREATE OR REPLACE FUNCTION engram_search_hybrid(
  p_user_id   TEXT,
  p_embedding TEXT,
  p_query     TEXT,
  p_limit     INT  DEFAULT 5,
  p_namespace TEXT DEFAULT 'default'
)
RETURNS TABLE (
  id         UUID,
  content    TEXT,
  mem_type   TEXT,
  category   TEXT,
  src_agent  TEXT,
  tgt_agent  TEXT,
  created_at TIMESTAMPTZ,
  score      FLOAT
)
LANGUAGE sql STABLE AS $$
  WITH
  base AS (
    SELECT id, content, mem_type, category, src_agent, tgt_agent,
           created_at, content_search_tsv, embedding
    FROM   engram_memories
    WHERE  user_id   = p_user_id
      AND  namespace = p_namespace
      AND  is_latest = TRUE
      AND  (expires_at IS NULL OR expires_at > NOW())
      AND  embedding IS NOT NULL
  ),
  vec AS (
    SELECT id,
           GREATEST(1 - (embedding <=> p_embedding::vector), 0) AS vec_score
    FROM   base
  ),
  bm25 AS (
    SELECT id,
           LEAST(ts_rank_cd(content_search_tsv,
                            plainto_tsquery('english', p_query)), 1.0) AS bm25_score
    FROM   base
    WHERE  content_search_tsv IS NOT NULL
      AND  length(trim(p_query)) > 0
      AND  content_search_tsv @@ plainto_tsquery('english', p_query)
  ),
  recency AS (
    SELECT id,
           1.0 / (1.0 + EXTRACT(EPOCH FROM (NOW() - created_at)) / 86400.0) AS rec_score
    FROM   base
  ),
  fused AS (
    SELECT b.id, b.content, b.mem_type, b.category,
           b.src_agent, b.tgt_agent, b.created_at,
           (
             0.65 * COALESCE(v.vec_score,  0) +
             0.25 * COALESCE(k.bm25_score, 0) +
             0.10 * COALESCE(r.rec_score,  0)
           ) AS score
    FROM   base b
    LEFT JOIN vec     v ON v.id = b.id
    LEFT JOIN bm25    k ON k.id = b.id
    LEFT JOIN recency r ON r.id = b.id
  )
  SELECT id, content, mem_type, category, src_agent, tgt_agent, created_at, score
  FROM   fused
  WHERE  score > 0.08
  ORDER  BY score DESC
  LIMIT  p_limit;
$$;

-- ─── 4. List namespaces for a user ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION engram_list_namespaces(p_user_id TEXT)
RETURNS TABLE (namespace TEXT, memory_count BIGINT, last_updated TIMESTAMPTZ)
LANGUAGE sql STABLE AS $$
  SELECT namespace,
         COUNT(*)        AS memory_count,
         MAX(created_at) AS last_updated
  FROM   engram_memories
  WHERE  user_id   = p_user_id
    AND  is_latest = TRUE
    AND  (expires_at IS NULL OR expires_at > NOW())
  GROUP  BY namespace
  ORDER  BY last_updated DESC;
$$;
