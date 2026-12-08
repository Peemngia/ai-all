-- v0.4.0: custom instructions per user, feedback tagged by system area, thumbs up/down on AI answers.
ALTER TABLE users ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
ALTER TABLE feedback ADD COLUMN area TEXT NOT NULL DEFAULT '';
CREATE TABLE message_feedback(
  message_id INTEGER NOT NULL, user_id INTEGER NOT NULL, rating INTEGER NOT NULL CHECK(rating IN(-1,1)), comment TEXT NOT NULL DEFAULT '',
  provider TEXT, model TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(message_id, user_id));
CREATE INDEX idx_mfb_created ON message_feedback(created_at);
