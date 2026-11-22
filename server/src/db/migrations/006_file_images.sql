-- Bild-Extraktion: Tabelle `file_images` (nur Metadaten, Binär auf Disk) +
-- dedizierte Spalte `files.image_count` (das `meta`-JSON wurde in 003 entfernt).
CREATE TABLE IF NOT EXISTS file_images (
    id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    hash        CHAR(64)        NOT NULL,
    file_path   VARCHAR(768)    NOT NULL,
    image_name  VARCHAR(255)    NOT NULL,
    mime_type   VARCHAR(64)     NOT NULL DEFAULT 'image/png',
    size_bytes  BIGINT UNSIGNED NULL,
    width       INT UNSIGNED    NULL,
    height      INT UNSIGNED    NULL,
    page        INT UNSIGNED    NULL,
    caption     VARCHAR(512)    NULL,
    created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uq_file_images_hash (hash),
    UNIQUE KEY uq_file_images (file_path, image_name),
    KEY idx_file_images_path (file_path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE files ADD COLUMN image_count BIGINT UNSIGNED NULL AFTER processing_duration_ms;
