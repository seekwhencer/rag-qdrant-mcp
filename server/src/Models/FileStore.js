import { globToRegex } from '../Utils/glob.js';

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
 * ISO-String/Date → MariaDB-DATETIME-Format (UTC, `YYYY-MM-DD HH:MM:SS.sss`).
 * MariaDB akzeptiert KEINE ISO-8601-Strings (`T`/`Z`) für DATETIME-Spalten.
 * null/undefined → null; nicht parsebar → unverändert (mysql2 meldet den Fehler).
 * (Exportiert: `import.js` nutzt dieselbe Konvertierung.)
 * @param {Date | string | null | undefined} value
 * @returns {string | null}
 */
export function toDbDatetime(value) {
    if (value === null || value === undefined) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    return d.toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * DB-Zeile → Entry (Snapshot-Shape, identisch zum JSON-Store).
 * - `id` / `created_at` werden NICHT übernommen (Snapshot-Shape bleibt stabil).
 * @param {object} row
 * @returns {object}
 */
function rowToEntry(row) {
    const entry = {};
    entry.path = row.path;
    // `hash` = Generated Column (SHA-256 des Pfads) — stabiler Identifier für den
    // Bild-Speicherpfad (`imagesDir/<hash>/`). Immer konsistent mit `path`.
    entry.hash = row.hash;
    entry.size = row.size;
    entry.mtime = toIso(row.mtime);
    entry.ctime = toIso(row.ctime);
    entry.status = row.status;
    entry.lastEvent = row.last_event;
    entry.processedAt = toIso(row.processed_at);
    entry.startedAt = toIso(row.started_at);
    entry.finishedAt = toIso(row.finished_at);
    entry.deletedAt = toIso(row.deleted_at);
    entry.chunkCount = row.chunk_count;
    entry.processingDurationMs = row.processing_duration_ms;
    entry.imageCount = row.image_count;
    entry.updatedAt = toIso(row.updated_at);
    return entry;
}

/**
 * Upsert mit Merge-Semantik (unberührte Felder bleiben, latest-wins).
 * Read-Modify-Write in einer Transaktion:
 *   SELECT ... FOR UPDATE → Merge in JS → INSERT ... ON DUPLICATE KEY UPDATE.
 * `VALUES(col)` = MariaDB-kompatible Syntax (die MySQL-8-Alias-Syntax
 * `INSERT … AS new` wird von MariaDB NICHT unterstützt — verifiziert auf 11.8).
 * (Exportiert: `import.js` nutzt dieselbe ODKU-Syntax für den Batch-Import.)
 */
export const UPSERT_SQL = `
    INSERT INTO files (path, size, mtime, ctime, status, last_event, processed_at, started_at, finished_at, deleted_at, chunk_count, processing_duration_ms, image_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
        size = VALUES(size), mtime = VALUES(mtime), ctime = VALUES(ctime),
        status = VALUES(status), last_event = VALUES(last_event),
        processed_at = VALUES(processed_at), started_at = VALUES(started_at), finished_at = VALUES(finished_at),
        deleted_at = VALUES(deleted_at),
        chunk_count = VALUES(chunk_count), processing_duration_ms = VALUES(processing_duration_ms),
        image_count = VALUES(image_count)
`;

/**
 * Sort-Schlüssel → SQL-Spalte (Whitelist, keine Injection).
 * @type {Record<string, string>}
 */
const SORT_COLUMNS = {
    path: 'path',
    size: 'size',
    chunkCount: 'chunk_count',
    duration: 'processing_duration_ms',
    mtime: 'mtime',
    finishedAt: 'finished_at',
    status: 'status',
    lastEvent: 'last_event'
};

/**
 * Liste-Filter (UI-Filter) → SQL-WHERE-Klausel + Parameter.
 * Alle Felder optional; nur gesetzte Werte erzeugen Klauseln (AND-verknüpft).
 *   - q:            Stichwort, case-insensitive LIKE auf `path`
 *   - sizeMin/Max:  Bereich auf `size` (NULL wird ausgeschlossen)
 *   - durationMin/Max: Bereich auf `processing_duration_ms` (NULL wird ausgeschlossen)
 *   - status:       geordnete Liste → `status IN (...)`
 *   - lastEvent:    exakte Übereinstimmung; der Sonderwert 'null' → `last_event IS NULL`
 * @param {object | undefined | null} filter
 * @returns {{ where: string, params: (string|number)[] }}
 */
export function buildListFilterSql(filter) {
    const clauses = [];
    const params = [];
    if (!filter) return { where: '', params };

    if (typeof filter.q === 'string' && filter.q.trim() !== '') {
        clauses.push('path LIKE ?');
        params.push(`%${filter.q.trim()}%`);
    }
    if (Number.isFinite(filter.sizeMin)) {
        clauses.push('size >= ?');
        params.push(filter.sizeMin);
    }
    if (Number.isFinite(filter.sizeMax)) {
        clauses.push('size <= ?');
        params.push(filter.sizeMax);
    }
    if (Number.isFinite(filter.durationMin)) {
        clauses.push('processing_duration_ms >= ?');
        params.push(filter.durationMin);
    }
    if (Number.isFinite(filter.durationMax)) {
        clauses.push('processing_duration_ms <= ?');
        params.push(filter.durationMax);
    }
    if (Array.isArray(filter.status) && filter.status.length > 0) {
        const placeholders = filter.status.map(() => '?').join(', ');
        clauses.push(`status IN (${placeholders})`);
        params.push(...filter.status);
    }
    if (typeof filter.lastEvent === 'string' && filter.lastEvent !== '') {
        if (filter.lastEvent === 'null') {
            clauses.push('last_event IS NULL');
        } else {
            clauses.push('last_event = ?');
            params.push(filter.lastEvent);
        }
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * Whitelist (Glob-Patterns) → SQL-WHERE-Klausel via REGEXP.
 * Semantik identisch zu matchesAny():
 *   - leer/undefined → kein Filter (alle Dateien)
 *   - ungültiges Pattern (nicht-String/leer/Whitespace) → wird übersprungen
 *   - ALLE Patterns ungültig → WHERE 1=0 (keine Datei)
 * Case-Sensitive via COLLATE utf8mb4_bin (JS-Regex ist case-sensitive;
 * die Spalte ist utf8mb4_unicode_ci → ohne COLLATE wäre REGEXP case-INsensitive).
 * @param {string[] | undefined | null} whitelist
 * @returns {{ where: string, params: string[] }}
 */
export function buildFileFilterSql(whitelist) {
    if (!Array.isArray(whitelist) || whitelist.length === 0) {
        return { where: '', params: [] };
    }
    const clauses = [];
    const params = [];
    for (const p of whitelist) {
        if (typeof p !== 'string') continue;
        const trimmed = p.trim();
        if (trimmed === '') continue;
        try {
            clauses.push('path COLLATE utf8mb4_bin REGEXP ?');
            params.push(globToRegex(trimmed).source);
        } catch { /* ungültiges Pattern → überspringen (wie matchesAny) */ }
    }
    if (clauses.length === 0) {
        return { where: 'WHERE 1=0', params: [] };
    }
    return { where: `WHERE (${clauses.join(' OR ')})`, params };
}

/**
 * Model für die File-Struktur (Tabelle `files`, ersetzt den JSON-Store `files.json`).
 *
 * - Nutzt die zentrale `Database`-Instanz (Pool-Eigentümer) — dieses Model
 *   besitzt KEINEN eigenen Pool und kennt kein connect()/close().
 * - Einträge werden NIE gelöscht: ein delete-Event setzt `status: "deleted"`
 *   + `deletedAt` (Tombstone). Es gibt bewusst kein remove().
 *
 * Store-Interface (async):
 *   upsert(relPath, meta) → Promise<entry>
 *   list()               → Promise<entry[]>
 *   get(relPath)          → Promise<entry | null>
 */
class FileStore {
    /**
     * @param {object} params
     * @param {Database} params.db - zentrale Database-Instanz (eigener Pool)
     * @param {Logger} [params.logger]
     */
    constructor({ db, logger } = {}) {
        if (!db || !db.pool) {
            throw new Error('FileStore requires a Database instance with a pool');
        }
        this.label = '[FileStore]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.db = db;
    }

    /**
     * Legt einen Eintrag an oder aktualisiert ihn (latest-wins, Merge).
     * Ein delete-Event ruft dies mit `{ status: 'deleted', deletedAt }` auf
     * (Tombstone) — der Eintrag bleibt erhalten.
     * @param {string} relPath - Pfad relativ zum storage-Root (POSIX-Slashes)
     * @param {object} [meta] - size, mtime, ctime, status, lastEvent, processedAt, deletedAt, …
     * @returns {Promise<object>} der aktualisierte Eintrag
     */
    async upsert(relPath, meta = {}) {
        const now = new Date().toISOString();
        let conn;
        try {
            conn = await this.db.pool.getConnection();
            await conn.beginTransaction();
            const [rows] = await conn.query('SELECT * FROM files WHERE path = ? FOR UPDATE', [relPath]);
            const existing = rows.length ? rowToEntry(rows[0]) : {};
            // Merge-Semantik (Plan 6.2): `{ ...existing, ...meta, path, updatedAt: now }`.
            // `...existing` spreizt ALLE Felder — unangetastete Felder bleiben erhalten,
            // `...meta` gewinnt (latest-wins).
            const entry = {
                ...existing,
                size: existing.size ?? null,
                mtime: existing.mtime ?? null,
                ctime: existing.ctime ?? null,
                status: existing.status ?? 'done',
                lastEvent: existing.lastEvent ?? null,
                processedAt: existing.processedAt ?? null,
                startedAt: existing.startedAt ?? null,
                finishedAt: existing.finishedAt ?? null,
                deletedAt: existing.deletedAt ?? null,
                chunkCount: existing.chunkCount ?? null,
                processingDurationMs: existing.processingDurationMs ?? null,
                imageCount: existing.imageCount ?? null,
                updatedAt: existing.updatedAt ?? null,
                ...meta,
                path: relPath,
                updatedAt: now
            };
            await conn.query(UPSERT_SQL, [
                relPath, entry.size, toDbDatetime(entry.mtime), toDbDatetime(entry.ctime), entry.status,
                entry.lastEvent, toDbDatetime(entry.processedAt), toDbDatetime(entry.startedAt),
                toDbDatetime(entry.finishedAt), toDbDatetime(entry.deletedAt),
                entry.chunkCount, entry.processingDurationMs, entry.imageCount ?? null
            ]);
            await conn.commit();
            return entry;
        } catch (err) {
            if (conn) {
                try { await conn.rollback(); } catch { /* ignore */ }
            }
            this.logger.error(this.label, `upsert failed for ${relPath}`, { error: err.message });
            throw err;
        } finally {
            if (conn) conn.release();
        }
    }

    /**
     * Alle Einträge (inkl. Tombstones) als Array, sortiert nach `path`.
     * @returns {Promise<object[]>}
     */
    async list() {
        try {
            const [rows] = await this.db.pool.query('SELECT * FROM files ORDER BY path');
            return rows.map(rowToEntry);
        } catch (err) {
            this.logger.error(this.label, 'list failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Anzahl der (gefilterten) Dateien.
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<number>}
     */
    async countFiltered(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        try {
            const [rows] = await this.db.pool.query(`SELECT COUNT(*) AS n FROM files ${where}`, params);
            return rows[0].n;
        } catch (err) {
            this.logger.error(this.label, 'countFiltered failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Summe aller chunk_count-Werte (gefiltert).
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<number>}
     */
    async sumChunks(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        try {
            const [rows] = await this.db.pool.query(
                `SELECT COALESCE(SUM(chunk_count), 0) AS n FROM files ${where}`,
                params
            );
            return Number(rows[0].n);
        } catch (err) {
            this.logger.error(this.label, 'sumChunks failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Anzahl der Bilder (gefiltert über files-Tabelle).
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<number>}
     */
    async countImages(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        const joinWhere = where ? where.replace(/^WHERE\s+/, '') : '';
        try {
            const [rows] = await this.db.pool.query(
                `SELECT COUNT(*) AS n FROM file_images fi JOIN files f ON fi.file_id = f.id ${joinWhere ? `WHERE ${joinWhere}` : ''}`,
                params
            );
            return rows[0].n;
        } catch (err) {
            this.logger.error(this.label, 'countImages failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Anzahl der Tombstones (status 'deleted'), gefiltert über die Whitelist.
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<number>}
     */
    async countTombstones(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        const tombstone = "status = 'deleted'";
        try {
            const [rows] = await this.db.pool.query(
                `SELECT COUNT(*) AS n FROM files ${where ? `${where} AND ${tombstone}` : `WHERE ${tombstone}`}`,
                params
            );
            return rows[0].n;
        } catch (err) {
            this.logger.error(this.label, 'countTombstones failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Pfade aller Tombstones (status 'deleted'), gefiltert über die Whitelist.
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<string[]>}
     */
    async listTombstonePaths(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        const tombstone = "status = 'deleted'";
        try {
            const [rows] = await this.db.pool.query(
                `SELECT path FROM files ${where ? `${where} AND ${tombstone}` : `WHERE ${tombstone}`}`,
                params
            );
            return rows.map((r) => r.path);
        } catch (err) {
            this.logger.error(this.label, 'listTombstonePaths failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Löscht alle Tombstones (status 'deleted'), gefiltert über die Whitelist.
     * `file_images`-Zeilen verschwinden kaskadierend mit der `files`-Zeile.
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<number>} Anzahl der gelöschten Zeilen
     */
    async deleteTombstones(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        const tombstone = "status = 'deleted'";
        try {
            const [result] = await this.db.pool.query(
                `DELETE FROM files ${where ? `${where} AND ${tombstone}` : `WHERE ${tombstone}`}`,
                params
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'deleteTombstones failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Volle, gefilterte Liste (unsortiert) — für den WS-Diff.
     * @param {string[] | undefined | null} [whitelist] - Glob-Patterns (leer → alle)
     * @returns {Promise<object[]>}
     */
    async listFiltered(whitelist) {
        const { where, params } = buildFileFilterSql(whitelist);
        try {
            const [rows] = await this.db.pool.query(`SELECT * FROM files ${where} ORDER BY path`, params);
            return rows.map(rowToEntry);
        } catch (err) {
            this.logger.error(this.label, 'listFiltered failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Paginierte + sortierte Liste (nur eine Seite).
     * - NULLs immer zuletzt (unabhängig von `dir`) + deterministischer Tie-Breaker (`path`).
     * - `pageSize = 0` → kein LIMIT (alle Einträge).
     * - `filter` (optional): UI-Filter (q, size, duration, status, lastEvent) —
     *   wird AND-verknüpft mit der Whitelist. Bei `sort = status` + gesetztem
     *   `filter.status` sortiert die Auswahlreihenfolge (FIELD()).
     * @param {object} p
     * @param {number} p.page      1-basierte Seitennummer
     * @param {number} p.pageSize  10|20|50|100|0 (0 = alle)
     * @param {string} p.sort      path|size|duration|mtime|finishedAt|status|lastEvent
     * @param {string} p.dir       asc|desc
     * @param {string[]} [p.whitelist] - Glob-Patterns (leer → alle)
     * @param {object} [p.filter]  - UI-Filter (s. buildListFilterSql)
     * @returns {Promise<{items: object[], total: number, page: number, pageSize: number, sort: string, dir: string}>}
     */
    async listPage({ page, pageSize, sort, dir, whitelist, filter }) {
        const col = SORT_COLUMNS[sort];
        if (!col) {
            throw Object.assign(new Error(`invalid sort: ${sort}`), { code: 'invalid_sort' });
        }
        const { where: whitelistWhere, params: whitelistParams } = buildFileFilterSql(whitelist);
        const { where: filterWhere, params: filterParams } = buildListFilterSql(filter);

        // Beide WHERE-Klauseln AND-verknüpfen (Whitelist liefert "WHERE …" oder "").
        const whereClauses = [];
        const params = [];
        if (whitelistWhere) {
            whereClauses.push(whitelistWhere.replace(/^WHERE\s+/, ''));
            params.push(...whitelistParams);
        }
        if (filterWhere) {
            whereClauses.push(filterWhere.replace(/^WHERE\s+/, ''));
            params.push(...filterParams);
        }
        const where = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

        // Sortierung: bei `status` + gesetztem Status-Filter gilt die Auswahlreihenfolge
        // (FIELD() — liefert 1-basierte Position, nie NULL → kein `IS NULL`-Trick nötig).
        let orderSql;
        if (sort === 'status' && Array.isArray(filter?.status) && filter.status.length > 0) {
            const placeholders = filter.status.map(() => '?').join(', ');
            orderSql = `FIELD(status, ${placeholders}) ${dir === 'asc' ? 'ASC' : 'DESC'}, path ASC`;
            params.push(...filter.status);
        } else {
            orderSql = `${col} IS NULL ASC, ${col} ${dir === 'asc' ? 'ASC' : 'DESC'}, path ASC`;
        }

        try {
            const [countRows] = await this.db.pool.query(`SELECT COUNT(*) AS n FROM files ${where}`, params);
            const total = countRows[0].n;

            const limitParams = [...params];
            let limitSql = '';
            if (pageSize > 0) {
                limitSql = 'LIMIT ? OFFSET ?';
                limitParams.push(pageSize, (page - 1) * pageSize);
            }
            const [rows] = await this.db.pool.query(
                `SELECT * FROM files ${where} ORDER BY ${orderSql} ${limitSql}`,
                limitParams
            );
            return { items: rows.map(rowToEntry), total, page, pageSize, sort, dir };
        } catch (err) {
            this.logger.error(this.label, 'listPage failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Eintrag nach Pfad (oder null, wenn nicht vorhanden).
     * @param {string} relPath
     * @returns {Promise<object | null>}
     */
    async get(relPath) {
        try {
            const [rows] = await this.db.pool.query('SELECT * FROM files WHERE path = ?', [relPath]);
            return rows.length ? rowToEntry(rows[0]) : null;
        } catch (err) {
            this.logger.error(this.label, `get failed for ${relPath}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Detail-Ansicht eines Eintrags: Snapshot-Shape (rowToEntry) + `createdAt`.
     * `created_at` wird bewusst NICHT in der Snapshot-Shape mitgeführt (Shape bleibt
     * stabil) — der Detail-Endpunkt liefert es zusätzlich.
     * @param {string} relPath
     * @returns {Promise<object | null>}
     */
    async getDetail(relPath) {
        try {
            const [rows] = await this.db.pool.query('SELECT * FROM files WHERE path = ?', [relPath]);
            if (!rows.length) return null;
            const detail = rowToEntry(rows[0]);
            detail.createdAt = toIso(rows[0].created_at);
            return detail;
        } catch (err) {
            this.logger.error(this.label, `getDetail failed for ${relPath}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle `processing`-Zeilen → `pending` (Server-Start-Reset).
     *
     * Hintergrund: Ein Server-Neustart tötet laufende Jobs. Die zugehörigen
     * `files`-Zeilen wären sonst für immer auf `processing` hängen geblieben
     * (der In-Memory-Queue-Reset läuft asynchron und kann am DB-Connect
     * vorbeilaufen). Dieser Reset stellt deterministisch sicher, dass keine
     * Zeile im Status `processing` verharrt.
     * @returns {Promise<number>} Anzahl der geänderten Zeilen
     */
    async setProcessingToPending() {
        try {
            const [result] = await this.db.pool.query(
                "UPDATE files SET status = 'pending' WHERE status = 'processing'"
            );
            return result.affectedRows;
        } catch (err) {
            this.logger.error(this.label, 'setProcessingToPending failed', { error: err.message });
            throw err;
        }
    }

    /**
     * Stellt sicher, dass für jeden Pfad eine `files`-Zeile existiert, und gibt
     * deren IDs zurück (Map: relPath → id).
     *
     * - Fehlende Zeilen werden angelegt (status 'pending') — `INSERT IGNORE`
     *   überspringt vorhandene Zeilen (keine Status-Übersteuerung).
     * - Vorhandene Zeilen bleiben unverändert (latest-wins beim späteren
     *   Processor-Upsert).
     *
     * @param {string[]} relPaths - Pfade relativ zum storage-Root
     * @returns {Promise<object>} Map relPath → files.id (fehlende Pfade → kein Eintrag)
     */
    async ensureIds(relPaths) {
        const unique = [...new Set(relPaths)];
        if (unique.length === 0) return {};
        try {
            const valuePlaceholders = unique.map(() => '(?, ?)').join(', ');
            const insertParams = unique.flatMap((p) => [p, 'pending']);
            await this.db.pool.query(
                `INSERT IGNORE INTO files (path, status) VALUES ${valuePlaceholders}`,
                insertParams
            );
            const inPlaceholders = unique.map(() => '?').join(', ');
            const [rows] = await this.db.pool.query(
                `SELECT path, id FROM files WHERE path IN (${inPlaceholders})`,
                unique
            );
            const map = {};
            for (const row of rows) map[row.path] = row.id;
            return map;
        } catch (err) {
            this.logger.error(this.label, 'ensureIds failed', { error: err.message });
            throw err;
        }
    }
}

export { FileStore };
