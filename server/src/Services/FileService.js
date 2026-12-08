import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { FileStore } from '../Models/FileStore.js';
import { FileQueueStore } from '../Models/FileQueueStore.js';
import { DummyProcessor } from './File/FileProcessor.js';
import { DoclingProcessor } from './File/DoclingProcessor.js';
import { FileQueue } from './File/FileQueue.js';
import { FileWatcher } from './File/FileWatcher.js';
import { broadcastToListeners } from '../Utils/listeners.js';
import { noopLogger } from '../Utils/logger.js';

/**
 * Fester Key-Satz für den Shallow-Compare im File-Diff (rowToEntry-Shape).
 * @type {string[]}
 */
const ENTRY_COMPARE_KEYS = [
    'path', 'hash', 'size', 'mtime', 'ctime', 'status', 'lastEvent',
    'processedAt', 'startedAt', 'finishedAt', 'deletedAt',
    'chunkCount', 'processingDurationMs', 'imageCount', 'updatedAt'
];

/**
 * Shallow-Compare zweier Entries über den festen Key-Satz (Feld-feld `!==`).
 * @param {object} a
 * @param {object} b
 * @returns {boolean} true, wenn sich mindestens ein Feld geändert hat
 */
function entryChanged(a, b) {
    return ENTRY_COMPARE_KEYS.some((k) => a[k] !== b[k]);
}

/**
 * Orchestrator für die Datei-Verwaltung.
 *
 * Verdrahtet Config + Database + FileStore + FileWatcher + FileQueue + FileProcessor
 * und bietet die gleichen Muster wie DashboardService:
 *   start(), stop(), getSnapshot(), getFreshSnapshot(), refresh(), addListener(fn).
 *
 * - Broadcast-Debounce ~100 ms (chokidar feuert bei Copy/Extract viele Events).
 * - Processing-Events (start/done/error/retry) in das bestehende Log-System
 *   (sichtbar im Logs-Dashboard).
 * - files-Zeile: pending/processing/error markiert (cancelled/cancel → pending);
 *   delete-Events werden übersprungen (Processor schreibt 'deleted').
 * - pause(), resume(), abort(), removeJob(id) → delegiert an Queue, danach refresh().
 * - Config-Change auf storage.root → Watcher neu starten (Initial-Scan auf neuem Root).
 * - Config-Change auf dataDir → Store auf neue Store-Datei umstellen (Runtime-Wechsel).
 * - enabled=false → Watcher + Queue stoppen; enabled=true → starten (Initial-Scan).
 *
 * Sub-Komponenten sind injizierbar (Tests); ohne Injection werden Defaults erzeugt.
 */
class FileService {
    /**
     * @param {object} params
     * @param {Config} params.config - Config-Objekt mit `.storage`-Gruppe
     * @param {Logger} [params.logger]
     * @param {Database} params.database - zentrale Database-Instanz (Pool-Eigentümer, wird von `index.js` durchgereicht)
     * @param {FileStore} [params.store] - injizierbar für Tests
     * @param {FileQueueStore} [params.queueStore] - injizierbar für Tests
     * @param {object} [params.processor] - Strategie: `{ async process(job, signal) → result }`
     * @param {FileQueue} [params.queue] - injizierbar für Tests
     * @param {FileWatcher} [params.watcher] - injizierbar für Tests
     * @param {(config: object) => FileWatcher} [params.watcherFactory] - injizierbar für Tests
     * @param {object} [params.qdrant] - QdrantService (von Router via search; nur für DoclingProcessor)
     * @param {object} [params.embeddings] - EmbeddingsService (von Router via search; nur für DoclingProcessor)
     * @param {object} [params.images] - ImageStore (optional; Bild-Liste/-Auflösung + DoclingProcessor)
     * @param {object} [params.imageAnalysisService] - ImageAnalysisService (an DoclingProcessor durchgereicht; imageLinker wird abgeleitet)
     * @param {number} [params.broadcastDebounceMs=100] - Broadcast-Debounce
     */
    constructor({ config, logger, database, store, queueStore, processor, queue, watcher, watcherFactory, qdrant, embeddings, images, imageAnalysisService, broadcastDebounceMs = 100 } = {}) {
        if (!config || !config.storage) {
            throw new Error('FileService requires a config with a storage group');
        }
        this.label = '[FileService]';
        this.logger = logger || noopLogger();
        this.config = config;
        this.broadcastDebounceMs = broadcastDebounceMs;

        // MariaDB ist der einzige Store (kein Driver-Switch, kein JSON-Fallback):
        // `Database` besitzt den Pool, `FileStore` ist das Model für die Tabelle `files`.
        // Die Instanz kommt von `index.js` (einmalig erzeugt, hier durchgereicht).
        if (!database) {
            throw new Error('FileService requires a Database instance');
        }
        this.database = database;
        this.store = store || new FileStore({ db: this.database, logger: this.logger });
        // Persistiert die In-Memory-Queue (FileQueue) in der DB (Tabelle `file_queue`).
        this.queueStore = queueStore || new FileQueueStore({ db: this.database, logger: this.logger });
        this.qdrant = qdrant;
        this.embeddings = embeddings;
        this.images = images;
        this.imageAnalysisService = imageAnalysisService || null;
        this.processor = processor || this.createProcessor();
        this.queue = queue || new FileQueue({ config, processor: this.processor, logger: this.logger });

        // Watcher-Factory (injizierbar für Tests; Default erzeugt einen FileWatcher).
        this.watcherFactory = watcherFactory || ((cfg) => new FileWatcher({
            config: cfg,
            handler: (relPath, event) => this.enqueueEvent(relPath, event),
            logger: this.logger
        }));
        this.watcher = watcher || this.watcherFactory(config);

        this.listeners = new Set(); // (payload: string) => void
        this.lastSnapshot = null;
        this._lastFilesMap = new Map(); // path → entry (letzte Broadcast-Runde, für den Diff)
        this._queueHandler = null;
        this._progressHandler = null;
        this._configHandler = null;
        this._broadcastTimer = null;
        this._started = false;
        this._watcherActive = false;
        this._watcherRoot = config.storage.root;

        // DB-Connect-State + Reconnect-Loop (Qdrant-Pattern, Plan 6.4).
        this._storeConnected = false;
        this._storeError = null;
        this._storeAttempts = 0;
        this._storeConsecutiveFailures = 0;
        this._storeGaveUp = false;
        this._storeLastAttemptAt = null;
        this._storeNextAttemptAt = null;
        this._storeReconnectTimer = null;
        this._storeConnecting = false;
        this._storeStopped = false;
        // Einmaliger Startup-Reset (processing → pending/paused): läuft nur beim
        // ERSTEN erfolgreichen DB-Connect, NICHT bei späteren Reconnects (dort
        // würden legitime processing-Jobs überschrieben).
        this._storeStartupResetDone = false;
        // Sync-Lock: serialisiert die Queue-DB-Syncs (verhindert Deadlocks bei
        // konkurrierenden Transaktionen).
        this._syncLock = Promise.resolve();
    }

    /**
     * Erzeugt den Processor gemäß `storage.processor`:
     * - 'dummy' → DummyProcessor.
     * - 'docling' (Default) → DoclingProcessor; Crash-Schutz: docling.url ODER
     *   embeddings/qdrant fehlen → DummyProcessor-Fallback + Error-Log (sonst würde
     *   der DoclingProcessor-Konstruktor werfen → FileService-Konstruktor → Server-Start bricht).
     * @returns {FileProcessor}
     */
    createProcessor() {
        const kind = this.config.storage.processor || 'docling';
        if (kind === 'dummy') {
            return new DummyProcessor({ config: this.config, store: this.store, logger: this.logger });
        }
        if (!this.config.docling?.url || !this.embeddings || !this.qdrant) {
            this.logger.error(this.label, 'storage.processor=docling, aber docling.url/embeddings/qdrant fehlen → Fallback auf DummyProcessor');
            return new DummyProcessor({ config: this.config, store: this.store, logger: this.logger });
        }
        return new DoclingProcessor({
            config: this.config,
            store: this.store,
            embeddings: this.embeddings,
            qdrant: this.qdrant,
            images: this.images,
            imageAnalysisService: this.imageAnalysisService,
            imageLinker: this.imageAnalysisService?.imageLinker || null,
            logger: this.logger
        });
    }

    /**
     * Startet: Queue-Changes abonnieren, Watcher starten (wenn aktiviert),
     * DB-Connect mit Reconnect-Loop.
     * DB down → kein Crash: Reconnect-Loop im Hintergrund (Backoff `db.retryDelaySec`,
     * max. `db.maxRetries`; 0 = unbegrenzt), Snapshot meldet `store.connected = false`.
     * @returns {Promise<void>}
     */
    async start() {
        if (this._started) return;
        this._started = true;

        // Reconnect-Loop-Status für den (Neu-)Start zurücksetzen
        // (sonst würde ein `stop()` → `start()`-Zyklus den Loop dauerhaft killen).
        this._storeStopped = false;
        this._storeConsecutiveFailures = 0;
        this._storeGaveUp = false;

        // Config-Change-Event abonnieren (onConfigChange ist idempotent/billig —
        // auf JEDES 'change'-Event reagieren, Filter prüft onConfigChange selbst).
        if (this.config.on) {
            this._configHandler = (payload) => this.onConfigChange(payload).catch((err) => {
                this.logger.error(this.label, `onConfigChange failed: ${err.message}`);
            });
            this.config.on('change', this._configHandler);
        }

        this._queueHandler = ({ type, job }) => this.onQueueChange(type, job).catch((err) => {
            this.logger.error(this.label, `onQueueChange failed: ${err.message}`);
        });
        this.queue.on('change', this._queueHandler);

        // Progress-Zeilen: sofort broadcasten (kein Debounce) → echtes Realtime-Log.
        this._progressHandler = ({ jobId, line, ts }) => this.broadcastProgress({ jobId, line, ts });
        this.queue.on('progress', this._progressHandler);

        // DB-Connect (SELECT 1 + Migrations) VOR dem Watcher-Start: Die Queue
        // wird nach dem Neustart aus der `file_queue`-Tabelle aufgebaut. Dafür
        // muss die DB verbunden sein.
        // Bei Fehlschlag: kein Crash — der Reconnect-Loop läuft im Hintergrund
        // weiter. Bei Erfolg: refresh().
        await this._attemptStoreConnect();

        if (this.config.storage.enabled) {
            // Queue aus der `file_queue`-Tabelle laden (pending/paused Jobs).
            // Der Initial-Scan (ignoreInitial: true) fügt KEINE Dateien hinzu —
            // nur neue/geänderte Files werden erkannt.
            if (this._storeConnected && this.queueStore) {
                try {
                    const jobs = await this.queueStore.list();
                    const loaded = this.queue.loadJobs(jobs);
                    if (loaded > 0) {
                        this.logger.log(this.label, `Queue aus DB geladen (${loaded} Jobs)`);
                    }
                } catch (err) {
                    this.logger.error(this.label, `Queue-Load aus DB fehlgeschlagen: ${err.message}`);
                }
            }

            // Queue beim Server-Start pausiert starten, wenn `startOnServerStart`
            // aus ist (Default). Der Watcher läuft trotzdem (neue/geänderte Files
            // landen in der Queue als pending), aber der Dispatcher verarbeitet
            // nichts, bis der User per Button (Resume) startet.
            if (!this.config.storage.startOnServerStart) {
                this.queue.pause();
            }
            this.startWatcher();
        }
    }

    /**
     * Plant den nächsten DB-Connect-Versuch nach `delayMs` Millisekunden.
     * (Qdrant-Pattern: `_scheduleNext`.)
     * @param {number} delayMs
     */
    _scheduleStoreReconnect(delayMs) {
        if (this._storeStopped) return;
        if (this._storeReconnectTimer) clearTimeout(this._storeReconnectTimer);
        this._storeNextAttemptAt = new Date(Date.now() + delayMs).toISOString();
        this._storeReconnectTimer = setTimeout(() => this._attemptStoreConnect(), delayMs);
        if (this._storeReconnectTimer.unref) this._storeReconnectTimer.unref();
    }

    /**
     * Einmaliger DB-Connect-Versuch (`database.connect()` = SELECT 1 + Migrations).
     * Erfolg → `store.connected = true` + `refresh()` (Frontend holt aktuellen Stand).
     * Fehler → `store.connected = false`, nächsten Versuch planen
     * (Backoff `db.retryDelaySec`, max. `db.maxRetries`; 0 = unbegrenzt).
     * @returns {Promise<void>}
     */
    async _attemptStoreConnect() {
        if (this._storeConnecting) return;
        this._storeConnecting = true;
        try {
            this._storeAttempts += 1;
            this._storeLastAttemptAt = new Date().toISOString();
            this._storeNextAttemptAt = null;
            try {
                await this.database.connect();
                this._storeConnected = true;
                this._storeError = null;
                this._storeConsecutiveFailures = 0;
                this._storeGaveUp = false;
                this.logger.log(this.label, `DB verbunden (Versuch ${this._storeAttempts})`);
                try {
                    await this._syncQueueToDb();
                } catch (err) {
                    this.logger.error(this.label, `queue sync after DB-connect failed: ${err.message}`);
                }
                // Einmaliger Startup-Reset: nach dem Neustart dürfen keine
                // processing-Zeilen mehr hängen (files → pending, file_queue →
                // paused). Nur beim ERSTEN Connect — bei Reconnects würden
                // legitime processing-Jobs überschrieben.
                if (!this._storeStartupResetDone) {
                    this._storeStartupResetDone = true;
                    try {
                        await this._resetProcessingOnStartup();
                    } catch (err) {
                        this.logger.error(this.label, `startup reset failed: ${err.message}`);
                    }
                    // Reconciliation: Files, die nicht mehr auf Disk existieren,
                    // als `deleted` markieren (Delete-Jobs, die beim Neustart
                    // verloren gingen, werden hier nachgeholt).
                    try {
                        await this._reconcileDeletedFiles();
                    } catch (err) {
                        this.logger.error(this.label, `reconcile failed: ${err.message}`);
                    }
                }
                try {
                    await this.refresh();
                } catch (err) {
                    this.logger.error(this.label, `refresh after DB-connect failed: ${err.message}`);
                }
            } catch (err) {
                this._storeConnected = false;
                this._storeError = err?.message || 'unreachable';
                this._storeConsecutiveFailures += 1;
                this.logger.error(this.label, `DB nicht erreichbar (Versuch ${this._storeAttempts}): ${this._storeError}`);

                const db = this.config.db || {};
                const maxRetries = db.maxRetries ?? 0;
                if (maxRetries > 0 && this._storeConsecutiveFailures >= maxRetries) {
                    this._storeGaveUp = true;
                    this.logger.error(this.label, `Max. ${maxRetries} Fehlversuche erreicht – Reconnect gestoppt.`);
                } else {
                    const retryDelaySec = db.retryDelaySec ?? 10;
                    this._scheduleStoreReconnect(retryDelaySec * 1000);
                }
            }
        } finally {
            this._storeConnecting = false;
        }
    }

    /**
     * Stoppt: Watcher + Queue stoppen, Timer + Listener räumen, Store-Pool schließen.
     * @returns {Promise<void>}
     */
    async stop() {
        this._started = false;
        // Reconnect-Loop stoppen (kein hängender Timer nach Shutdown).
        this._storeStopped = true;
        this._storeConnected = false;
        if (this._storeReconnectTimer) {
            clearTimeout(this._storeReconnectTimer);
            this._storeReconnectTimer = null;
        }
        this._storeNextAttemptAt = null;
        if (this._configHandler && this.config.off) {
            this.config.off('change', this._configHandler);
            this._configHandler = null;
        }
        if (this._queueHandler) {
            this.queue.removeListener('change', this._queueHandler);
            this._queueHandler = null;
        }
        if (this._progressHandler) {
            this.queue.removeListener('progress', this._progressHandler);
            this._progressHandler = null;
        }
        this.stopWatcher();
        this.queue.stop();
        if (this._broadcastTimer) {
            clearTimeout(this._broadcastTimer);
            this._broadcastTimer = null;
        }
        this.listeners.clear();
        await this.database.close();
    }

    /**
     * Baut den Snapshot (slim: KEINE files-Liste).
     * `stats.files` = Anzahl der (gefilterten) Dateien via SQL COUNT
     * (Whitelist-Filter ist SQL-seitig in `countFiltered`).
     * Die File-Liste kommt per `GET /api/files/list`; der WS sendet nur
     * Single-File-Events (`file`/`file:removed`) + diesen slim Snapshot.
     * @returns {Promise<object>}
     */
    async buildSnapshot() {
        const st = this.config.storage;
        const stats = this.queue.stats();
        // DB down → 0 (Snapshot bleibt verfügbar, `store.connected = false`).
        let filesCount = 0;
        let chunksCount = 0;
        let imagesCount = 0;
        let tombstonesCount = 0;
        if (this._storeConnected) {
            try {
                filesCount = await this.store.countFiltered(st.whitelist);
            } catch (err) {
                this.logger.error(this.label, `count failed: ${err.message}`);
            }
            try {
                chunksCount = await this.store.sumChunks(st.whitelist);
            } catch (err) {
                this.logger.error(this.label, `sumChunks failed: ${err.message}`);
            }
            try {
                imagesCount = await this.store.countImages(st.whitelist);
            } catch (err) {
                this.logger.error(this.label, `countImages failed: ${err.message}`);
            }
            try {
                tombstonesCount = await this.store.countTombstones(st.whitelist);
            } catch (err) {
                this.logger.error(this.label, `countTombstones failed: ${err.message}`);
            }
        }
        // Queue aus der DB-Tabelle `file_queue` laden (nicht aus der In-Memory-Queue).
        let queue = [];
        if (this._storeConnected && this.queueStore) {
            try {
                queue = await this.queueStore.list();
            } catch (err) {
                this.logger.error(this.label, `queue list failed: ${err.message}`);
            }
        }
        const snap = {
            ts: new Date().toISOString(),
            root: st.root,
            dataDir: this.config.dataDir || null,
            enabled: !!st.enabled,
            concurrency: st.concurrency,
            dummyDelaySec: st.dummyDelaySec,
            paused: this.queue.paused,
            store: {
                connected: this._storeConnected
            },
            stats: {
                pending: stats.pending,
                processing: stats.processing,
                done: stats.done,
                error: stats.error,
                cancelled: stats.cancelled,
                files: filesCount,
                chunks: chunksCount,
                images: imagesCount,
                tombstones: tombstonesCount
            },
            queue
            // KEIN files[] (Liste per Request; WS nur Single-File-Events)
        };
        this.lastSnapshot = snap;
        return snap;
    }

    /**
     * Diff der (gefilterten) File-Liste gegen die letzte Broadcast-Runde:
     * - added   = Pfade, die neu in der Liste sind
     * - changed = Pfade, die sich in mindestens einem Entry-Feld geändert haben
     *             (Shallow-Compare über den festen rowToEntry-Key-Satz)
     * - removed = Pfade, die nicht mehr in der Liste sind
     * Aktualisiert `this._lastFilesMap` (path → entry der aktuellen Runde).
     * @returns {Promise<{added: object[], changed: object[], removed: string[]}>}
     */
    async _collectFileChanges() {
        const current = await this.store.listFiltered(this.config.storage.whitelist);
        const prev = this._lastFilesMap;
        const currentPaths = new Set(current.map((e) => e.path));
        const added = [];
        const changed = [];
        for (const entry of current) {
            const old = prev.get(entry.path);
            if (!old) {
                added.push(entry);
            } else if (entryChanged(old, entry)) {
                changed.push(entry);
            }
        }
        const removed = [];
        for (const path of prev.keys()) {
            if (!currentPaths.has(path)) removed.push(path);
        }
        this._lastFilesMap = new Map(current.map((e) => [e.path, e]));
        return { added, changed, removed };
    }

    /**
     * Snapshot bauen + debounced Broadcast an alle Listener.
     * @returns {Promise<object>} der aktuelle Snapshot
     */
    async refresh() {
        this.lastSnapshot = await this.buildSnapshot();
        this.scheduleBroadcast();
        return this.lastSnapshot;
    }

    /**
     * Debounced Broadcast (~100 ms): mehrere Changes → ein Broadcast.
     * Reihenfolge pro Runde: `file`* → `file:removed`* → `update` (slim Snapshot).
     */
    scheduleBroadcast() {
        if (this._broadcastTimer) clearTimeout(this._broadcastTimer);
        this._broadcastTimer = setTimeout(async () => {
            this._broadcastTimer = null;
            try {
                const snap = await this.buildSnapshot();
                this.lastSnapshot = snap;
                const changes = await this._collectFileChanges();
                this.broadcastFileChanges(changes);
                this.broadcast(snap);
            } catch (err) {
                this.logger.error(this.label, `broadcast failed: ${err.message}`);
            }
        }, this.broadcastDebounceMs);
        if (this._broadcastTimer.unref) this._broadcastTimer.unref();
    }

    /**
     * An alle Listener broadcasten (Fehler pro Listener isoliert).
     * @param {object} snap
     */
    broadcast(snap) {
        this._sendRaw(JSON.stringify({ type: 'update', data: snap }));
    }

    /**
     * Single-File-Events an alle Listener: pro added/changed Entry
     * `{ type: 'file', data: entry }`, pro removed Pfad `{ type: 'file:removed', path }`.
     * @param {{added: object[], changed: object[], removed: string[]}} changes
     */
    broadcastFileChanges({ added, changed, removed }) {
        for (const entry of [...added, ...changed]) {
            this._sendRaw(JSON.stringify({ type: 'file', data: entry }));
        }
        for (const path of removed) {
            this._sendRaw(JSON.stringify({ type: 'file:removed', path }));
        }
    }

    /**
     * Rohes Payload an alle Listener senden (Fehler pro Listener isoliert).
     * @param {string} payload
     */
    _sendRaw(payload) {
        broadcastToListeners(this.listeners, payload, { logger: this.logger, label: this.label });
    }

    /**
     * Progress-Zeile sofort an alle Listener broadcasten (kein Debounce).
     * Protokoll: { type: 'progress', jobId, line, ts }
     * @param {{jobId: string, line: string, ts: string}} p
     */
    broadcastProgress({ jobId, line, ts }) {
        const payload = JSON.stringify({ type: 'progress', jobId, line, ts });
        broadcastToListeners(this.listeners, payload, { logger: this.logger, label: this.label });
    }

    /**
     * Aktueller Snapshot (für neue WS-Clients).
     * @returns {Promise<object>}
     */
    async getSnapshot() {
        return this.lastSnapshot || this.buildSnapshot();
    }

    /**
     * Frischer Snapshot für neue WS-Clients (Betreten des /files-Bereichs):
     * baut den Snapshot IMMER neu aus der DB (stats.files via COUNT,
     * Queue via queueStore.list()) statt den gecachten lastSnapshot zu liefern.
     * @returns {Promise<object>}
     */
    async getFreshSnapshot() {
        const snap = await this.buildSnapshot();
        this.lastSnapshot = snap;
        return snap;
    }

    /**
     * Paginierte + sortierte File-Liste (dünne Delegation an FileStore).
     * Whitelist kommt aus der Config (SQL-seitiger Filter in `listPage`).
     * @param {{page?: number, pageSize?: number, sort?: string, dir?: string}} params
     * @returns {Promise<{items: object[], total: number, page: number, pageSize: number, sort: string, dir: string}>}
     */
    async listPage(params) {
        return this.store.listPage({ ...params, whitelist: this.config.storage.whitelist });
    }

    /**
     * Listener abonnieren. Gibt eine Unsubscribe-Funktion zurück.
     * @param {(payload: string) => void} fn
     * @returns {() => void}
     */
    addListener(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    /**
     * Pause: delegiert an Queue, Queue in der DB synchronisieren, danach refresh().
     * @returns {Promise<void>}
     */
    async pause() {
        this.queue.pause();
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
    }

    /**
     * Resume: delegiert an Queue, Queue in der DB synchronisieren, danach refresh().
     * @returns {Promise<void>}
     */
    async resume() {
        this.queue.resume();
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
    }

    /**
     * Liste der Bilder einer Datei (dünne Delegation an ImageStore).
     * Ohne injizierten ImageStore: leere Liste (REST bleibt funktional).
     * @param {string} path - relativer Dateipfad
     * @returns {Promise<object[]>}
     */
    async listImages(path) {
        return this.images ? this.images.list(path) : [];
    }

    /**
     * Bild per Hash auflösen (dünne Delegation an ImageStore).
     * Ohne injizierten ImageStore: null (REST bleibt funktional).
     * @param {string} hash - 64-stelliger Hex-Hash
     * @returns {Promise<object|null>}
     */
    async resolveImageByHash(hash) {
        return this.images ? this.images.resolveByHash(hash) : null;
    }

    /**
     * Detail-Daten einer Datei (On-Demand, neuer Endpunkt): Snapshot-Shape +
     * `createdAt`. Lädt die Zeile frisch aus der DB (nicht aus dem Snapshot-Cache).
     * @param {string} path - relativer Dateipfad
     * @returns {Promise<object>} der Detail-Eintrag
     * @throws {Error} `code: 'missing_path'` (leerer Pfad) oder
     *   `code: 'file_not_found'` (keine Zeile für den Pfad)
     */
    async getFileDetail(path) {
        const p = String(path || '').trim();
        if (!p) {
            throw Object.assign(new Error('path required'), { code: 'missing_path' });
        }
        const detail = await this.store.getDetail(p);
        if (!detail) {
            throw Object.assign(new Error('File not found'), { code: 'file_not_found' });
        }
        return detail;
    }

    /**
     * Abort: delegiert an Queue, Queue in der DB synchronisieren, danach refresh().
     * @returns {Promise<void>}
     */
    async abort() {
        this.queue.abort();
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
    }

    /**
     * Setzt alle error-Jobs zurück auf pending. Delegiert an Queue, Queue in der
     * DB synchronisieren, danach refresh().
     * @returns {Promise<number>} Anzahl der zurückgesetzten Jobs
     */
    async retryErrored() {
        const count = this.queue.retryErrored();
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
        return count;
    }

    /**
     * Entfernt einen pending-Job. Delegiert an Queue, danach refresh().
     * @param {string} id
     * @returns {Promise<object|null>} der entfernte Job (null, wenn nicht gefunden/nicht pending)
     */
    async removeJob(id) {
        const job = this.queue.remove(id);
        await this.refresh();
        return job;
    }

    /**
     * Leert die Processing-Queue: verwirft alle Jobs außer den laufenden
     * (processing), synchronisiert die Queue in der DB, danach refresh().
     * @returns {Promise<number>} Anzahl der verworfenen Jobs
     */
    async clearQueue() {
        const count = this.queue.clear();
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
        return count;
    }

    /**
     * Entfernt die Tombstones: `files`-Zeilen mit status 'deleted' (Whitelist-
     * gefiltert). Vor dem Löschen werden die zugehörigen Bild-Daten (DB-Zeilen +
     * Disk-Ordner) best-effort mit entfernt. Danach refresh() — der WS emittiert
     * pro Pfad ein `file:removed`-Event.
     * @returns {Promise<number>} Anzahl der gelöschten Zeilen
     */
    async deleteTombstones() {
        const whitelist = this.config.storage.whitelist;
        const paths = await this.store.listTombstonePaths(whitelist);
        for (const path of paths) {
            if (!this.images) continue;
            try {
                await this.images.deleteByFile(path);
            } catch (err) {
                this.logger.error(this.label, `tombstone: Bild-Cleanup fehlgeschlagen für ${path}`, { error: err.message });
            }
        }
        const count = await this.store.deleteTombstones(whitelist);
        await this.refresh();
        return count;
    }

    /**
     * Requeue: Datei erneut in die Queue (force=true → Processor verarbeitet
     * neu, auch wenn sie bereits `done` ist; Qdrant-Daten werden vor dem
     * Upsert via deleteBySource entfernt).
     * @param {string} path - relativer Dateipfad
     * @returns {Promise<object>} der neue Job
     * @throws {Error} `code: 'missing_path'` (leerer Pfad) oder
     *   `code: 'job_processing'` (Datei wird gerade verarbeitet)
     */
    async requeueFile(path) {
        const p = String(path || '').trim();
        if (!p) {
            throw Object.assign(new Error('path required'), { code: 'missing_path' });
        }
        const job = this.queue.enqueue(p, 'modify', { force: true });
        if (!job) {
            throw Object.assign(new Error('File is currently being processed'), { code: 'job_processing' });
        }
        await this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        await this.refresh();
        return job;
    }

    /**
     * Wird vom Router nach einer Config-Änderung aufgerufen.
     * - enabled=false → Watcher + Queue stoppen.
     * - enabled=true → starten (Initial-Scan).
     * - root geändert → Watcher neu starten (Initial-Scan auf neuem Root).
     * - dataDir geändert → Store auf neue Store-Datei umstellen (Runtime-Wechsel).
     * @param {{changed?: string[]}} [payload] - Config-Change-Payload
     * @returns {Promise<void>}
     */
    async onConfigChange(payload) {
        // Processor-Re-Creation zuerst (wirkt in ALLEN Zuständen, auch disabled/pre-start).
        // FileQueue liest this.processor erst zur Job-Start-Zeit → Reassignment wirkt
        // ab dem nächsten Job; laufende Jobs bleiben beim alten Processor.
        if (payload?.changed && (payload.changed.includes('storage') || payload.changed.includes('docling'))) {
            this.processor = this.createProcessor();
            this.queue.processor = this.processor;
        }

        // dataDir geändert → Store neu ausrichten (wirkt auch vor start()).
        if (payload?.changed?.includes('dataDir') && this.config.dataDir && typeof this.store.setPath === 'function') {
            const newPath = join(this.config.dataDir, 'files.json');
            this.store.setPath(newPath);
            this.logger.log(this.label, 'Store-Pfad gewechselt', { dataDir: this.config.dataDir, filePath: newPath });
        }

        if (!this._started) {
            await this.refresh();
            return;
        }

        const st = this.config.storage;
        const enabled = !!st.enabled;
        const root = st.root;

        if (!enabled) {
            this.stopWatcher();
            this.queue.stop();
            await this.refresh();
            return;
        }

        if (this._watcherRoot !== root) {
            this.restartWatcher();
        } else if (!this._watcherActive) {
            this.startWatcher();
        }

        await this.refresh();
    }

    /**
     * Startet den Watcher (Initial-Scan).
     */
    startWatcher() {
        if (this._watcherActive) return;
        this.watcher.start();
        this._watcherActive = true;
        this._watcherRoot = this.config.storage.root;
    }

    /**
     * Stoppt den Watcher.
     */
    stopWatcher() {
        if (!this._watcherActive) return;
        this.watcher.stop();
        this._watcherActive = false;
    }

    /**
     * Startet den Watcher neu (neuer Root → neue Instanz).
     */
    restartWatcher() {
        this.stopWatcher();
        this.watcher = this.watcherFactory(this.config);
        this.startWatcher();
    }

    /**
     * Leitet ein Watcher-Event an die Queue weiter.
     * @param {string} relPath
     * @param {'create'|'modify'|'delete'} event
     */
    enqueueEvent(relPath, event) {
        try {
            this.queue.enqueue(relPath, event);
        } catch (err) {
            this.logger.error(this.label, 'Enqueue fehlgeschlagen', { relPath, event, error: err.message });
        }
    }

    /**
     * Behandelt ein Queue-Change-Event: Processing-Events in das Log-System
     * + Queue in der DB synchronisieren + debounced Broadcast.
     * files-Zeile: enqueue/retry/retry-errored → pending; cancel/cancelled → pending;
     * start → processing; error → error (Processor schreibt nur Terminal-Status).
     * @param {string} type
     * @param {object} job
     */
    async onQueueChange(type, job) {
        if (type === 'start' || type === 'done' || type === 'error' || type === 'retry') {
            this.logger.log(this.label, `Job ${type}`, {
                id: job.id,
                path: job.path,
                event: job.event,
                retries: job.retries,
                error: job.error || undefined
            });
        }
        // files-Zeile auf den Job-Status setzen (pending/processing), damit die
        // UI den aktuellen Zustand sieht. Der Processor schreibt nur den
        // Terminal-Status (done/skipped/deleted); ohne diesen Schritt bleibt die
        // files-Zeile im alten Status (z. B. 'done') während der Job wartet/läuft.
        if (type === 'enqueue' || type === 'retry') {
            await this._markFileStatus(job, 'pending').catch((err) => {
                this.logger.error(this.label, `mark file status failed: ${err.message}`);
            });
        } else if (type === 'start') {
            await this._markFileStatus(job, 'processing').catch((err) => {
                this.logger.error(this.label, `mark file status failed: ${err.message}`);
            });
        } else if (type === 'retry-errored') {
            // Batch: alle jetzt-pending Jobs auf 'pending' setzen.
            for (const j of this.queue.list()) {
                if (j.status === 'pending') {
                    await this._markFileStatus(j, 'pending').catch((err) => {
                        this.logger.error(this.label, `mark file status failed: ${err.message}`);
                    });
                }
            }
        } else if (type === 'cancelled' || type === 'cancel') {
            // Abort: pending Job → pending (Skip-Delete: _markFileStatus skippt delete-Events)
            await this._markFileStatus(job, 'pending').catch((err) => {
                this.logger.error(this.label, `mark file status failed: ${err.message}`);
            });
        }
        // Job endgültig fehlgeschlagen → files-Zeile auf status 'error' setzen.
        // Der Processor macht bei Fehler KEINEN Store-Update (nur Success-Pfad) →
        // ohne diesen Schritt bleibt die files-Zeile im alten Status (z. B. 'done').
        if (type === 'error') {
            await this._markFileError(job).catch((err) => {
                this.logger.error(this.label, `mark file error failed: ${err.message}`);
            });
        }
        // Queue in der DB synchronisieren (fire-and-forget mit Catch).
        this._syncQueueToDb().catch((err) => {
            this.logger.error(this.label, `queue sync failed: ${err.message}`);
        });
        // Event-Handler (Emitter-Kontext) → refresh() fire-and-forget mit Catch.
        this.refresh().catch((err) => {
            this.logger.error(this.label, `refresh failed: ${err.message}`);
        });
    }

    /**
     * Setzt die files-Zeile eines endgültig fehlgeschlagenen Jobs auf status 'error'.
     * Der Processor aktualisiert die files-Tabelle nur im Success-Pfad; bei Fehler
     * würde die Zeile sonst im alten Status verharren. Merge-Semantik von
     * `store.upsert` erhält die übrigen Felder (size/mtime/chunkCount/…).
     * @param {object} job
     * @returns {Promise<void>}
     */
    async _markFileError(job) {
        if (!this._storeConnected) return; // DB down → kein Update (kein Crash)
        await this.store.upsert(job.path, {
            status: 'error',
            finishedAt: job.finishedAt || new Date().toISOString()
        });
    }

    /**
     * Setzt die files-Zeile eines Jobs auf den angegebenen Status (pending/processing).
     * - delete-Events werden übersprungen (Processor setzt 'deleted').
     * - `processing` → `startedAt` aus dem Job, `finishedAt`/`processedAt` zurücksetzen.
     * - `pending`    → `startedAt`/`finishedAt`/`processedAt` zurücksetzen.
     * Merge-Semantik von `store.upsert` erhält die übrigen Felder (size/mtime/…).
     * @param {object} job
     * @param {'pending'|'processing'} status
     * @returns {Promise<void>}
     */
    async _markFileStatus(job, status) {
        if (!this._storeConnected) return; // DB down → kein Update (kein Crash)
        if (job.event === 'delete') return; // delete-Events: Processor setzt 'deleted'
        const meta = { status, lastEvent: job.event };
        if (status === 'processing') {
            meta.startedAt = job.startedAt || new Date().toISOString();
        } else {
            meta.startedAt = null;
        }
        meta.finishedAt = null;
        meta.processedAt = null;
        // Datei existiert wieder (create/modify) → altes Tombstone entfernen.
        meta.deletedAt = null;
        await this.store.upsert(job.path, meta);
    }

    /**
     * Einmaliger Startup-Reset (nur beim ersten erfolgreichen DB-Connect):
     * - `files`:      alle `processing`-Zeilen → `pending`
     * - `file_queue`: alle `processing`-Jobs  → `paused`
     *
     * Hintergrund: Ein Server-Neustart tötet laufende Jobs. Ohne diesen Reset
     * würden die zugehörigen Zeilen für immer auf `processing` hängen bleiben
     * (der asynchrone Initial-Scan kann am DB-Connect vorbeilaufen und den
     * Status-Reset überspringen). Der Reset ist deterministisch und unabhängig
     * vom Scan-Timing.
     * @returns {Promise<void>}
     */
    async _resetProcessingOnStartup() {
        const filesReset = await this.store.setProcessingToPending();
        const queueReset = await this.queueStore.setProcessingToPaused();
        if (filesReset > 0 || queueReset > 0) {
            this.logger.log(this.label, 'Startup-Reset (processing → pending/paused)', {
                files: filesReset,
                queue: queueReset
            });
        }
    }

    /**
     * Einmalige Reconciliation (nur beim ersten erfolgreichen DB-Connect):
     * Dateien, die in der `files`-Tabelle einen aktiven Status haben
     * (pending/processing/done/skipped) aber NICHT mehr auf Disk existieren,
     * werden als `deleted` markiert (Tombstone) + Qdrant/Bilder aufgeräumt.
     *
     * Hintergrund: Ein Server-Neustart tötet die In-Memory-Queue. Delete-Jobs,
     * die noch pending waren, gehen verloren. Der Initial-Scan sieht die
     * gelöschten Files nicht mehr (sie existieren nicht auf Disk) → die
     * `files`-Zeilen würden für immer auf `pending`/`done` hängen bleiben.
     * Diese Reconciliation stellt deterministisch sicher, dass alle Files, die
     * nicht auf Disk existieren, den Status `deleted` erhalten.
     * @returns {Promise<void>}
     */
    async _reconcileDeletedFiles() {
        if (!this._storeConnected) return;
        // Auf den Initial-Scan warten (alle vorhandenen Files wurden gesehen),
        // damit wir keine Files fälschlich als fehlend markieren.
        if (this._watcherActive && typeof this.watcher.whenReady === 'function') {
            try {
                await this.watcher.whenReady();
            } catch { /* ignore */ }
        }
        const allFiles = await this.store.list();
        const root = this.config.storage.root;
        let reconciled = 0;
        for (const file of allFiles) {
            if (file.status === 'deleted') continue;
            const absPath = join(root, file.path);
            if (existsSync(absPath)) continue; // Datei existiert → kein Action
            // Datei fehlt auf Disk → Qdrant + Bilder aufräumen + Tombstone setzen.
            try {
                await this.qdrant?.deleteBySource(file.path);
            } catch (err) {
                this.logger.error(this.label, `reconcile: Qdrant-Cleanup fehlgeschlagen für ${file.path}`, { error: err.message });
            }
            try {
                await this.images?.deleteByFile(file.path);
            } catch (err) {
                this.logger.error(this.label, `reconcile: Bild-Cleanup fehlgeschlagen für ${file.path}`, { error: err.message });
            }
            await this.store.upsert(file.path, {
                status: 'deleted',
                deletedAt: new Date().toISOString(),
                lastEvent: 'delete',
                processedAt: null,
                startedAt: null,
                finishedAt: null,
                chunkCount: null,
                processingDurationMs: null,
                imageCount: null
            });
            reconciled++;
        }
        if (reconciled > 0) {
            this.logger.log(this.label, 'Reconciliation: fehlende Files als deleted markiert', { reconciled });
            await this.refresh();
        }
    }

    /**
     * Synchronisiert die In-Memory-Queue in die DB (Tabelle `file_queue`).
     * - Alle Jobs (pending/processing/error/done/cancelled) werden upsertet.
     * - Status-Mapping: cancelled → aborted, pending + paused → paused.
     * - Position: 1-basiert, Enqueue-Reihenfolge unter den aktiven Jobs.
     * - Verknüpfung: `file_id` → `files.id`. Vor dem Sync wird sichergestellt,
     *   dass für jeden Job-Pfad eine `files`-Zeile existiert (ensureIds).
     * @returns {Promise<void>}
     */
    async _syncQueueToDb() {
        if (!this._storeConnected) return; // DB down → kein Sync (kein Crash)
        // Lock: serialisiert die Syncs (verhindert Deadlocks bei konkurrierenden Transaktionen).
        const run = this._syncLock.then(async () => {
            const allJobs = this.queue.list();
            // done-Jobs aus der DB entfernen (nicht mehr in der Liste/DB behalten).
            const activeJobs = allJobs.filter((job) => job.status !== 'done');
            // files-Zeilen sicherstellen + IDs holen (relPath → files.id).
            const paths = activeJobs.map((job) => job.path);
            const idMap = typeof this.store.ensureIds === 'function'
                ? await this.store.ensureIds(paths)
                : {};
            const jobs = activeJobs.map((job) => ({
                id: job.id,
                fileId: idMap[job.path] ?? null,
                event: job.event,
                status: this._mapQueueStatus(job),
                position: this.queue.positionOf(job.id),
                retries: job.retries,
                error: job.error,
                enqueuedAt: job.enqueuedAt,
                startedAt: job.startedAt,
                finishedAt: job.finishedAt
            }));
            await this.queueStore.sync(jobs);
        });
        // Lock-Kette fortschreiben (auch bei Fehler → nächster Sync kann laufen).
        this._syncLock = run.catch(() => {});
        return run;
    }

    /**
     * Mappt den In-Memory-Status auf den DB-Status.
     * - cancelled → aborted
     * - pending + Queue pausiert → paused
     * - sonst: pending | processing | error
     * @param {object} job
     * @returns {string}
     */
    _mapQueueStatus(job) {
        if (job.status === 'cancelled') return 'aborted';
        if (job.status === 'pending' && this.queue.paused) return 'paused';
        return job.status;
    }
}

export { FileService };
