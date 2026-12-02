-- `file_images`: Verknüpfung mit `files` über `file_id` (statt `file_path`).
--
-- - Neues Feld `file_id` (FK → files.id, NOT NULL, ON DELETE CASCADE).
-- - Bestehende Daten: `file_id` aus `file_path` befüllen (files-Zeile bei Bedarf anlegen).
-- - `file_path` wird entfernt — der Pfad liegt in `files` (1:N über `file_id`).

-- 1. Neues Feld `file_id`
ALTER TABLE file_images ADD COLUMN file_id BIGINT UNSIGNED NULL AFTER hash;

-- 2. Bestehende Daten: files-Zeilen für Bild-Einträge ohne Datei anlegen
INSERT IGNORE INTO files (path, status)
    SELECT fi.file_path, 'pending'
    FROM file_images fi
    WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.path = fi.file_path);

-- 3. `file_id` aus `file_path` befüllen
UPDATE file_images fi
    JOIN files f ON f.path = fi.file_path
    SET fi.file_id = f.id;

-- 4. `file_path` entfernen (Index + Spalte)
-- Reihenfolge: erst ALLE abhängigen Keys droppen (uq_file_images enthält file_path
-- als HASH-Key), dann die Spalte droppen — kombiniert (DROP INDEX + DROP COLUMN
-- in einem ALTER) schlägt unter MariaDB 11 mit "Key column 'file_path' doesn't exist" fehl.
ALTER TABLE file_images DROP INDEX idx_file_images_path;
ALTER TABLE file_images DROP INDEX uq_file_images;
ALTER TABLE file_images DROP COLUMN file_path;

-- 5. Unique-Key (file_id, image_name) statt (file_path, image_name)
ALTER TABLE file_images ADD UNIQUE KEY uq_file_images (file_id, image_name);

-- 6. NOT NULL + FK + Index auf `file_id`
ALTER TABLE file_images MODIFY COLUMN file_id BIGINT UNSIGNED NOT NULL;
ALTER TABLE file_images
    ADD CONSTRAINT fk_file_images_file FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE,
    ADD INDEX idx_file_images_file_id (file_id);
