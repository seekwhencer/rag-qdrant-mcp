import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { sha256Hex } from '../Utils/hash.js';

/**
 * Upsert für `file_images` (idempotent über `UNIQUE (file_id, image_name)`).
 * `VALUES(col)` = MariaDB-kompatible Syntax (MySQL-8-Alias-Syntax wird von
 * MariaDB NICHT unterstützt — verifiziert auf 11.8).
 */
const UPSERT_SQL = `
    INSERT INTO file_images (hash, file_id, image_name, mime_type, size_bytes, width, height, page, caption)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
        mime_type = VALUES(mime_type), size_bytes = VALUES(size_bytes),
        width = VALUES(width), height = VALUES(height),
        page = VALUES(page), caption = VALUES(caption)
`;

/**
 * DB-Zeile → API-Shape (snake_case → camelCase, `image_name` → `name`).
 * @param {object} row
 * @returns {object}
 */
function rowToImage(row) {
    return {
        hash: row.hash,
        name: row.image_name,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes,
        width: row.width,
        height: row.height,
        page: row.page,
        caption: row.caption
    };
}

/**
 * Model für extrahierte Bilder (Tabelle `file_images` + Disk `data/images/`).
 *
 * - Nutzt die zentrale `Database`-Instanz (Pool-Eigentümer) — dieses Model
 *   besitzt KEINEN eigenen Pool und kennt kein connect()/close().
 * - `file_images` ist per `file_id` mit `files` verknüpft (FK, ON DELETE
 *   CASCADE) — der Dateipfad liegt in `files.path`.
 * - Disk-Layout: `imagesDir/<files.hash>/<image_name>`. `files.hash` ist eine
 *   Generated Column (SHA-256 des Pfads) — stabiler, Dateisystem-sicherer
 *   Ordner statt des (möglicherweise tiefen/spezialen) Dateipfads.
 * - Binär liegt auf Disk, in der DB nur Metadaten. Zugriff IMMER per Hash
 *   (SHA-256 von `file_path/name`) — nie per Pfad (Traversal-Guard in
 *   `resolveByHash()`).
 *
 * Store-Interface (async):
 *   save(filePath, images)    → Promise<void>   (delete-first, atomare Writes, DB-Upsert)
 *   list(filePath)            → Promise<image[]>
 *   getByHash(hash)           → Promise<image | null>
 *   resolveByHash(hash)       → Promise<{absPath, …} | null>
 *   deleteByFile(filePath)    → Promise<void>   (DB-Zeilen + Disk-Ordner)
 */
class ImageStore {
    /**
     * @param {object} params
     * @param {Database} params.db - zentrale Database-Instanz (eigener Pool)
     * @param {object} params.config - Config mit `dataDir` (Bilder landen in `dataDir/images`)
     * @param {Logger} [params.logger]
     */
    constructor({ db, config, logger } = {}) {
        if (!db || !db.pool) {
            throw new Error('ImageStore requires a Database instance with a pool');
        }
        if (!config || typeof config.dataDir !== 'string') {
            throw new Error('ImageStore requires a config with dataDir');
        }
        this.label = '[ImageStore]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.db = db;
        this.config = config;
    }

    /**
     * Bilder-Verzeichnis (live aus `config.dataDir` — dataDir ist ein
     * Runtime-Config-Key und kann ohne Neustart wechseln).
     * @returns {string}
     */
    get imagesDir() {
        return join(this.config.dataDir, 'images');
    }

    /**
     * Deterministischer Bild-Identifier: SHA-256(`file_path` + '/' + `image_name`).
     * Einziger Parameter für den Zugriff (MCP + REST) — nie ein Pfad.
     * @param {string} filePath - relativer Dateipfad
     * @param {string} imageName - Bildname (z. B. `image_1.png`)
     * @returns {string} 64-stelliger Hex-Hash
     */
    static hashOf(filePath, imageName) {
        return createHash('sha256').update(filePath + '/' + imageName).digest('hex');
    }

    /**
     * Stabiler Datei-Identifier: SHA-256(`file_path`) — identisch zur
     * Generated Column `files.hash` (Migration 008). Dient als Bild-Ordner
     * auf Disk (`imagesDir/<fileHash>/<image_name>`).
     * @param {string} filePath - relativer Dateipfad
     * @returns {string} 64-stelliger Hex-Hash
     */
    static fileHashOf(filePath) {
        return sha256Hex(filePath);
    }

    /**
     * Stellt sicher, dass für den Pfad eine `files`-Zeile existiert, und gibt
     * deren ID zurück (INSERT IGNORE — vorhandene Zeilen bleiben unverändert).
     * @param {object} conn - Transaktions-Connection
     * @param {string} filePath - relativer Dateipfad
     * @returns {Promise<number>} `files.id`
     */
    async ensureFileId(conn, filePath) {
        await conn.query("INSERT IGNORE INTO files (path, status) VALUES (?, ?)", [filePath, 'pending']);
        const [rows] = await conn.query('SELECT id FROM files WHERE path = ?', [filePath]);
        if (!rows.length) throw new Error(`No files row for ${filePath}`);
        return rows[0].id;
    }

    /**
     * Speichert die Bilder einer Datei (idempotent, Retry-sicher):
     * 1. `deleteByFile()` — Orphan-Schutz (alte Bilder zuerst weg).
     * 2. Atomare Disk-Writes (Temp-Datei im selben Verzeichnis → Rename).
     * 3. DB-Upsert aller Zeilen in EINER Transaktion (`file_id` aus `files`,
     *    fehlende `files`-Zeile wird angelegt).
     * Fehler (Disk/DB) → Rollback + Cleanup der geschriebenen Dateien + throw
     * (Caller = Job-Retry; Qdrant ist zu diesem Zeitpunkt noch nicht angefasst).
     * @param {string} filePath - relativer Dateipfad (identisch zu `files.path`)
     * @param {object[]} images - `[{ name, mimeType, data (Base64), page, caption, width, height }]`
     * @returns {Promise<void>}
     */
    async save(filePath, images) {
        await this.deleteByFile(filePath);
        // Bild-Ordner = `files.hash` (SHA-256 des Pfads), nicht der Dateipfad.
        const dir = join(this.imagesDir, ImageStore.fileHashOf(filePath));
        await mkdir(dir, { recursive: true });
        const written = [];
        let conn;
        try {
            for (const img of images) {
                const buf = Buffer.from(img.data, 'base64');
                const finalPath = join(dir, img.name);
                const tmpPath = join(dir, `${img.name}.tmp-${randomBytes(8).toString('hex')}`);
                await writeFile(tmpPath, buf);
                await rename(tmpPath, finalPath);
                written.push(finalPath);
            }
            conn = await this.db.pool.getConnection();
            await conn.beginTransaction();
            const fileId = await this.ensureFileId(conn, filePath);
            for (const img of images) {
                await conn.query(UPSERT_SQL, [
                    ImageStore.hashOf(filePath, img.name),
                    fileId,
                    img.name,
                    img.mimeType,
                    Buffer.from(img.data, 'base64').length,
                    img.width ?? null,
                    img.height ?? null,
                    img.page ?? null,
                    img.caption ?? null
                ]);
            }
            await conn.commit();
        } catch (err) {
            if (conn) {
                try { await conn.rollback(); } catch { /* ignore */ }
            }
            // Best-Effort-Cleanup der bereits geschriebenen Dateien (Retry räumt
            // via deleteByFile() ohnehin das ganze Verzeichnis auf).
            for (const p of written) {
                try { await rm(p, { force: true }); } catch { /* ignore */ }
            }
            this.logger.error(this.label, `save failed for ${filePath}`, { error: err.message });
            throw err;
        } finally {
            if (conn) conn.release();
        }
    }

    /**
     * Alle Bilder einer Datei (gemappte Zeilen, sortiert nach `id`).
     * Der Pfad wird per JOIN mit `files` aufgelöst (`file_images` hat kein
     * `file_path` mehr).
     * @param {string} filePath - relativer Dateipfad
     * @returns {Promise<object[]>}
     */
    async list(filePath) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT fi.*
                 FROM file_images fi
                 JOIN files f ON f.id = fi.file_id
                 WHERE f.path = ?
                 ORDER BY fi.id`,
                [filePath]
            );
            return rows.map(rowToImage);
        } catch (err) {
            this.logger.error(this.label, `list failed for ${filePath}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Bild-Zeile nach Hash (oder null, wenn nicht vorhanden).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @returns {Promise<object | null>}
     */
    async getByHash(hash) {
        try {
            const [rows] = await this.db.pool.query('SELECT * FROM file_images WHERE hash = ?', [hash]);
            return rows.length ? rowToImage(rows[0]) : null;
        } catch (err) {
            this.logger.error(this.label, `getByHash failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Disk-Pfad + Metadaten eines Bildes auflösen (einzige Lese-Funktion für
     * MCP + REST). Der Dateipfad kommt per JOIN aus `files` (`file_images`
     * hat kein `file_path` mehr). Traversal-Guard: der aufgelöste Pfad muss
     * innerhalb `imagesDir` liegen — gefälschte Pfade werden verworfen.
     * @param {string} hash - 64-stelliger Hex-Hash
     * @returns {Promise<{absPath: string, name: string, mimeType: string, size: number|null, width: number|null, height: number|null, page: number|null, caption: string|null} | null>}
     */
    async resolveByHash(hash) {
        try {
            const [rows] = await this.db.pool.query(
                `SELECT fi.*, f.hash AS file_hash
                  FROM file_images fi
                  JOIN files f ON f.id = fi.file_id
                  WHERE fi.hash = ?`,
                [hash]
            );
            if (!rows.length) return null;
            const row = rows[0];
            // Disk-Layout: `imagesDir/<files.hash>/<image_name>`.
            const absPath = join(this.imagesDir, row.file_hash, row.image_name);
            const resolved = resolve(absPath);
            if (!resolved.startsWith(resolve(this.imagesDir) + sep)) return null;
            return {
                absPath: resolved,
                name: row.image_name,
                mimeType: row.mime_type,
                size: row.size_bytes,
                width: row.width,
                height: row.height,
                page: row.page,
                caption: row.caption
            };
        } catch (err) {
            this.logger.error(this.label, `resolveByHash failed for ${hash}`, { error: err.message });
            throw err;
        }
    }

    /**
     * Alle Bilder einer Datei löschen: DB-Zeilen + Disk-Ordner.
     * Die DB-Zeilen werden per JOIN mit `files` gelöscht (`file_images` hat
     * kein `file_path` mehr). Die Disk-Entfernung ist fehlertolerant
     * (catch + Log, kein Throw) — ein fehlender Ordner ist kein Fehler.
     * DB-Fehler werden weitergeworfen.
     * @param {string} filePath - relativer Dateipfad
     * @returns {Promise<void>}
     */
    async deleteByFile(filePath) {
        try {
            await this.db.pool.query(
                `DELETE fi
                 FROM file_images fi
                 JOIN files f ON f.id = fi.file_id
                 WHERE f.path = ?`,
                [filePath]
            );
        } catch (err) {
            this.logger.error(this.label, `deleteByFile (DB) failed for ${filePath}`, { error: err.message });
            throw err;
        }
        try {
            // Bild-Ordner = `files.hash` (SHA-256 des Pfads), nicht der Dateipfad.
            await rm(join(this.imagesDir, ImageStore.fileHashOf(filePath)), { recursive: true, force: true });
        } catch (err) {
            this.logger.error(this.label, `deleteByFile (disk) failed for ${filePath}`, { error: err.message });
        }
    }
}

export { ImageStore };
