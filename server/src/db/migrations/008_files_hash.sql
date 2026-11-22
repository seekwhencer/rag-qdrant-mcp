-- `files.hash`: deterministischer SHA-256-Hash des Pfads (Generated Column, STORED).
--
-- - Dient als stabiler, Dateisystem-sicherer Identifier für den Speicherpfad der
--   von docling extrahierten Bilder: Disk-Layout `imagesDir/<files.hash>/<image_name>`
--   (statt `imagesDir/<files.path>/<image_name>`).
-- - Generated Column → immer konsistent mit `path`, nie manuell setzbar, kein
--   Divergenz-Risiko. `path` ist der Unique-Key und wird nie aktualisiert, daher
--   ist `hash` stabil.
-- - `SHA2(path, 256)` = identisch zu Node `createHash('sha256').update(path).digest('hex')`
--   (verifiziert auf MariaDB 11.8 + Node).
-- - Unique-Key auf `hash` (1:1 zu `path`, da `path` unique ist).

ALTER TABLE files ADD COLUMN hash CHAR(64) AS (SHA2(path, 256)) STORED;
ALTER TABLE files ADD UNIQUE KEY uq_files_hash (hash);
