-- `file_queue`: persistiert die In-Memory-Datei-Queue (FileQueue).
--
-- Status-Werte (abgebildet aus der In-Memory-Queue):
--   pending    – wartet auf Verarbeitung
--   processing – wird gerade verarbeitet
--   error      – endgültig fehlgeschlagen (retrybar via retryErrored)
--   paused     – Queue pausiert (pending-Jobs)
--   aborted    – Queue abgebrochen (pending/paused-Jobs)
-- Abgeschlossene Jobs (done) werden aus der Tabelle entfernt — ihr Ergebnis
-- liegt in der `files`-Tabelle (status/processed_at/…).
--
-- `position` = Position in der Queue (1-basiert, Enqueue-Reihenfolge unter
-- den aktiven Jobs).

CREATE TABLE IF NOT EXISTS file_queue (
    id           VARCHAR(36)     NOT NULL,
    path         VARCHAR(768)    NOT NULL,
    event        VARCHAR(16)     NOT NULL,
    status       VARCHAR(16)     NOT NULL DEFAULT 'pending',
    position     INT UNSIGNED    NULL,
    retries      INT UNSIGNED    NOT NULL DEFAULT 0,
    error        TEXT            NULL,
    enqueued_at  DATETIME(3)     NULL,
    started_at   DATETIME(3)     NULL,
    finished_at  DATETIME(3)     NULL,
    created_at   DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at   DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                 ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY idx_fq_status (status),
    KEY idx_fq_position (position),
    KEY idx_fq_path (path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
