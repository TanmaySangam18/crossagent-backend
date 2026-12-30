-- agent_fingerprints — behavioral baseline fingerprints for weight-attack detection
-- Used by POST /security/fingerprint and POST /security/probe (T7 enforcement)
CREATE TABLE IF NOT EXISTS agent_fingerprints (
  id            TEXT          PRIMARY KEY,          -- fp_<24-hex>
  user_id       TEXT          NOT NULL,
  model_id      TEXT          NOT NULL,
  agent_id      TEXT          NOT NULL,
  baseline_hash TEXT          NOT NULL,             -- SHA-256 of mean embedding vector
  probes        TEXT[]        NOT NULL,             -- ordered probe query strings
  embeddings    TEXT[]        NOT NULL,             -- JSON-serialised float arrays, one per probe
  probes_run    INTEGER       NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_fingerprints_user_id_idx    ON agent_fingerprints(user_id);
CREATE INDEX IF NOT EXISTS agent_fingerprints_model_id_idx   ON agent_fingerprints(model_id);
CREATE INDEX IF NOT EXISTS agent_fingerprints_agent_id_idx   ON agent_fingerprints(agent_id);
CREATE INDEX IF NOT EXISTS agent_fingerprints_created_at_idx ON agent_fingerprints(created_at);
