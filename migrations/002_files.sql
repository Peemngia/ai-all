-- Phase 1: trash (soft delete), versions, extracted-archive folders, scan result.
ALTER TABLE uploads ADD COLUMN deleted_at INTEGER;
ALTER TABLE uploads ADD COLUMN superseded_by TEXT;          -- set when a newer version of the same filename replaces this row
ALTER TABLE uploads ADD COLUMN extract_dir TEXT;            -- folder created by "extract zip"
ALTER TABLE uploads ADD COLUMN scan TEXT;                   -- 'clean' | 'skipped' | NULL
CREATE INDEX idx_uploads_user ON uploads(user_id, status, deleted_at);
