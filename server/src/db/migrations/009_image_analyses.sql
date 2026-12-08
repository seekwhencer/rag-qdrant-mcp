-- Bild-Analyse: Tabelle `image_analyses` — die Queue ist der DB-Zustand
-- (Plan-Abschnitt 4/5). Eine Zeile pro Bild, PK = `image_hash`.
--
-- - PK = `image_hash` (identisch zu `file_images.hash`, deterministisch) →
--   idempotent über `INSERT IGNORE`; keine separate Job-Tabelle nötig.
-- - Status-Werte: pending | processing | done | error | skipped.
-- - FK auf `file_images.hash` mit ON DELETE CASCADE: Re-Processing
--   (`ImageStore.save()` delete-first) löscht die Analyse automatisch →
--   das Bild wird neu analysiert (Sweep legt neue `pending`-Zeile an).
-- - FK auf `files.id` mit ON DELETE CASCADE: Dateilöschung räumt die
--   Analysen mit weg.
-- - `retry_at`: Fälligkeit des nächsten Retry-Versuchs (Backoff);
--   `retries` = Retry-Zähler (geteilt zwischen Analyse- und Index-Phase).
-- - `indexed_at`: Marker für "Qdrant-Punkt existiert" — wird erst nach
--   erfolgreichem `upsertBatch()` gesetzt. `status='done'` + `indexed_at IS NULL`
--   = Crash-Fenster zwischen DB-Update und Qdrant-Upsert → der Sweep startet
--   den Reindex-Pass (ohne Vision-Call).
-- - `table_json`: strukturierte Tabellerfassung { title, headers[], rows[][] }
--   bzw. { tables: [...] } bei `vision.analysisMultipleTables`.
-- - `linked_text_ids`: Array von Qdrant-Point-UUIDs der umgebenden
--   Text-Chunks (bidirektionale Verknüpfung, Plan-Abschnitt 6b).
-- - `model`: eingesetztes Vision-Modell (Nachvollziehbarkeit pro Analyse).

CREATE TABLE IF NOT EXISTS image_analyses (
    image_hash       CHAR(64)        NOT NULL,
    file_id          BIGINT UNSIGNED NOT NULL,
    status           VARCHAR(16)     NOT NULL DEFAULT 'pending',
    retries          INT UNSIGNED    NOT NULL DEFAULT 0,
    retry_at         DATETIME(3)     NULL,
    description      TEXT            NULL,
    is_table         TINYINT(1)      NOT NULL DEFAULT 0,
    table_json       JSON            NULL,
    linked_text_ids  JSON            NULL,
    indexed_at       DATETIME(3)     NULL,
    model            VARCHAR(128)    NULL,
    error            VARCHAR(512)    NULL,
    created_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                         ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (image_hash),
    CONSTRAINT fk_image_analyses_image FOREIGN KEY (image_hash)
        REFERENCES file_images (hash) ON DELETE CASCADE,
    CONSTRAINT fk_image_analyses_file FOREIGN KEY (file_id)
        REFERENCES files (id) ON DELETE CASCADE,
    KEY idx_image_analyses_status (status),
    KEY idx_image_analyses_file_id (file_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;