-- ENGRAM events — anonymous extension usage analytics (no PII)
CREATE TABLE IF NOT EXISTS engram_events (
  id          BIGSERIAL PRIMARY KEY,
  event       TEXT NOT NULL,         -- 'mention_resolved', 'mention_error', 'install', 'popup_open', 'memory_saved'
  target      TEXT,                  -- 'claude', 'chatgpt', 'gemini', etc.
  source      TEXT,                  -- which AI site the user was on
  session_id  TEXT,                  -- anonymous ID from chrome.storage (no PII)
  version     TEXT,                  -- extension version string
  error_msg   TEXT,                  -- for mention_error events
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engram_events_event_idx      ON engram_events(event);
CREATE INDEX IF NOT EXISTS engram_events_created_at_idx ON engram_events(created_at);
CREATE INDEX IF NOT EXISTS engram_events_session_id_idx ON engram_events(session_id);
CREATE INDEX IF NOT EXISTS engram_events_target_idx     ON engram_events(target);
