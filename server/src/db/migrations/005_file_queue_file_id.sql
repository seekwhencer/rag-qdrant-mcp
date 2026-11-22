-- `file_queue`: Verknüpfung mit `files` über `file_id` (statt `path`).
--
-- - Neues Feld `file_id` (FK → files.id).
-- - Bestehende Daten: `file_id` aus `path` befüllen (files-Zeile bei Bedarf anlegen).
-- - `path` wird entfernt — der Pfad liegt in `files` (1:1 über `file_id`).

-- 1. Neues Feld `file_id`
ALTER TABLE file_queue ADD COLUMN file_id BIGINT UNSIGNED NULL AFTER id;

-- 2. Bestehende Daten: files-Zeilen für Queue-Einträge ohne Datei anlegen
INSERT IGNORE INTO files (path, status)
    SELECT fq.path, 'pending'
    FROM file_queue fq
    WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.path = fq.path);

-- 3. `file_id` aus `path` befüllen
UPDATE file_queue fq
    JOIN files f ON f.path = fq.path
    SET fq.file_id = f.id;

-- 4. `path` entfernen (Index + Spalte)
ALTER TABLE file_queue DROP INDEX idx_fq_path, DROP COLUMN path;

-- 5. FK + Index auf `file_id`
ALTER TABLE file_queue
    ADD CONSTRAINT fk_file_queue_file FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE SET NULL,
    ADD INDEX idx_fq_file_id (file_id);
