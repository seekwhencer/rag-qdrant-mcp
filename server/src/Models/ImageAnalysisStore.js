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
 * JSON-Spalte → JS-Wert. mysql2 liefert JSON je nach Treiber-Pfad geparst
 * (Objekt/Array) oder als String — beides wird toleriert; nicht parsebare
 * Strings bleiben unverändert (kein Throw).
 * @param {*} value
 * @returns {*}
 */
function parseJson(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
}

/**
 * JS-Wert → SQL-Parameter, konvertiert pro Spaltentyp:
 * DATETIME → `toDbDatetime`, JSON-Spalten → `JSON.stringify` (Strings bleiben),
 * `is_table` → 1/0.
 * @param {string} column - snake_case-Spaltenname
 * @param {*} value
 * @returns {*}
 */
function prepareExtraValue(column, value) {
    if (column === 'retry_at' || column === 'indexed_at') return toDbDatetime(value);
    if (column === 'table_json' || column === 'linked_text_ids') {
        if (value === null || value === undefined) return null;
        return typeof value === 'string' ? value : JSON.stringify(value);
    }
    if (column === 'is_table') return value ? 1 : 0;
    return value;
}

/**
 * DB-Zeile → Analyse-Entry (snake_case → camelCase, JSON geparst,
 * DATETIME → ISO).
 * @param {object} row
 * @returns {object}
 */
function rowToAnalysis(row) {
    return {
        hash: row.image_hash,
        fileId: row.file_id ?? null,
        status: row.status,
        retries: row.retries,
        retryAt: toIso(row.retry_at),
        description: row.description ?? null,
        isTable: !!row.is_table,
        tableJson: parseJson(row.table_json),
        linkedTextIds: parseJson(row.linked_text_ids),
        analysisDetail: row.analysis_detail ?? null,
        indexedAt: toIso(row.indexed_at),
        model: row.model ?? null,
        error: row.error ?? null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
    };
}

/**
 * DB-Zeile (mit JOIN-Feldern) → Listen-Entry: rowToAnalysis + Dateikontext
 * (`files.path`, `file_images.image_name/page`).
 * @param {object} row
 * @returns {object}
 */
function rowToListItem(row) {
    return {
        ...rowToAnalysis(row),
        path: row.path,
        imageName: row.image_name,
        page: row.page ?? null
    };
}

/** Gültige Status-Werte (Migration 009). */
const STATUSES = ['pending', 'processing', 'done', 'error', 'skipped'];

/**
 * Whitelist für `setStatus`-Extras: camelCase-Key → snake_case-Spalte.
 * Unbekannte Keys werfen (kein Injection-Vektor, expliziter Fehler statt
 * stiller Verwurf).
 * @type {Record<string, string>}
 */
const STATUS_EXTRA_COLUMNS = {
    retries: 'retries',
    retryAt: 'retry_at',
    error: 'error',
    model: 'model',
    description: 'description',
    isTable: 'is_table',
    tableJson: 'table_json',
    linkedTextIds: 'linked_text_ids',
    indexedAt: 'indexed_at'
};

/**
 * Sort-Schlüssel → SQL-Spalte (Whitelist, keine Injection).
 * @type {Record<string, string>}
 */
const ANALYSIS_SORT_COLUMNS = {
    updatedAt: 'ia.updated_at',
    status: 'ia.status',
    path: 'f.path',
    page: 'fi.page',
    imageName: 'fi.image_name'
};

/**
 * Listen-Filter (UI-Filter) → SQL-WHERE-Klausel + Parameter.
 * Alle Felder optional; nur gesetzte Werte erzeugen Klauseln (AND-verknüpft).
 *   - q:       Stichwort, case-insensitive LIKE auf `files.path` ODER
 *              `file_images.image_name` ODER `image_analyses.description`
 *   - status:  geordnete Liste → `ia.status IN (...)`
 *   - isTable: Boolean → `ia.is_table = 1|0`
 * @param {object | undefined | null} filter
 * @returns {{ where: string, params: (string|number)[] }}
 */
function buildAnalysisListFilterSql(filter) {
    const clauses = [];
    const params = [];
    if (!filter) return { where: '', params };

    if (typeof filter.q === 'string' && filter.q.trim() !== '') {
        clauses.push('(f.path LIKE ? OR fi.image_name LIKE ? OR ia.description LIKE ?)');
        const like = `%${filter.q.trim()}%`;
        params.push(like, like, like);
    }
    if (Array.isArray(filter.status) && filter.status.length > 0) {
        const placeholders = filter.status.map(() => '?').join(', ');
        clauses.push(`ia.status IN (${placeholders})`);
        params.push(...filter.status);
    }
    if (typeof filter.isTable === 'boolean') {
        clauses.push('ia.is_table = ?');
        params.push(filter.isTable ? 1 : 0);
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * Model für den Bild-Analyse-State (Tabelle `image_analyses` — die Queue ist
 * der DB-Zustand, Plan-Abschnitt 4/5).
 *
 * - Nutzt die zentrale `Database`-Instanz (Pool-Eigentümer) — dieses Model
 *   besitzt KEINEN eigenen Pool und kennt kein connect()/close().
 * - Eine Zeile pro Bild (PK = `image_hash`, identisch zu `file_images.hash`);
 *   Anlegen ist idempotent über `INSERT IGNORE` (vorhandene Zeilen behalten
 *   ihren Status).
 * - Status-Werte: pending | processing | done | error | skipped.
 * - Atomic Claim: bedingtes `UPDATE ... WHERE status = 'pending'` —
 *   `affectedRows === 0` heißt, ein anderer Worker hat die Zeile schon
 *   geclampt (überspringen, kein Fehler).
 * - FKs mit ON DELETE CASCADE (Migration 009): Re-Processing löscht die
 *   Analyse automatisch. Alle Update-Methoden geben `affectedRows` zurück —
 *   0 bedeutet, die Zeile existiert nicht mehr (Stale-Claim → Ergebnis
 *   verwerfen).
 *
 * Store-Interface (async):
 *   upsertPending(imageHash, fileId)        → Promise<number>
 *   ensureForFile(fileId, path)             → Promise<number>
 *   listPending(limit)                      → Promise<analysis[]>
 *   listReindexCandidates(limit)            → Promise<analysis[]>
 *   listRetryDue(limit)                     → Promise<analysis[]>
 *   claimNext(processingLimit)              → Promise<analysis[]>
 *   setStatus(hash, status, extra)          → Promise<number>
 *   markDone(hash, result)                  → Promise<number>
 *   markError(hash, error)                  → Promise<number>
 *   markIndexed(hash)                       → Promise<number>
 *   markPendingRetry(hash, retries, retryAt)→ Promise<number>
 *   resetProcessingToPending()              → Promise<number>
 *   resetForReanalyze(hashes, detail?)      → Promise<number>
 *   findByHash(hash)                        → Promise<analysis | null>
 *   listForFile(fileId)                     → Promise<analysis[]>
 *   listActive(limit)                       → Promise<active[]>
 *   listContext(hashes)                     → Promise<Map<hash, context>>
 *   listPage(params)                        → Promise<{items, total, page, pageSize, sort, dir}>
 *   listStatuses(hashes)                    → Promise<Map<hash, status>>
 *   stats()                                 → Promise<object>
 */
class ImageAnalysisStore {
    /**
     * @param {object} params
     * @param {Database} params.db - zentrale Database-Instanz (eigener Pool)
     * @param {Logger} [params.logger]
     */
    constructor({ db, logger } = {}) {
        if (!db || !db.pool) {
            throw new Error('ImageAnalysisStore requires a Database instance with a pool');
        }
        this.label = '[ImageAnalysisStore]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.db = db;
    }

    /**
     * Legt eine einzelne pending-Zeile an (idempotent über `INSERT IGNORE` —
     * eine vorhandene Zeile wird NICHT überschrieben, behält also ihren
     * Status).
     * @param {string} imageHash - 64-stelliger Hex-Hash (identisch zu `file_images.hash`)
     * @param {number} fileId - `files.id`
     * @returns {Promise<number>} Anzahl neu eingefügter Zeilen (0 = existierte schon)
     */
    async upsertPending(imageHash, fileId) {
        try {
            const [result] = await this.db.pool.query(
                'INSERT IGNORE INTO image_analyses (image_hash, file_id) VALUES (?, ?)',
                [imageHash, fileId]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `upsertPending failed for ${imageHash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Legt pending-Zeilen für alle Bilder einer Datei an (Bilder ohne
     * Analyse). Liest die Hashes aus `file_images` und führt ein einziges
     * `INSERT IGNORE` mit allen Wertetupeln aus (Muster `FileStore.ensureIds`).
     * Vorhandene Analysen bleiben unangetastet (Re-Analyse läuft über
     * `resetForReanalyze`).
     * @param {number} fileId - `files.id`
     * @param {string} path - relativer Dateipfad (nur Log-Kontext)
     * @returns {Promise<number>} Anzahl neu angelegter Zeilen
     */
    async ensureForFile(fileId, path) {
        try {
            const [rows] = await this.db.pool.query(
                'SELECT hash FROM file_images WHERE file_id = ?',
                [fileId]
            );
            if (rows.length === 0) return 0;
            const valuePlaceholders = rows.map(() => '(?, ?)').join(', ');
            const insertParams = rows.flatMap((r) => [r.hash, fileId]);
            const [result] = await this.db.pool.query(
                `INSERT IGNORE INTO image_analyses (image_hash, file_id) VALUES ${valuePlaceholders}`,
                insertParams
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `ensureForFile failed for ${path}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle pending-Zeilen (FIFO nach `created_at`; Zeilen mit zukünftigem
     * `retry_at` sind enthalten — sie warten nur auf ihre Verzögerung).
     * @param {number} limit - max. Anzahl Zeilen
     * @returns {Promise<object[]>}
     */
    async listPending(limit) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT * FROM image_analyses
                 WHERE status = 'pending'
                 ORDER BY created_at ASC, image_hash ASC
                 LIMIT ?`,
                [limit]
            );
            return rows.map(rowToAnalysis);
        } catch (err) {
            this.logger.error(this.label, 'listPending failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Reindex-Kandidaten: Analyse fertig (`done`) aber Qdrant-Upsert noch
     * nicht erfolgreich (`indexed_at IS NULL`) — Crash-Fenster zwischen
     * DB-Update und Index-Phase. Der Reindex-Pass läuft OHNE Vision-Call.
     * @param {number} limit - max. Anzahl Zeilen
     * @returns {Promise<object[]>}
     */
    async listReindexCandidates(limit) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT * FROM image_analyses
                 WHERE status = 'done' AND indexed_at IS NULL
                 ORDER BY updated_at ASC, image_hash ASC
                 LIMIT ?`,
                [limit]
            );
            return rows.map(rowToAnalysis);
        } catch (err) {
            this.logger.error(this.label, 'listReindexCandidates failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Zeilen, deren Retry fällig ist (`retry_at <= NOW(3)`, pending).
     * @param {number} limit - max. Anzahl Zeilen
     * @returns {Promise<object[]>}
     */
    async listRetryDue(limit) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT * FROM image_analyses
                 WHERE status = 'pending' AND retry_at IS NOT NULL AND retry_at <= NOW(3)
                 ORDER BY retry_at ASC, image_hash ASC
                 LIMIT ?`,
                [limit]
            );
            return rows.map(rowToAnalysis);
        } catch (err) {
            this.logger.error(this.label, 'listRetryDue failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Atomic Claim: Kandidaten per SELECT holen (pending, `retry_at` NULL oder
     * fällig), dann pro Kandidat ein bedingtes UPDATE. `affectedRows === 0`
     * → von einem anderen Worker geclampt → überspringen. Korrekter Claim
     * auch bei Concurrency > 1.
     * @param {number} [processingLimit=1] - max. Anzahl zu claimender Zeilen
     * @returns {Promise<object[]>} geclampte Zeilen (in Claim-Reihenfolge)
     */
    async claimNext(processingLimit = 1) {
        const want = Math.max(1, Math.floor(Number(processingLimit)) || 1);
        try {
            // Puffer: bei Koncurrenz verlieren einige bedingte Updates
            // (affectedRows 0) — mehr Kandidaten als Slots auswählen.
            const [rows] = await this.db.pool.query(
                `SELECT * FROM image_analyses
                 WHERE status = 'pending' AND (retry_at IS NULL OR retry_at <= NOW(3))
                 ORDER BY created_at ASC, image_hash ASC
                 LIMIT ?`,
                [want * 3]
            );
            const claimed = [];
            for (const row of rows) {
                if (claimed.length >= want) break;
                const [result] = await this.db.pool.query(
                    "UPDATE image_analyses SET status = 'processing' WHERE image_hash = ? AND status = 'pending'",
                    [row.image_hash]
                );
                if (result.affectedRows === 1) claimed.push(rowToAnalysis(row));
            }
            return claimed;
        } catch (err) {
            this.logger.error(this.label, 'claimNext failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Generischer Status-Wechsel mit optionalen Extra-Feldern (Whitelist —
     * unbekannte Keys werfen mit `code: 'invalid_extra_key'`).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @param {string} status - pending | processing | done | error | skipped
     * @param {object} [extra] - camelCase-Felder: retries, retryAt, error, model, description, isTable, tableJson, linkedTextIds, indexedAt
     * @returns {Promise<number>} Anzahl geänderter Zeilen (0 = Zeile existiert nicht mehr)
     */
    async setStatus(hash, status, extra = {}) {
        if (!STATUSES.includes(status)) {
            throw Object.assign(new Error(`invalid status: ${status}`), { code: 'invalid_status' });
        }
        const assignments = ['status = ?'];
        const params = [status];
        for (const [key, value] of Object.entries(extra || {})) {
            const column = STATUS_EXTRA_COLUMNS[key];
            if (!column) {
                throw Object.assign(new Error(`invalid extra key: ${key}`), { code: 'invalid_extra_key' });
            }
            assignments.push(`${column} = ?`);
            params.push(prepareExtraValue(column, value));
        }
        try {
            const [result] = await this.db.pool.query(
                `UPDATE image_analyses SET ${assignments.join(', ')} WHERE image_hash = ?`,
                [...params, hash]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `setStatus failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Analyse erfolgreich abgeschlossen: Description + Tabellenerfassung +
     * Modell speichern, Retry-Zähler zurücksetzen (`retries = 0`,
     * `retry_at = NULL`), alten Fehler löschen. `indexed_at` wird hier NICHT
     * gesetzt (erst nach erfolgreichem Qdrant-Upsert via `markIndexed`).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @param {object} result
     * @param {string} [result.description] - LLM-Beschreibung
     * @param {boolean} [result.isTable] - ob eine Tabelle erkannt wurde
     * @param {object|object[]} [result.tableJson] - { title, headers, rows } bzw. { tables: [...] }
     * @param {string[]} [result.linkedTextIds] - Qdrant-Point-UUIDs der verknüpften Text-Chunks
     * @param {string} [result.model] - eingesetztes Vision-Modell
     * @returns {Promise<number>} Anzahl geänderter Zeilen (0 = Zeile existiert nicht mehr → Ergebnis verwerfen)
     */
    async markDone(hash, { description = null, isTable = false, tableJson = null, linkedTextIds = null, model = null } = {}) {
        try {
            const [result] = await this.db.pool.query(
                `UPDATE image_analyses
                 SET status = 'done', description = ?, is_table = ?, table_json = ?, linked_text_ids = ?,
                     model = ?, retries = 0, retry_at = NULL, error = NULL
                 WHERE image_hash = ?`,
                [
                    description,
                    isTable ? 1 : 0,
                    tableJson === null || tableJson === undefined ? null : JSON.stringify(tableJson),
                    linkedTextIds === null || linkedTextIds === undefined ? null : JSON.stringify(linkedTextIds),
                    model,
                    hash
                ]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `markDone failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Endgültig fehlgeschlagen: Status `error` + Fehlermeldung (auf das
     * Spaltenlimit 512 gekürzt — Vision-API-Fehler können länger sein).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @param {string} error - Fehlermeldung
     * @returns {Promise<number>} Anzahl geänderter Zeilen
     */
    async markError(hash, error) {
        const message = String(error ?? '').slice(0, 512);
        try {
            const [result] = await this.db.pool.query(
                "UPDATE image_analyses SET status = 'error', error = ? WHERE image_hash = ?",
                [message, hash]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `markError failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Qdrant-Upsert erfolgreich abgeschlossen: `indexed_at = NOW(3)` (Reindex-
     * Marker). Erst NACH dem Upsert aufrufen — `done` + `indexed_at IS NULL`
     * ist das Crash-Fenster, das der Sweep findet.
     * @param {string} hash - 64-stelliger Hex-Hash
     * @returns {Promise<number>} Anzahl geänderter Zeilen
     */
    async markIndexed(hash) {
        try {
            const [result] = await this.db.pool.query(
                'UPDATE image_analyses SET indexed_at = NOW(3) WHERE image_hash = ?',
                [hash]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `markIndexed failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Retry vorbereiten: zurück auf `pending` mit erhöhtem Retry-Zähler und
     * Backoff (`retry_at`). Der Aufrufer entscheidet, ob weiter geretried
     * wird (`analysisMaxRetries`) oder `markError` greift.
     * @param {string} hash - 64-stelliger Hex-Hash
     * @param {number} retries - neuer Retry-Zähler
     * @param {Date | string} retryAt - Fälligkeit des nächsten Versuchs
     * @returns {Promise<number>} Anzahl geänderter Zeilen
     */
    async markPendingRetry(hash, retries, retryAt) {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE image_analyses SET status = 'pending', retries = ?, retry_at = ? WHERE image_hash = ?",
                [retries, toDbDatetime(retryAt), hash]
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, `markPendingRetry failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle `processing`-Zeilen → `pending` (Startup-Reset, Muster
     * `FileStore.setProcessingToPending`). Hintergrund: Ein Server-Neustart
     * tötet laufende Worker — ohne Reset würden Zeilen für immer auf
     * `processing` hängen bleiben.
     * @returns {Promise<number>} Anzahl der geänderten Zeilen
     */
    async resetProcessingToPending() {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE image_analyses SET status = 'pending' WHERE status = 'processing'"
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'resetProcessingToPending failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Zeilen für die Re-Analyse zurücksetzen (REST `reanalyze`):
     * `status = 'pending'`, `retries = 0`, `retry_at = NULL`,
     * `indexed_at = NULL`, `error = NULL`. Description/Tabellenerfassung
     * bleiben erhalten (werden beim nächsten Lauf überschrieben).
     * @param {string[]} hashes - 64-stellige Hex-Hashes
     * @param {string} [detail] - optionaler Detailgrad für den nächsten
     *   Vision-Call ('standard'|'detailed'|'exhaustive'): wenn gesetzt, wird
     *   `analysis_detail` aktualisiert; wenn weggelassen (undefined), bleibt
     *   der bisherige Wert erhalten (z. B. Retry-errored).
     * @returns {Promise<number>} Anzahl der geänderten Zeilen (0 bei leerer Liste, ohne Query)
     */
    async resetForReanalyze(hashes, detail) {
        if (!Array.isArray(hashes) || hashes.length === 0) return 0;
        const placeholders = hashes.map(() => '?').join(', ');
        const setDetail = detail !== undefined ? ', analysis_detail = ?' : '';
        const params = detail !== undefined ? [detail, ...hashes] : hashes;
        try {
            const [result] = await this.db.pool.query(
                `UPDATE image_analyses
                 SET status = 'pending', retries = 0, retry_at = NULL, indexed_at = NULL, error = NULL${setDetail}
                 WHERE image_hash IN (${placeholders})`,
                params
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'resetForReanalyze failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Analyse-Zeile nach Hash (oder null, wenn nicht vorhanden).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @returns {Promise<object | null>}
     */
    async findByHash(hash) {
        try {
            const [rows] = await this.db.pool.query(
                'SELECT * FROM image_analyses WHERE image_hash = ?',
                [hash]
            );
            return rows.length ? rowToAnalysis(rows[0]) : null;
        } catch (err) {
            this.logger.error(this.label, `findByHash failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle Analysen einer Datei (FIFO nach `created_at`, deterministischer
     * Tie-Breaker über `image_hash` — ein Batch-INSERT vergibt identische
     * `created_at`-Werte).
     * @param {number} fileId - `files.id`
     * @returns {Promise<object[]>}
     */
    async listForFile(fileId) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT * FROM image_analyses
                 WHERE file_id = ?
                 ORDER BY created_at ASC, image_hash ASC`,
                [fileId]
            );
            return rows.map(rowToAnalysis);
        } catch (err) {
            this.logger.error(this.label, `listForFile failed for file ${fileId}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Aktive Analysen für den WS-Snapshot (pending/processing/error — done und
     * skipped sind Ergebnisse/terminal und gehören NICHT in die Queue), mit
     * Dateikontext per JOIN (`files.path`, `file_images.image_name/page`).
     * Reihenfolge: processing zuerst, dann pending, dann error (Muster
     * `FileQueue.listPrioritized`), jeweils älteste zuerst.
     * @param {number} [limit=200] - max. Anzahl Zeilen
     * @returns {Promise<Array<{hash: string, path: string, imageName: string, page: number|null, status: string, retries: number, error: string|null, createdAt: string|null, updatedAt: string|null}>>}
     */
    async listActive(limit = 200) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT ia.image_hash, ia.status, ia.retries, ia.error,
                        ia.created_at, ia.updated_at,
                        f.path, fi.image_name, fi.page
                 FROM image_analyses ia
                 JOIN file_images fi ON fi.hash = ia.image_hash
                 JOIN files f ON f.id = ia.file_id
                 WHERE ia.status IN ('pending', 'processing', 'error')
                 ORDER BY FIELD(ia.status, 'processing', 'pending', 'error'),
                          ia.created_at ASC, ia.image_hash ASC
                 LIMIT ?`,
                [limit]
            );
            return rows.map((row) => ({
                hash: row.image_hash,
                path: row.path,
                imageName: row.image_name,
                page: row.page ?? null,
                status: row.status,
                retries: row.retries,
                error: row.error ?? null,
                createdAt: toIso(row.created_at),
                updatedAt: toIso(row.updated_at)
            }));
        } catch (err) {
            this.logger.error(this.label, 'listActive failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Datei-Kontext (path/page/caption) für eine Menge von Bild-Hashes — ein
     * einziger JOIN über `image_analyses` + `file_images` + `files` (statt
     * N Einzelabfragen). Liefert eine Map hash → { path, page, caption };
     * Hashes ohne Zeile fehlen in der Map.
     * @param {string[]} hashes - 64-stellige Hex-Hashes
     * @returns {Promise<Map<string, {path: string, page: number|null, caption: string|null}>>}
     */
    async listContext(hashes) {
        const map = new Map();
        if (!Array.isArray(hashes) || hashes.length === 0) return map;
        try {
            const placeholders = hashes.map(() => '?').join(', ');
            const [rows] = await this.db.pool.query(
                `SELECT ia.image_hash, f.path, fi.page, fi.caption
                 FROM image_analyses ia
                 JOIN file_images fi ON fi.hash = ia.image_hash
                 JOIN files f ON f.id = ia.file_id
                 WHERE ia.image_hash IN (${placeholders})`,
                hashes
            );
            for (const row of rows) {
                map.set(row.image_hash, {
                    path: row.path,
                    page: row.page ?? null,
                    caption: row.caption ?? null
                });
            }
            return map;
        } catch (err) {
            this.logger.error(this.label, 'listContext failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Paginierte + sortierte Analyse-Liste (nur eine Seite) mit Dateikontext
     * per JOIN (`file_images` + `files` → path, imageName, page).
     * - NULLs immer zuletzt (unabhängig von `dir`) + deterministischer
     *   Tie-Breaker (`image_hash`).
     * - `pageSize = 0` → kein LIMIT (alle Einträge).
     * - `filter` (optional): UI-Filter (q, status, isTable) — s.
     *   buildAnalysisListFilterSql. Bei `sort = status` + gesetztem
     *   `filter.status` sortiert die Auswahlreihenfolge (FIELD()).
     * @param {object} p
     * @param {number} p.page      1-basierte Seitennummer
     * @param {number} p.pageSize  10|20|50|100|0 (0 = alle)
     * @param {string} p.sort      updatedAt|status|path|page|imageName
     * @param {string} p.dir       asc|desc
     * @param {object} [p.filter]  - UI-Filter (s. buildAnalysisListFilterSql)
     * @returns {Promise<{items: object[], total: number, page: number, pageSize: number, sort: string, dir: string}>}
     */
    async listPage({ page, pageSize, sort, dir, filter }) {
        const col = ANALYSIS_SORT_COLUMNS[sort];
        if (!col) {
            throw Object.assign(new Error(`invalid sort: ${sort}`), { code: 'invalid_sort' });
        }
        const { where, params } = buildAnalysisListFilterSql(filter);

        // Sortierung: bei `status` + gesetztem Status-Filter gilt die
        // Auswahlreihenfolge (FIELD() — liefert 1-basierte Position, nie NULL).
        let orderSql;
        if (sort === 'status' && Array.isArray(filter?.status) && filter.status.length > 0) {
            const placeholders = filter.status.map(() => '?').join(', ');
            orderSql = `FIELD(ia.status, ${placeholders}) ${dir === 'asc' ? 'ASC' : 'DESC'}, ia.image_hash ASC`;
            params.push(...filter.status);
        } else {
            orderSql = `${col} IS NULL ASC, ${col} ${dir === 'asc' ? 'ASC' : 'DESC'}, ia.image_hash ASC`;
        }

        const from = `FROM image_analyses ia
                 JOIN file_images fi ON fi.hash = ia.image_hash
                 JOIN files f ON f.id = ia.file_id`;

        try {
            const [countRows] = await this.db.pool.query(`SELECT COUNT(*) AS n ${from} ${where}`, params);
            const total = countRows[0].n;

            const limitParams = [...params];
            let limitSql = '';
            if (pageSize > 0) {
                limitSql = 'LIMIT ? OFFSET ?';
                limitParams.push(pageSize, (page - 1) * pageSize);
            }
            const [rows] = await this.db.pool.query(
                `SELECT ia.*, f.path, fi.image_name, fi.page ${from} ${where} ORDER BY ${orderSql} ${limitSql}`,
                limitParams
            );
            return { items: rows.map(rowToListItem), total, page, pageSize, sort, dir };
        } catch (err) {
            this.logger.error(this.label, 'listPage failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Analyse-Status pro Bild-Hash (eine Query; Map hash → status). Hashes
     * ohne Zeile fehlen in der Map (Aufrufer entscheidet den Fallback).
     * Leere Liste → leere Map ohne Query (Muster `listContext`).
     * @param {string[]} hashes - 64-stellige Hex-Hashes
     * @returns {Promise<Map<string, string>>}
     */
    async listStatuses(hashes) {
        const map = new Map();
        if (!Array.isArray(hashes) || hashes.length === 0) return map;
        try {
            const placeholders = hashes.map(() => '?').join(', ');
            const [rows] = await this.db.pool.query(
                `SELECT image_hash, status FROM image_analyses WHERE image_hash IN (${placeholders})`,
                hashes
            );
            for (const row of rows) map.set(row.image_hash, row.status);
            return map;
        } catch (err) {
            this.logger.error(this.label, 'listStatuses failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Stats für den WS-Snapshot: Counts pro Status + Anzahl Tabellen
     * (`is_table = 1`) + Gesamtzahl `file_images`. Unbekannte Status-Werte
     * werden ignoriert; fehlende Status starten bei 0.
     * @returns {Promise<{pending: number, processing: number, done: number, error: number, skipped: number, tables: number, images: number}>}
     */
    async stats() {
        try {
            const [statusRows] = await this.db.pool.query(
                'SELECT status, COUNT(*) AS n FROM image_analyses GROUP BY status'
            );
            const stats = { pending: 0, processing: 0, done: 0, error: 0, skipped: 0 };
            for (const row of statusRows) {
                if (STATUSES.includes(row.status)) stats[row.status] = Number(row.n);
            }
            const [tableRows] = await this.db.pool.query(
                'SELECT COUNT(*) AS n FROM image_analyses WHERE is_table = 1'
            );
            stats.tables = Number(tableRows[0].n);
            const [imageRows] = await this.db.pool.query('SELECT COUNT(*) AS n FROM file_images');
            stats.images = Number(imageRows[0].n);
            return stats;
        } catch (err) {
            this.logger.error(this.label, 'stats failed', { error: err.message });
            throw err;
        }
    }
}

export { ImageAnalysisStore };