-- Hybrid memory search: BM25 full-text + pgvector cosine + recency weighting
-- Fuses three signals: 0.65 × vector + 0.25 × BM25 + 0.10 × recency
-- Matches Funes-level retrieval quality while keeping ENGRAM's security layer

-- ─── 1. tsvector column ───────────────────────────────────────────────────────

ALTER TABLE engram_memories ADD COLUMN IF NOT EXISTS content_search_tsv tsvector;

-- Backfill existing rows (skip encrypted blobs — long base64 strings)
UPDATE engram_memories
SET content_search_tsv = to_tsvector('english', content)
WHERE content_search_tsv IS NULL
  AND content IS NOT NULL
  AND length(content) < 2000;

-- GIN index for fast full-text search
CREATE INDEX IF NOT EXISTS engram_memories_tsv_idx
ON engram_memories USING gin(content_search_tsv);

-- ─── 2. Auto-update trigger ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION engram_update_tsv()
RETURNS trigger AS $$
BEGIN
  -- Only index natural-language content; skip encrypted blobs (base64 >> 2000 chars)
  IF NEW.content IS NOT NULL AND length(NEW.content) < 2000 THEN
    NEW.content_search_tsv := to_tsvector('english', NEW.content);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS engram_memories_tsv_trig ON engram_memories;
CREATE TRIGGER engram_memories_tsv_trig
  BEFORE INSERT OR UPDATE OF content ON engram_memories
  FOR EACH ROW EXECUTE FUNCTION engram_update_tsv();

-- ─── 3. Hybrid search RPC ─────────────────────────────────────────────────────
-- Returns memories ranked by fused score:
--   0.65 × cosine similarity (semantic relevance)
--   0.25 × BM25 tf-idf      (keyword precision)
--   0.10 × recency           (1 / (1 + days_elapsed))

CREATE OR REPLACE FUNCTION engram_search_hybrid(
  p_user_id  TEXT,
  p_embedding TEXT,
  p_query    TEXT,
  p_limit    INT DEFAULT 5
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
