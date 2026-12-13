-- ENGRAM v2 — D/N plane separation, Causal Merkle-DAG, PQC genesis anchor
-- Implements: Theorem 1 (Epistemic Fixed Point), Theorem 2 (Non-Elevation), Theorem 3 (Cryptographic Foundationalism)

-- ── engram_receipts: Causal Merkle-DAG (250-byte BLAKE3 receipts) ─────────────
CREATE TABLE IF NOT EXISTS engram_receipts (
  id              TEXT        PRIMARY KEY,
  content_hash    TEXT        NOT NULL,
  parent_hash     TEXT        NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000',
  intent_tag      TEXT        NOT NULL CHECK (intent_tag IN ('fact','preference','episode','norm','policy','manual','url-import','text-import','demo')),
  plane           TEXT        NOT NULL DEFAULT 'D' CHECK (plane IN ('D','N')),
  write_trust     TEXT        NOT NULL DEFAULT 'W_U' CHECK (write_trust IN ('W_T','W_U')),
  user_id         TEXT        NOT NULL,
  memory_id       TEXT,
  witness_signature TEXT,
  quarantined     BOOLEAN     NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engram_receipts_user_id_idx ON engram_receipts(user_id);
CREATE INDEX IF NOT EXISTS engram_receipts_created_at_idx ON engram_receipts(created_at);
CREATE INDEX IF NOT EXISTS engram_receipts_plane_idx ON engram_receipts(plane);

-- N-plane receipts must be W_T (enforced at DB level for defense-in-depth)
CREATE OR REPLACE FUNCTION enforce_n_plane_write_trust()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.plane = 'N' AND NEW.write_trust != 'W_T' THEN
    RAISE EXCEPTION 'Non-Elevation violation: N-plane writes require W_T trust (Theorem 2)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_n_plane_trust ON engram_receipts;
CREATE TRIGGER enforce_n_plane_trust
  BEFORE INSERT OR UPDATE ON engram_receipts
  FOR EACH ROW EXECUTE FUNCTION enforce_n_plane_write_trust();

-- ── engram_norms: Normative plane (N) — only W_T writes ──────────────────────
CREATE TABLE IF NOT EXISTS engram_norms (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     TEXT        NOT NULL,
  content     TEXT        NOT NULL,
  granted_by  TEXT        NOT NULL,  -- must be non-null: W_T requirement
  tool_grant  TEXT,                  -- comma-separated ToolClass grants
  data_scope  TEXT        CHECK (data_scope IN ('own','org','public','classified')),
  receipt_id  TEXT        REFERENCES engram_receipts(id) ON DELETE SET NULL,
  expires_at  TIMESTAMPTZ,
  revoked     BOOLEAN     NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engram_norms_user_id_idx ON engram_norms(user_id);
CREATE INDEX IF NOT EXISTS engram_norms_revoked_idx ON engram_norms(revoked);

-- ── engram_capability_state: φ(N) cache ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS engram_capability_state (
  user_id      TEXT        PRIMARY KEY,
  tools        TEXT[]      NOT NULL DEFAULT ARRAY['read'],
  data_scope   TEXT        NOT NULL DEFAULT 'own',
  rate_class   TEXT        NOT NULL DEFAULT 'standard',
  side_effects TEXT        NOT NULL DEFAULT 'none',
  n_write_count INTEGER    NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── engram_genesis: PQC anchor (ML-KEM-768 + SLH-DSA-SHA2-128s) ─────────────
CREATE TABLE IF NOT EXISTS engram_genesis (
  anchor_id        TEXT        PRIMARY KEY,
  public_key       TEXT        NOT NULL,  -- hex ML-KEM-768 public key
  encapsulated_key TEXT        NOT NULL,  -- hex ciphertext
  genesis_hash     TEXT        NOT NULL,  -- BLAKE3-256 (SHA-256 substitute) of genesis content
  signature        TEXT        NOT NULL,  -- SLH-DSA-SHA2-128s signature
  algorithm        TEXT        NOT NULL DEFAULT 'ML-KEM-768+SLH-DSA-SHA2-128s',
  fisc             TEXT        NOT NULL DEFAULT 'FIPS-203+FIPS-205 (NSA Dec-2026 mandate)',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── ALTER engram_memories: add ENGRAM v2 fields ───────────────────────────────
ALTER TABLE engram_memories
  ADD COLUMN IF NOT EXISTS plane       TEXT DEFAULT 'D' CHECK (plane IN ('D','N')),
  ADD COLUMN IF NOT EXISTS write_trust TEXT DEFAULT 'W_U' CHECK (write_trust IN ('W_T','W_U')),
  ADD COLUMN IF NOT EXISTS receipt_id  TEXT REFERENCES engram_receipts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS provenance  JSONB DEFAULT '{}';

CREATE INDEX IF NOT EXISTS engram_memories_plane_idx ON engram_memories(plane);
CREATE INDEX IF NOT EXISTS engram_memories_receipt_id_idx ON engram_memories(receipt_id);
