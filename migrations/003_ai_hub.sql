-- AI Hub merge: multi-provider gateway, prompt log, invites, shared chats, richer chat metadata.
CREATE TABLE ai_providers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN('openai','anthropic','gemini')),
  url TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',                -- AES-256-GCM (base64). Never returned by any API.
  needs_key INTEGER NOT NULL DEFAULT 1,            -- 0 for local servers such as Ollama
  enabled INTEGER NOT NULL DEFAULT 1, admin_only INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()));

ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN updated_at INTEGER;
ALTER TABLE messages ADD COLUMN provider TEXT;
ALTER TABLE messages ADD COLUMN model TEXT;
ALTER TABLE messages ADD COLUMN grp TEXT;           -- answers to the same user message share a group (compare mode)
ALTER TABLE messages ADD COLUMN err TEXT;
ALTER TABLE messages ADD COLUMN docs TEXT;          -- inline text/code attachments: JSON [{name,text}]
CREATE INDEX idx_messages_conv ON messages(conversation_id, id);

-- One row per model call. Metadata is always kept; prompt/reply/attachments only while ai.keep_logs is on.
CREATE TABLE ai_log(
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL DEFAULT (unixepoch()), user_id INTEGER, user_name TEXT, ip TEXT,
  provider TEXT NOT NULL, model TEXT, ok INTEGER NOT NULL, ms INTEGER NOT NULL DEFAULT 0, chars INTEGER NOT NULL DEFAULT 0,
  err TEXT, system TEXT, prompt TEXT, reply TEXT, attachments TEXT);
CREATE INDEX idx_ailog_ts ON ai_log(ts);
CREATE INDEX idx_ailog_user ON ai_log(user_id, ts);

CREATE TABLE invites(
  code TEXT PRIMARY KEY, note TEXT, max_uses INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER, created_by INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()));

CREATE TABLE shares(
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL,
  body TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));

ALTER TABLE users ADD COLUMN daily_quota INTEGER;   -- NULL = use ai.daily_quota, 0 = unlimited
ALTER TABLE users ADD COLUMN last_seen INTEGER;
