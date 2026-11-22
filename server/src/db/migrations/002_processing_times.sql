ALTER TABLE files
    ADD COLUMN started_at DATETIME(3) NULL AFTER processed_at,
    ADD COLUMN finished_at DATETIME(3) NULL AFTER started_at;
