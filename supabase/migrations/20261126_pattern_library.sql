CREATE TABLE IF NOT EXISTS engram_pattern_library (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pattern_hash TEXT UNIQUE NOT NULL,
  attack_name TEXT,
  vectors_fired TEXT[] DEFAULT '{}',
  severity TEXT DEFAULT 'medium',
  first_seen TIMESTAMPTZ DEFAULT NOW(),
  last_seen TIMESTAMPTZ DEFAULT NOW(),
  agents_affected INT DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pattern_library_hash ON engram_pattern_library(pattern_hash);
CREATE INDEX IF NOT EXISTS idx_pattern_library_severity ON engram_pattern_library(severity);
CREATE INDEX IF NOT EXISTS idx_pattern_library_agents ON engram_pattern_library(agents_affected DESC);
