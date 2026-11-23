import { toDbDatetime } from './FileStore.js';

/**
 * DATETIME (Date) → ISO-String (UTC); null/undefined → null.
 * @param {Date | string | null | undefined} value
 * @returns {string | null}
 */
function toIso(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    return String(value);
}

/**
 * DB-Zeile → Job-Entry (Snapshot-Shape).
 * `path` kommt aus dem JOIN mit `files` (file_queue hat kein `path` mehr).
 * @param {object} row
 * @returns {object}
 */
function rowToEntry(row) {
    return {
        id: row.id,
        fileId: row.file_id ?? null,
        path: row.path ?? null,
        event: row.event,
        status: row.status,
        position: row.position,
        retries: row.retries,
        error: row.error,
        enqueuedAt: toIso(row.enqueued_at),
        startedAt: toIso(row.started_at),
        finishedAt: toIso(row.finished_at),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
    };
}

/**
 * Model für die Datei-Queue (Tabelle `file_queue`).
 *
 * - Nutzt die zentrale `Database`-Instanz (Pool-Eigentümer) — dieses Model
 *   besitzt KEINEN eigenen Pool und kennt kein connect()/close().
 * - Persistiert die In-Memory-Queue (FileQueue): Status + Position pro Job.
 * - Status-Werte: pending | processing | error | paused | aborted.
 *   Abgeschlossene Jobs (done) werden entfernt (remove()).
 *
 * Store-Interface (async):
 *   upsert(job)                 → Promise<void>
 *   remove(id)                  → Promise<void>
 *   list()                      → Promise<entry[]>
 *   setPendingToPaused()        → Promise<number>
 *   setPausedToPending()        → Promise<number>
 *   setAllToAborted()           → Promise<number>
 */
class FileQueueStore {
    /**
     * @param {object} params
     * @param {Database} params.db - zentrale Database-Instanz (eigener Pool)
     * @param {Logger} [params.logger]
     */
    constructor({ db, logger } = {}) {
        if (!db || !db.pool) {
            throw new Error('FileQueueStore requires a Database instance with a pool');
        }
        this.label = '[FileQueueStore]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.db = db;
    }

    /**
     * Legt einen Job an oder aktualisiert ihn (latest-wins).
     * @param {object} job - { id, fileId, event, status, position, retries, error, enqueuedAt, startedAt, finishedAt }
     * @returns {Promise<void>}
     */
    async upsert(job) {
        try {
            await this.db.pool.query(
                `INSERT INTO file_queue (id, file_id, event, status, position, retries, error, enqueued_at, started_at, finished_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON DUPLICATE KEY UPDATE
                      file_id = VALUES(file_id), event = VALUES(event), status = VALUES(status),
                      position = VALUES(position), retries = VALUES(retries), error = VALUES(error),
                      enqueued_at = VALUES(enqueued_at), started_at = VALUES(started_at), finished_at = VALUES(finished_at)`,
                [
                    job.id, job.fileId ?? null, job.event, job.status, job.position ?? null,
                    job.retries ?? 0, job.error ?? null,
                    toDbDatetime(job.enqueuedAt), toDbDatetime(job.startedAt), toDbDatetime(job.finishedAt)
                ]
            );
        } catch (err) {
            this.logger.error(this.label, `upsert failed for ${job.id}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Entfernt einen Job (z. B. nach done).
     * @param {string} id
     * @returns {Promise<void>}
     */
    async remove(id) {
        try {
            await this.db.pool.query('DELETE FROM file_queue WHERE id = ?', [id]);
        } catch (err) {
            this.logger.error(this.label, `remove failed for ${id}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle Jobs, sortiert nach Position (aufsteigend).
     * `path` kommt aus dem LEFT JOIN mit `files` (file_queue hat kein `path` mehr).
     * LEFT JOIN: auch ohne files-Zeile wird der Job gelistet (path = null).
     * @returns {Promise<object[]>}
     */
    async list() {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT fq.id, fq.file_id, f.path, fq.event, fq.status, fq.position, fq.retries, fq.error,
                        fq.enqueued_at, fq.started_at, fq.finished_at, fq.created_at, fq.updated_at
                 FROM file_queue fq
                 LEFT JOIN files f ON f.id = fq.file_id
                 ORDER BY fq.position ASC, fq.enqueued_at ASC`
            );
            return rows.map(rowToEntry);
        } catch (err) {
            this.logger.error(this.label, 'list failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Alle pending-Jobs → paused (Queue pausiert).
     * @returns {Promise<number>} Anzahl der geänderten Jobs
     */
    async setPendingToPaused() {
        try {
            const [result] = await this.db.pool.query("UPDATE file_queue SET status = 'paused' WHERE status = 'pending'");
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setPendingToPaused failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Alle paused-Jobs → pending (Queue fortgesetzt).
     * @returns {Promise<number>} Anzahl der geänderten Jobs
     */
    async setPausedToPending() {
        try {
            const [result] = await this.db.pool.query("UPDATE file_queue SET status = 'pending' WHERE status = 'paused'");
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setPausedToPending failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Alle `processing`-Jobs → `paused` (Server-Start-Reset).
     *
     * Hintergrund: Ein Server-Neustart tötet laufende Jobs. Die zugehörigen
     * `file_queue`-Zeilen wären sonst für immer auf `processing` hängen
     * geblieben (der In-Memory-Queue-Reset läuft asynchron und kann am
     * DB-Connect vorbeilaufen). Dieser Reset stellt deterministisch sicher,
     * dass keine Job-Zeile im Status `processing` verharrt.
     * @returns {Promise<number>} Anzahl der geänderten Jobs
     */
    async setProcessingToPaused() {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE file_queue SET status = 'paused' WHERE status = 'processing'"
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setProcessingToPaused failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Alle pending + paused Jobs → aborted (Queue abgebrochen).
     * @returns {Promise<number>} Anzahl der geänderten Jobs
     */
    async setAllToAborted() {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE file_queue SET status = 'aborted', finished_at = NOW(3) WHERE status IN ('pending', 'paused')"
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setAllToAborted failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Alle error-Jobs → pending (retryErrored).
     * @returns {Promise<number>} Anzahl der geänderten Jobs
     */
    async setErrorToPending() {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE file_queue SET status = 'pending', retries = 0, error = NULL, finished_at = NULL WHERE status = 'error'"
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setErrorToPending failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Vollständiger Sync: upsertet alle aktiven Jobs + entfernt alle, die nicht
     * mehr aktiv sind (done). In einer Transaktion.
     * @param {object[]} jobs - [{ id, fileId, event, status, position, retries, error, enqueuedAt, startedAt, finishedAt }]
     * @returns {Promise<void>}
     */
    async sync(jobs) {
        const conn = await this.db.pool.getConnection();
        try {
            await conn.beginTransaction();
            for (const job of jobs) {
                await conn.query(
                    `INSERT INTO file_queue (id, file_id, event, status, position, retries, error, enqueued_at, started_at, finished_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                         file_id = VALUES(file_id), event = VALUES(event), status = VALUES(status),
                         position = VALUES(position), retries = VALUES(retries), error = VALUES(error),
                         enqueued_at = VALUES(enqueued_at), started_at = VALUES(started_at), finished_at = VALUES(finished_at)`,
                    [
                        job.id, job.fileId ?? null, job.event, job.status, job.position ?? null,
                        job.retries ?? 0, job.error ?? null,
                        toDbDatetime(job.enqueuedAt), toDbDatetime(job.startedAt), toDbDatetime(job.finishedAt)
                    ]
                );
            }
            const ids = jobs.map((job) => job.id);
            if (ids.length > 0) {
                const placeholders = ids.map(() => '?').join(', ');
                await conn.query(`DELETE FROM file_queue WHERE id NOT IN (${placeholders})`, ids);
            } else {
                await conn.query('DELETE FROM file_queue');
            }
            await conn.commit();
        } catch (err) {
            try { await conn.rollback(); } catch { /* ignore */ }
            this.logger.error(this.label, 'sync failed', { error: err.message });
            throw err;
        } finally {
            conn.release();
        }
    }
}

export { FileQueueStore };
