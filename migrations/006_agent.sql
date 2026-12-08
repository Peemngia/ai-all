-- v0.5.0: agent tools trace per answer, rolling summary of long chats, long-term user memory.
ALTER TABLE messages ADD COLUMN trace TEXT;                    -- JSON [{type:'tool'|'thinking', ...}] shown as chips under the answer
ALTER TABLE conversations ADD COLUMN summary TEXT;
ALTER TABLE conversations ADD COLUMN summary_upto INTEGER;     -- last message id covered by `summary`
CREATE TABLE user_memory(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, fact TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE INDEX idx_mem_user ON user_memory(user_id);
