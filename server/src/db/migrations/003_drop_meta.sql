-- `meta`-JSON wird aufgelöst: die darin enthaltenen Felder (`chunkCount`,
-- `processingDurationMs`) werden zu eigenen Spalten, die `meta`-Spalte fällt weg.
ALTER TABLE files
    ADD COLUMN chunk_count BIGINT UNSIGNED NULL AFTER finished_at,
    ADD COLUMN processing_duration_ms BIGINT UNSIGNED NULL AFTER chunk_count;

UPDATE files
SET chunk_count = CAST(JSON_EXTRACT(meta, '$.chunkCount') AS UNSIGNED),
    processing_duration_ms = CAST(JSON_EXTRACT(meta, '$.processingDurationMs') AS UNSIGNED);

ALTER TABLE files DROP COLUMN meta;
