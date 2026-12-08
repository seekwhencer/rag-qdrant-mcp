import { readFile } from 'node:fs/promises';
import { noopLogger } from '../../Utils/logger.js';
import { broadcastToListeners } from '../../Utils/listeners.js';
import { buildAnalysisPrompt, parseAnalysis, tableToMarkdown } from '../VisionService.js';

const INDEX_TARGETS = ['description', 'table', 'both'];
const FALLBACK_DESCRIPTION_MAX_CHARS = 4000;
const SNAPSHOT_QUEUE_LIMIT = 200;
const REINDEX_BATCH = 20;
const RETRY_PROMPT_SUFFIX = '\n\nAntworte erneut nur mit gültigem JSON.';

/**
 * Bild-Analyse-Queue: Dispatcher + Worker über den DB-Zustand der Tabelle
 * `image_analyses` (Queue = DB-State, Plan-Abschnitt 4.1 — keine zweite
 * Job-Tabelle).
 *
 * - `start()`: Startup-Reset (`processing` → `pending`), Config-Change-Listener,
 *   Sweep-Timer (`analysisPollIntervalSec`), sofortiger erster Dispatch.
 * - `enqueueImages(path)`: Event-Trigger vom DoclingProcessor (Schritt 4) —
 *   legt pending-Zeilen für alle Bilder der Datei an (`ensureForFile`) und
 *   dispatcht sofort.
 * - Atomic Claim über `store.claimNext()` (bedingtes UPDATE); Concurrency wird
 *   pro Tick aus `vision.analysisConcurrency` gelesen (Muster `FileQueue`).
 * - Worker-Flow (Plan-Abschnitt 3): resolveByHash → Datei lesen → Größen-Guard
 *   (`analysisMaxImageBytes`) → `describeStructured` → `parseAnalysis`
 *   (1× Retry mit Nachweis-Prompt, dann Fallback Rohtext) → `markDone`
 *   (affectedRows 0 = Stale-Claim → Ergebnis verwerfen) → Qdrant-Index-Phase
 *   → `markIndexed`.
 * - Retry: Fehler → `retries++`; `retries < analysisMaxRetries` →
 *   `markPendingRetry` (Backoff `analysisRetryDelaySec`), sonst `markError`.
 * - Reindex-Pass (Sweep): `done` + `indexed_at IS NULL` → nur Qdrant-Teil aus
 *   DB-Daten (OHNE Vision-Call), danach `markIndexed`; Fehler → Backoff über
 *   `retry_at`, nach `analysisMaxRetries` → `markError` (Analyse-Daten bleiben).
 * - `skipped`: `analyzeImages=true` aber `vision.url`/`vision.model` leer →
 *   Zeile auf `skipped` (kein Retry, kein Sweep-Eingriff).
 * - Pause/Resume: Dispatcher stoppt, laufende Worker laufen zu Ende
 *   (Muster `FileQueue`); `stop()` gibt laufende Worker via AbortSignal frei.
 * - Broadcast-Grundlage (Muster `FileService`): `addListener(fn)`,
 *   debounced Broadcast (~100 ms), `getFreshSnapshot()`.
 * - Single-Events (WS-Protokoll, Plan 10.1): pro Status-Transition ein
 *   `{ type: 'analysis', data }`-Event (Zeile nach der Transition);
 *   Stale-Claim (Zeile zwischen Claim und Update gelöscht) →
 *   `{ type: 'analysis:removed', hash }`.
 *
 * Qdrant-Phase: ohne injizierten `qdrantService`+`embeddingsService` ist sie
 * ein No-Op — `indexed_at` bleibt dann NULL (die Zeile wird im Sweep als
 * Reindex-Kandidat geführt, bis die Services injiziert sind).
 */
class ImageAnalysisService {
    /**
     * @param {object} params
     * @param {Config} params.config - Config-Objekt mit `.vision`-Gruppe
     * @param {ImageAnalysisStore} params.imageAnalysisStore
     * @param {ImageStore} params.imageStore - resolveByHash (absPath + Metadaten)
     * @param {VisionService} params.visionService - describeStructured
     * @param {EmbeddingsService} [params.embeddingsService] - Qdrant-Phase (Schritt 6 final)
     * @param {QdrantService} [params.qdrantService] - Qdrant-Phase (Schritt 6 final)
     * @param {FileStore} [params.fileStore] - enqueueImages: Pfad → files.id
     * @param {object} [params.imageLinker] - Schritt 5: `{ resolveLinkedTextIds(analysis, context) }`
     * @param {Logger} [params.logger]
     * @param {number} [params.broadcastDebounceMs=100]
     */
    constructor({
        config,
        imageAnalysisStore,
        imageStore,
        visionService,
        embeddingsService = null,
        qdrantService = null,
        fileStore = null,
        imageLinker = null,
        logger,
        broadcastDebounceMs = 100
    } = {}) {
        if (!config || !config.vision) {
            throw new Error('ImageAnalysisService requires a config with a vision group');
        }
        if (!imageAnalysisStore) {
            throw new Error('ImageAnalysisService requires an imageAnalysisStore');
        }
        if (!imageStore) {
            throw new Error('ImageAnalysisService requires an imageStore');
        }
        if (!visionService) {
            throw new Error('ImageAnalysisService requires a visionService');
        }

        this.label = '[ImageAnalysis]';
        this.logger = logger || noopLogger();
        this.config = config;
        this.imageAnalysisStore = imageAnalysisStore;
        this.imageStore = imageStore;
        this.visionService = visionService;
        this.embeddingsService = embeddingsService;
        this.qdrantService = qdrantService;
        this.fileStore = fileStore;
        this.imageLinker = imageLinker;
        this.broadcastDebounceMs = broadcastDebounceMs;

        this.listeners = new Set();
        this.lastSnapshot = null;
        this._broadcastTimer = null;
        this._sweepTimer = null;
        this._configHandler = null;
        this._started = false;
        this.paused = false;
        this.stopped = false;

        /** @type {Set<string>} Hashes laufender Worker */
        this.active = new Set();
        /** @type {Map<string, AbortController>} Hash → Controller (für stop()) */
        this.activeControllers = new Map();
        /** Serialisiert Dispatches (claimNext ist atomic, aber Slots würden sonst überplant). */
        this._dispatchLock = Promise.resolve();
    }

    /**
     * Startet: Config-Listener, Startup-Reset, Sweep-Timer, erster Dispatch.
     * @returns {Promise<void>}
     */
    async start() {
        if (this._started) return;
        this._started = true;
        this.stopped = false;

        if (this.config.on) {
            this._configHandler = (payload) => this._onConfigChange(payload).catch((err) => {
                this.logger.error(this.label, `onConfigChange failed: ${err.message}`);
            });
            this.config.on('change', this._configHandler);
        }

        try {
            const reset = await this.imageAnalysisStore.resetProcessingToPending();
            if (reset > 0) {
                this.logger.log(this.label, `Startup-Reset (processing → pending): ${reset} Zeilen`);
            }
        } catch (err) {
            this.logger.error(this.label, `Startup-Reset fehlgeschlagen: ${err.message}`);
        }

        this._startSweepTimer();
        await this.dispatch();
        this.scheduleBroadcast();
    }

    /**
     * Stoppt: Timer + Listener räumen, laufende Worker bekommen AbortSignal
     * (axios `signal` läuft durch `describeStructured`). Abgebrochene Zeilen
     * gehen zurück nach `pending` (kein Datenverlust ohne Server-Neustart).
     * @returns {Promise<void>}
     */
    async stop() {
        this._started = false;
        this.stopped = true;
        this.paused = true;
        if (this._sweepTimer) {
            clearInterval(this._sweepTimer);
            this._sweepTimer = null;
        }
        if (this._configHandler && this.config.off) {
            this.config.off('change', this._configHandler);
            this._configHandler = null;
        }
        if (this._broadcastTimer) {
            clearTimeout(this._broadcastTimer);
            this._broadcastTimer = null;
        }
        for (const controller of this.activeControllers.values()) {
            controller.abort();
        }
        this.listeners.clear();
    }

    /**
     * Pause: Dispatcher stoppt, laufende Worker laufen zu Ende (Muster FileQueue).
     */
    pause() {
        this.paused = true;
        this.logger.log(this.label, 'Bild-Analyse pausiert');
        this.scheduleBroadcast();
    }

    /**
     * Resume: Dispatcher läuft weiter.
     */
    resume() {
        this.paused = false;
        this.logger.log(this.label, 'Bild-Analyse fortgesetzt');
        this.scheduleBroadcast();
        this.dispatch();
    }

    /**
     * Event-Trigger vom DoclingProcessor (Schritt 4, NACH `upsertBatch`):
     * legt pending-Zeilen für alle Bilder der Datei an und dispatcht sofort
     * (keine Wartezeit bis zum nächsten Sweep). `analyzeImages=false` → No-Op.
     * @param {string} path - relativer Dateipfad (identisch zu `files.path`)
     * @returns {Promise<number>} Anzahl neu angelegter Zeilen
     */
    async enqueueImages(path) {
        if (!this._analyzeEnabled()) return 0;
        if (!this.fileStore || typeof this.fileStore.ensureIds !== 'function') {
            this.logger.error(this.label, 'enqueueImages: kein fileStore injiziert — keine Zeilen angelegt', { path });
            return 0;
        }
        const idMap = await this.fileStore.ensureIds([path]);
        const fileId = idMap[path];
        if (!fileId) {
            this.logger.error(this.label, 'enqueueImages: keine files-Zeile für Pfad', { path });
            return 0;
        }
        const created = await this.imageAnalysisStore.ensureForFile(fileId, path);
        if (created > 0) {
            this.logger.log(this.label, `${created} Bild-Analysen eingereiht`, { path });
            this.scheduleBroadcast();
            await this.dispatch();
        }
        return created;
    }

    /**
     * Sweep (alle `analysisPollIntervalSec`): (a) Dispatch-Tick (claimNext
     * findet pending-Zeilen inkl. fälliger `retry_at`), (b) Reindex-Pass für
     * `done` + `indexed_at IS NULL`. Hängende `processing`-Zeilen werden NICHT
     * global resettet (das ist der Startup-Reset).
     * @returns {Promise<void>}
     */
    async sweep() {
        if (this.paused || this.stopped || !this._analyzeEnabled()) return;
        await this.dispatch();
        await this._reindexPass();
    }

    /**
     * Dispatcher (serialisiert): claimt bis zur freien Concurrency und startet
     * Worker. concurrency wird pro Tick aus der Config gelesen.
     * @returns {Promise<void>}
     */
    dispatch() {
        const run = this._dispatchLock
            .then(() => this._dispatchOnce())
            .catch((err) => {
                this.logger.error(this.label, `dispatch failed: ${err.message}`);
            });
        this._dispatchLock = run;
        return run;
    }

    /**
     * Baut den (slim) Snapshot: Stats + aktive Queue (processing zuerst).
     * @returns {Promise<object>}
     */
    async buildSnapshot() {
        const v = this.config.vision || {};
        const stats = { pending: 0, processing: 0, done: 0, error: 0, skipped: 0, tables: 0, images: 0 };
        let queue = [];
        let connected = true;
        try {
            Object.assign(stats, await this.imageAnalysisStore.stats());
            const active = await this.imageAnalysisStore.listActive(SNAPSHOT_QUEUE_LIMIT);
            queue = active.map((row) => ({
                hash: row.hash,
                path: row.path,
                imageName: row.imageName,
                page: row.page,
                status: row.status,
                retries: row.retries,
                error: row.error,
                enqueuedAt: row.createdAt,
                startedAt: null,
                finishedAt: null
            }));
        } catch (err) {
            connected = false;
            this.logger.error(this.label, `snapshot failed: ${err.message}`);
        }
        const snap = {
            ts: new Date().toISOString(),
            enabled: !!v.analyzeImages,
            paused: this.paused,
            concurrency: this._concurrency(),
            store: { connected },
            stats,
            queue
        };
        this.lastSnapshot = snap;
        return snap;
    }

    /**
     * Snapshot bauen + debounced Broadcast an alle Listener.
     * @returns {Promise<object>}
     */
    async refresh() {
        this.lastSnapshot = await this.buildSnapshot();
        this.scheduleBroadcast();
        return this.lastSnapshot;
    }

    /**
     * Debounced Broadcast (~100 ms): mehrere Changes → ein Broadcast.
     */
    scheduleBroadcast() {
        if (this._broadcastTimer) clearTimeout(this._broadcastTimer);
        this._broadcastTimer = setTimeout(async () => {
            this._broadcastTimer = null;
            try {
                const snap = await this.buildSnapshot();
                this.lastSnapshot = snap;
                this.broadcast(snap);
            } catch (err) {
                this.logger.error(this.label, `broadcast failed: ${err.message}`);
            }
        }, this.broadcastDebounceMs);
        if (this._broadcastTimer.unref) this._broadcastTimer.unref();
    }

    /**
     * An alle Listener broadcasten.
     * @param {object} snap
     */
    broadcast(snap) {
        this._sendRaw(JSON.stringify({ type: 'update', data: snap }));
    }

    /**
     * Rohes Payload an alle Listener senden (Fehler pro Listener isoliert).
     * @param {string} payload
     */
    _sendRaw(payload) {
        broadcastToListeners(this.listeners, payload, { logger: this.logger, label: this.label });
    }

    /**
     * Single-Analysis-Event emittieren (WS-Protokoll, Plan 10.1): Zeile nach
     * der Transition per `findByHash` nachladen → `{ type: 'analysis', data }`.
     * Zeile nicht mehr vorhanden (Stale-Claim / FK-CASCADE) →
     * `{ type: 'analysis:removed', hash }`. Best-Effort: Fehler beim Nachladen
     * werden geloggt und brechen den Aufrufer nicht ab.
     * @param {string} hash
     * @returns {Promise<void>}
     */
    async _emitAnalysis(hash) {
        let row;
        try {
            row = await this.imageAnalysisStore.findByHash(hash);
        } catch (err) {
            this.logger.error(this.label, `analysis-Event: findByHash fehlgeschlagen für ${hash}`, { error: err.message });
            return;
        }
        if (!row) {
            this._sendRaw(JSON.stringify({ type: 'analysis:removed', hash }));
            return;
        }
        this._sendRaw(JSON.stringify({ type: 'analysis', data: row }));
    }

    /**
     * Aktueller Snapshot (gecacht, falls vorhanden).
     * @returns {Promise<object>}
     */
    async getSnapshot() {
        return this.lastSnapshot || this.buildSnapshot();
    }

    /**
     * Frischer Snapshot für neue WS-Clients: baut IMMER neu aus dem Store.
     * @returns {Promise<object>}
     */
    async getFreshSnapshot() {
        const snap = await this.buildSnapshot();
        this.lastSnapshot = snap;
        return snap;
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
     * Bestimmt `linked_text_ids` für eine fertige Analyse (Worker-Schritt 5,
     * Plan §6b.2). Hook: wird `imageLinker` injiziert, delegiert dorthin;
     * sonst leeres Array. Fehler des Linkers sind best-effort (Log + []),
     * die Analyse schlägt dadurch nicht fehl.
     *
     * Implementiert durch `ImageLinker` (Schritt 5): direkte Referenzen
     * (referenced_image_ids) + Fallback auf Seitennachbarschaft
     * (±linkFallbackPages). Wiring: `new ImageLinker({ config, qdrant,
     * imageAnalysisStore?, imageStore? })` als Constructor-Option
     * `imageLinker` übergeben.
     *
     * @param {object|null} analysis - `{ description, isTable, tableJson }` (null = Fallback ohne Parse-Erfolg)
     * @param {object} context - `{ hash, fileId, path, page, caption }`
     * @returns {Promise<string[]>} Qdrant-Point-UUIDs der verknüpften Text-Chunks
     */
    async resolveLinkedTextIds(analysis, context) {
        if (this.imageLinker && typeof this.imageLinker.resolveLinkedTextIds === 'function') {
            try {
                const ids = await this.imageLinker.resolveLinkedTextIds(analysis, context);
                return Array.isArray(ids) ? ids : [];
            } catch (err) {
                this.logger.error(this.label, 'ImageLinker-Verknüpfung fehlgeschlagen — linked_text_ids bleibt leer', { error: err.message });
                return [];
            }
        }
        return [];
    }

    /**
     * Ein Tick: claimt bis zur freien Concurrency und startet Worker.
     * @returns {Promise<void>}
     */
    async _dispatchOnce() {
        if (this.stopped || this.paused || !this._analyzeEnabled()) return;
        const slots = Math.max(0, this._concurrency() - this.active.size);
        if (slots === 0) return;
        let claimed;
        try {
            claimed = await this.imageAnalysisStore.claimNext(slots);
        } catch (err) {
            this.logger.error(this.label, `claimNext failed: ${err.message}`);
            return;
        }
        if (claimed.length === 0) return;

        let contexts = new Map();
        try {
            contexts = await this.imageAnalysisStore.listContext(claimed.map((row) => row.hash));
        } catch (err) {
            this.logger.error(this.label, `listContext failed: ${err.message}`);
        }
        for (const row of claimed) {
            // Transition pending → processing melden, BEVOR der Worker startet
            // (deterministische Event-Reihenfolge pro Zeile).
            await this._emitAnalysis(row.hash);
            this._startWorker(row, contexts.get(row.hash) || {});
        }
        this.scheduleBroadcast();
    }

    /**
     * Startet einen Worker für eine geclampte Zeile (fire-and-forget; das Ende
     * dispatcht den nächsten Tick).
     * @param {object} row - geclampte Analyse-Zeile
     * @param {object} ctx - Datei-Kontext aus `listContext` ({ path })
     */
    _startWorker(row, ctx) {
        const controller = new AbortController();
        this.active.add(row.hash);
        this.activeControllers.set(row.hash, controller);
        Promise.resolve()
            .then(() => this._processRow(row, ctx, controller.signal))
            .catch((err) => {
                this.logger.error(this.label, `Worker-Flow unerwartet fehlgeschlagen für ${row.hash}`, { error: err.message });
            })
            .finally(() => {
                this.active.delete(row.hash);
                this.activeControllers.delete(row.hash);
                this.scheduleBroadcast();
                this.dispatch();
            });
    }

    /**
     * Worker-Flow für eine geclampte Zeile (Plan-Abschnitt 3, Schritte 1–8).
     * Fehler laufen über `_handleAnalysisError` (Retry/Backoff/markError);
     * Abbrüche (stop()) gehen die Zeile zurück nach `pending`.
     * @param {object} row
     * @param {object} ctx - { path } aus listContext
     * @param {AbortSignal} signal
     * @returns {Promise<void>}
     */
    async _processRow(row, ctx, signal) {
        const hash = row.hash;
        const store = this.imageAnalysisStore;
        try {
            if (!this._visionConfigured()) {
                await store.setStatus(hash, 'skipped');
                await this._emitAnalysis(hash);
                this.logger.log(this.label, 'Bild übersprungen — vision.url/vision.model nicht konfiguriert', { hash });
                return;
            }
            const resolved = await this.imageStore.resolveByHash(hash);
            if (!resolved) {
                await store.markError(hash, 'Bild nicht gefunden');
                await this._emitAnalysis(hash);
                this.logger.log(this.label, 'Bild nicht mehr vorhanden → error', { hash });
                return;
            }
            const context = {
                path: ctx.path ?? null,
                page: resolved.page ?? null,
                caption: resolved.caption ?? null
            };
            const buf = await readFile(resolved.absPath);
            const maxBytes = this._maxImageBytes();
            if (maxBytes > 0 && buf.length > maxBytes) {
                const mb = maxBytes / 1048576;
                await store.markError(hash, `Bild zu groß: ${(buf.length / 1048576).toFixed(1)} MB > ${mb} MB-Limit`);
                await this._emitAnalysis(hash);
                return;
            }
            const image = `data:${resolved.mimeType || 'image/png'};base64,${buf.toString('base64')}`;
            const result = await this._analyze(image, context, signal, row.analysisDetail);
            const linkedTextIds = await this.resolveLinkedTextIds(result.analysis, {
                hash,
                fileId: row.fileId,
                ...context
            });
            const affected = await store.markDone(hash, {
                description: result.description,
                isTable: result.isTable,
                tableJson: result.tableJson,
                linkedTextIds,
                model: this._visionModel()
            });
            // affected === 0 (Stale-Claim): findByHash findet die Zeile nicht
            // mehr → 'analysis:removed'.
            await this._emitAnalysis(hash);
            if (affected === 0) {
                this.logger.log(this.label, 'Stale-Claim: Zeile zwischen Claim und Update gelöscht → Ergebnis verworfen', { hash });
                return;
            }
            await this._indexPhase(
                { hash, description: result.description, isTable: result.isTable, tableJson: result.tableJson, linkedTextIds, ...context },
                { ...row, retries: 0 }
            );
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
                await this._requeueAborted(hash, row);
                return;
            }
            await this._handleAnalysisError(hash, row, err);
        }
    }

    /**
     * Vision-Call + Parse mit 1× Retry (Nachweis-Prompt) und Fallback
     * (Rohtext als description, is_table=false — kein Datenverlust).
     * @param {string} image - Data-URI
     * @param {object} context - { path, page, caption }
     * @param {AbortSignal} signal
     * @param {string} [detail] - Detailgrad für den Vision-Call
     *   ('standard'|'detailed'|'exhaustive'; aus `image_analyses.analysis_detail`,
     *   gesetzt bei der Re-Analyse)
     * @returns {Promise<{analysis: object|null, description: string, isTable: boolean, tableJson: object|null}>}
     */
    async _analyze(image, context, signal, detail) {
        const multipleTables = this._multipleTables();
        const raw = await this.visionService.describeStructured(image, { context, signal, detail });
        try {
            return this._toResult(parseAnalysis(raw, { multipleTables }));
        } catch {
            // Ungültiges JSON/Schema → 1× Retry mit Nachweis-Prompt, dann Fallback.
        }
        const retryRaw = await this.visionService.describeStructured(image, {
            prompt: this._retryPrompt(context),
            context,
            signal,
            detail
        });
        try {
            return this._toResult(parseAnalysis(retryRaw, { multipleTables }));
        } catch {
            return this._fallbackResult(retryRaw || raw);
        }
    }

    /**
     * Parse-Ergebnis (snake_case vom Modell) → Worker-Resultat (camelCase).
     * @param {object} analysis
     * @returns {object}
     */
    _toResult(analysis) {
        let tableJson = null;
        if (analysis.table !== undefined) tableJson = analysis.table ?? null;
        else if (analysis.tables !== undefined) tableJson = analysis.tables ?? null;
        return {
            analysis: { description: analysis.description, isTable: !!analysis.is_table, tableJson },
            description: analysis.description,
            isTable: !!analysis.is_table,
            tableJson
        };
    }

    /**
     * Fallback bei ungültigem JSON nach Retry: Rohtext (gekürzt) als
     * description, is_table=false.
     * @param {string} raw
     * @returns {object}
     */
    _fallbackResult(raw) {
        return {
            analysis: null,
            description: String(raw ?? '').trim().slice(0, FALLBACK_DESCRIPTION_MAX_CHARS),
            isTable: false,
            tableJson: null
        };
    }

    /**
     * Prompt für den Parse-Retry: derselbe Prompt wie describeStructured ihn
     * rendert, plus Nachweis-Hinweis auf gültiges JSON.
     * @param {object} context
     * @returns {string}
     */
    _retryPrompt(context) {
        const v = this.config.vision || {};
        const base = buildAnalysisPrompt({
            prompt: v.analysisPrompt,
            context,
            includeContext: v.analysisIncludeContext !== false,
            multipleTables: this._multipleTables()
        });
        return base + RETRY_PROMPT_SUFFIX;
    }

    /**
     * Qdrant-Index-Phase (Plan-Abschnitt 3, Schritte 7+8): gemäß
     * `analysisIndexTargets` Beschreibung (`kind: image_description`) und/oder
     * Tabellen-Markdown (`kind: image_table`) embedden + upserten; erst danach
     * `markIndexed`. Ohne qdrantService/embeddingsService: No-Op — `indexed_at`
     * bleibt NULL (Reindex-Kandidat im Sweep). Fehler → Retry über `retry_at`
     * (Status bleibt `done`), nach `analysisMaxRetries` → `markError`.
     * @param {object} data - { hash, description, isTable, tableJson, path, page, caption }
     * @param {object} row - Zeile für Fehler-Handling (retries-Basis)
     * @returns {Promise<void>}
     */
    async _indexPhase(data, row) {
        if (!this.qdrantService || !this.embeddingsService) return;
        try {
            await this._writePoints(data);
            await this.imageAnalysisStore.markIndexed(data.hash);
        } catch (err) {
            await this._handleIndexError(row, err);
        }
        this.scheduleBroadcast();
    }

    /**
     * Baut die Qdrant-Punkte aus dem Analyse-Ergebnis und upsertet sie.
     * Jeder Punkt trägt `kind` (`image_description`/`image_table`),
     * `image_hash`, `source`/`path`, `page_numbers`, `captions`,
     * `referenced_image_ids: []` (leer für Bild-Chunks) sowie
     * `linked_text_ids` (Payload-Entscheidung Schritt 6 — `ImageLinker` liest
     * zuerst den Payload, dann SQL). Leere Punktmengen (z. B.
     * targets='table' ohne Tabelle) sind ein erfolgreicher Abschluss der
     * Phase — `markIndexed` verhindert sonst eine Endlosschleife im
     * Reindex-Pass.
     * @param {object} data - { hash, description, isTable, tableJson, linkedTextIds?, path, page, caption }
     * @returns {Promise<void>}
     */
    async _writePoints(data) {
        const targets = this._indexTargets();
        const source = data.path || '';
        const basePayload = {
            source,
            path: source,
            page_numbers: data.page ? [data.page] : [],
            captions: data.caption ? [data.caption] : [],
            image_hash: data.hash,
            referenced_image_ids: [],
            linked_text_ids: Array.isArray(data.linkedTextIds) ? data.linkedTextIds : []
        };
        const points = [];
        if ((targets === 'both' || targets === 'description') && data.description) {
            points.push({
                ...basePayload,
                kind: 'image_description',
                text: data.description,
                vector: await this.embeddingsService.embed(data.description)
            });
        }
        if ((targets === 'both' || targets === 'table') && data.isTable && data.tableJson) {
            const markdown = this._tableMarkdown(data.tableJson);
            if (markdown) {
                points.push({
                    ...basePayload,
                    kind: 'image_table',
                    text: markdown,
                    vector: await this.embeddingsService.embed(markdown)
                });
            }
        }
        if (points.length === 0) return;
        await this.qdrantService.upsertBatch(points);
    }

    /**
     * Tabellen-JSON → Markdown: `{ title, headers, rows }` direkt; im
     * multiple-Modus liegt `tableJson` als Array von Tabellen oder als
     * `{ tables: [...] }` vor — beides wird joined.
     * @param {object|object[]} tableJson
     * @returns {string}
     */
    _tableMarkdown(tableJson) {
        if (!tableJson) return '';
        if (Array.isArray(tableJson)) {
            return tableJson.map((table) => tableToMarkdown(table)).filter(Boolean).join('\n\n');
        }
        if (typeof tableJson !== 'object') return '';
        if (Array.isArray(tableJson.tables)) {
            return tableJson.tables.map((table) => tableToMarkdown(table)).filter(Boolean).join('\n\n');
        }
        return tableToMarkdown(tableJson);
    }

    /**
     * Reindex-Pass (Sweep): `done` + `indexed_at IS NULL` → nur Qdrant-Teil
     * aus DB-Daten (OHNE Vision-Call), danach `markIndexed`. Zukünftiges
     * `retry_at` (Backoff aus fehlgeschlagenen Index-Versuchen) wird
     * übersprungen. Idempotent per Point-ID-Konvention von
     * `QdrantService.upsertBatch` (gleicher Text ⇒ gleiche Point-ID).
     * @returns {Promise<void>}
     */
    async _reindexPass() {
        if (!this.qdrantService || !this.embeddingsService) return;
        let candidates;
        try {
            candidates = await this.imageAnalysisStore.listReindexCandidates(REINDEX_BATCH);
        } catch (err) {
            this.logger.error(this.label, `listReindexCandidates failed: ${err.message}`);
            return;
        }
        if (candidates.length === 0) return;

        let contexts = new Map();
        try {
            contexts = await this.imageAnalysisStore.listContext(candidates.map((row) => row.hash));
        } catch (err) {
            this.logger.error(this.label, `listContext failed: ${err.message}`);
        }

        const now = Date.now();
        for (const row of candidates) {
            if (this.paused || this.stopped) break;
            if (row.retryAt && new Date(row.retryAt).getTime() > now) continue;
            const ctx = contexts.get(row.hash) || {};
            try {
                await this._writePoints({
                    hash: row.hash,
                    description: row.description,
                    isTable: row.isTable,
                    tableJson: row.tableJson,
                    linkedTextIds: row.linkedTextIds,
                    path: ctx.path ?? null,
                    page: ctx.page ?? null,
                    caption: ctx.caption ?? null
                });
                await this.imageAnalysisStore.markIndexed(row.hash);
                await this.imageAnalysisStore.setStatus(row.hash, 'done', { error: null, retryAt: null }).catch((err) => {
                    this.logger.error(this.label, `Reindex-Cleanup fehlgeschlagen für ${row.hash}`, { error: err.message });
                });
                this.logger.log(this.label, 'Reindex-Pass: Qdrant-Upsert erfolgreich', { hash: row.hash });
            } catch (err) {
                await this._handleIndexError(row, err);
            }
        }
        this.scheduleBroadcast();
    }

    /**
     * Analyse-Fehler: Retry-Zähler erhöhen; unterhalb `analysisMaxRetries` →
     * `markPendingRetry` (Backoff `analysisRetryDelaySec`), sonst `markError`.
     * @param {string} hash
     * @param {object} row
     * @param {Error} err
     * @returns {Promise<void>}
     */
    async _handleAnalysisError(hash, row, err) {
        const message = err?.message || 'Analyse fehlgeschlagen';
        const retries = (row.retries || 0) + 1;
        const maxRetries = this._maxRetries();
        try {
            if (retries < maxRetries) {
                const retryAt = new Date(Date.now() + this._retryDelaySec() * 1000);
                await this.imageAnalysisStore.markPendingRetry(hash, retries, retryAt);
                this.logger.log(this.label, `Analyse-Fehler — Retry ${retries}/${maxRetries} geplant`, { hash, error: message });
            } else {
                await this.imageAnalysisStore.markError(hash, message);
                this.logger.error(this.label, 'Analyse endgültig fehlgeschlagen', { hash, error: message });
            }
        } catch (storeErr) {
            this.logger.error(this.label, `Fehler-Status konnte nicht gesetzt werden für ${hash}`, { error: storeErr.message });
        }
        await this._emitAnalysis(hash);
        this.scheduleBroadcast();
    }

    /**
     * Index-Fehler (Worker- oder Reindex-Phase): Status bleibt `done`
     * (Analyse-Daten bleiben erhalten), `retries`/`retry_at` bekommen Backoff;
     * nach `analysisMaxRetries` → `markError('Qdrant-Index fehlgeschlagen')`.
     * @param {object} row
     * @param {Error} err
     * @returns {Promise<void>}
     */
    async _handleIndexError(row, err) {
        const hash = row.hash;
        const message = err?.message || 'Qdrant-Upsert fehlgeschlagen';
        const retries = (row.retries || 0) + 1;
        const maxRetries = this._maxRetries();
        try {
            if (retries < maxRetries) {
                const retryAt = new Date(Date.now() + this._retryDelaySec() * 1000);
                await this.imageAnalysisStore.setStatus(hash, 'done', { retries, retryAt, error: message });
                this.logger.log(this.label, `Index-Fehler — Retry ${retries}/${maxRetries} geplant`, { hash, error: message });
            } else {
                await this.imageAnalysisStore.markError(hash, 'Qdrant-Index fehlgeschlagen');
                this.logger.error(this.label, 'Qdrant-Index endgültig fehlgeschlagen — Analyse-Daten bleiben erhalten', { hash, error: message });
                await this._emitAnalysis(hash);
            }
        } catch (storeErr) {
            this.logger.error(this.label, `Index-Fehler-Status konnte nicht gesetzt werden für ${hash}`, { error: storeErr.message });
        }
    }

    /**
     * Abort (stop()): Zeile zurück nach `pending` (retries unverändert,
     * retry_at=NULL → sofort wieder claimbar). Best-Effort: schlägt der
     * DB-Write fehl, greift beim nächsten Server-Start der Startup-Reset.
     * @param {string} hash
     * @param {object} row
     * @returns {Promise<void>}
     */
    async _requeueAborted(hash, row) {
        try {
            await this.imageAnalysisStore.markPendingRetry(hash, row.retries || 0, null);
            this.logger.log(this.label, 'Worker abgebrochen — Zeile zurück in pending', { hash });
        } catch (err) {
            this.logger.error(this.label, `Re-Queue nach Abort fehlgeschlagen für ${hash}`, { error: err.message });
        }
        await this._emitAnalysis(hash);
        this.scheduleBroadcast();
    }

    /**
     * Config-Change (vision-Gruppe): Sweep-Timer neu starten (Intervall kann
     * gewechselt haben), broadcasten, bei laufendem Betrieb sofort dispatchen.
     * @param {{changed?: string[]}} [payload]
     * @returns {Promise<void>}
     */
    async _onConfigChange(payload) {
        if (!payload?.changed?.includes('vision')) return;
        this._startSweepTimer();
        this.scheduleBroadcast();
        if (this._started && !this.paused && !this.stopped) {
            await this.dispatch();
        }
    }

    /**
     * Sweep-Timer (re-)starten — Intervall live aus `analysisPollIntervalSec`.
     */
    _startSweepTimer() {
        if (this._sweepTimer) clearInterval(this._sweepTimer);
        const intervalMs = this._pollIntervalSec() * 1000;
        this._sweepTimer = setInterval(() => {
            this.sweep().catch((err) => {
                this.logger.error(this.label, `sweep failed: ${err.message}`);
            });
        }, intervalMs);
        if (this._sweepTimer.unref) this._sweepTimer.unref();
    }

    /**
     * Opt-in-Schalter `vision.analyzeImages` (Default false).
     * @returns {boolean}
     */
    _analyzeEnabled() {
        return this.config.vision?.analyzeImages === true;
    }

    /**
     * Vision-Endpunkt konfiguriert (url + model)? Sonst → Status `skipped`.
     * @returns {boolean}
     */
    _visionConfigured() {
        const v = this.config.vision || {};
        return String(v.url || '').trim() !== '' && String(v.model || '').trim() !== '';
    }

    /**
     * Eingesetztes Vision-Modell (für `markDone`).
     * @returns {string|null}
     */
    _visionModel() {
        const model = String(this.config.vision?.model || '').trim();
        return model || null;
    }

    /**
     * Parallele Worker pro Tick (pro Tick aus Config gelesen).
     * @returns {number}
     */
    _concurrency() {
        const n = Math.floor(Number(this.config.vision?.analysisConcurrency));
        return Number.isFinite(n) && n >= 1 ? n : 1;
    }

    /**
     * Sweep-Intervall in Sekunden.
     * @returns {number}
     */
    _pollIntervalSec() {
        const n = Math.floor(Number(this.config.vision?.analysisPollIntervalSec));
        return Number.isFinite(n) && n >= 1 ? n : 10;
    }

    /**
     * Retries pro Bild.
     * @returns {number}
     */
    _maxRetries() {
        const n = Math.floor(Number(this.config.vision?.analysisMaxRetries));
        return Number.isFinite(n) && n >= 0 ? n : 3;
    }

    /**
     * Retry-Verzögerung in Sekunden.
     * @returns {number}
     */
    _retryDelaySec() {
        const n = Number(this.config.vision?.analysisRetryDelaySec);
        return Number.isFinite(n) && n >= 0 ? n : 10;
    }

    /**
     * Payload-Limit pro Bild in Bytes (Config-Wert ist MB, Default 20).
     * Ungültig/≤0 → kein Limit.
     * @returns {number}
     */
    _maxImageBytes() {
        const mb = Number(this.config.vision?.analysisMaxImageBytes);
        if (!Number.isFinite(mb) || mb <= 0) return 0;
        return Math.floor(mb * 1024 * 1024);
    }

    /**
     * Was wird in Qdrant indexiert: description | table | both.
     * @returns {string}
     */
    _indexTargets() {
        const targets = this.config.vision?.analysisIndexTargets;
        return INDEX_TARGETS.includes(targets) ? targets : 'both';
    }

    /**
     * Mehrere Tabellen pro Bild extrahieren (tables[]-Variante).
     * @returns {boolean}
     */
    _multipleTables() {
        return this.config.vision?.analysisMultipleTables === true;
    }
}

export { ImageAnalysisService };