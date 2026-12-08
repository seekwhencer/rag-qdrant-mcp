import axios from 'axios';
import { stat, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { FileProcessor } from './FileProcessor.js';
import { normalizeUrl } from '../../Utils/url.js';
import { extractReferencedImageIds } from '../Image/ImageLinker.js';

/**
 * MIME-Typ → Dateierweiterung (sonst `bin`).
 * @param {string} mime
 * @returns {string}
 */
function extFromMime(mime) {
    switch (mime) {
        case 'image/png': return 'png';
        case 'image/jpeg': return 'jpg';
        case 'image/gif': return 'gif';
        case 'image/webp': return 'webp';
        case 'image/bmp': return 'bmp';
        default: return 'bin';
    }
}


/**
 * Klassifiziert docling-Fehler: 4xx (außer 408/429) → noRetry (FileQueue: kein Retry).
 * Gemeinsam für sync- und async-Pfad (chunkAsync ruft ebenfalls auf).
 * @param {Error} err
 * @returns {Error} derselbe error-Objekt (mit noRetry gesetzt, falls zutreffend)
 */
function classifyDoclingError(err) {
    const status = err?.response?.status;
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        err.noRetry = true;
    }
    // FileQueue verbraucht err.noRetry: kein Retry, Job endet sofort als error (handleJobError in FileQueue.js).
    return err;
}

/**
 * Echte Verarbeitung: docling-Chunking → Embeddings → Qdrant.
 *
 * - create/modify → Store-Update (size + status processing, docling-Felder reset) →
 *   chunk() (docling) → Bilder extrahieren + speichern (optional) →
 *   deleteBySource (Orphan-Schutz) → pro Chunk embed() → einen einzigen upsertBatch
 *   (Fallback: Batches à config.docling.batchSize) → Store-Update (status done, chunkCount, imageCount)
 * - Abort/Error mid-Loop → im Batch-Fallback (> 1 Batch) best-effort deleteBySource im
 *   catch (Cleanup-Fehler werden geloggt, nie rethrown; Original-Fehler immer rethrown);
 *   im Normalfall (ein einziger Upsert) wurde kein Punkt geschrieben → kein Cleanup
 * - Size wird VOR docling geschrieben → UI zeigt echte Größe, auch bei docling-Fehler
 *   (sonst size=NULL → "0 Bytes"); docling-Ergebnisse sind das Update danach.
 * - delete → deleteBySource (Chunks entfernen) → images.deleteByFile (optional) →
 *   markDeleted (Tombstone, geerbt)
 * - Race: File während Processing gelöscht (ENOENT) → wie delete behandeln
 * - Size-Limit: File > maxFileSizeMb → skipped (kein Fehler) — Inklusiv-Cleanup:
 *   Qdrant-Chunks + Bilder (optional) werden VOR dem Store-Upsert entfernt (status='skipped', chunkCount=0, imageCount=null)
 * - Abort: AbortSignal wird an axios übergeben + zwischen Chunks geprüft
 * - 4xx (außer 408/429) → err.noRetry = true (FileQueue: direkt error, kein Retry)
 * - Opt-in Async-Pfad (`docling.async === true`, Default false): POST task → Poll →
 *   Result; dieselbe `{ chunks, document }`-Shape; 4xx → noRetry (siehe chunkAsync)
 * - Bild-Extraktion ist optional (ImageStore injiziert + `docling.extractImages !== false`);
 *   `images.save()` wirft → Job-Retry (Qdrant ist zu diesem Zeitpunkt noch nicht angefasst)
 * - Text-Chunks tragen `referenced_image_ids` (image_hash-Werte aus Bild-Referenzen im
 *   Chunk-Text — Plan §6b.1): `knownNames` = echte Bild-Namen aus `ImageStore.list(path)`,
 *   ohne ImageStore/Fehler greift das Default-Namesschema der Pipeline (`image_N.<ext>`).
 *   Keine Referenz → leeres Array. Das Durchreichen nach Qdrant ist ein späterer Schritt.
 * - Bild-Analyse-Enqueue (Opt-in `vision.analyzeImages`): `imageAnalysisService.enqueueImages(path)`
 *   am ENDE des Success-Pfads, NACH `upsertBatch()` — Race-Schutz (Plan §2.1): ein schneller
 *   Vision-Call darf keinen Qdrant-Punkt schreiben, den `deleteBySource` unmittelbar danach
 *   wieder löscht. Best-Effort (Fehler → Log; der Sweep findet Bilder ohne Analyse-Zeile).
 */
class DoclingProcessor extends FileProcessor {
    /**
     * @param {object} params
     * @param {object} params.config - Config-Objekt mit `.storage` + `.docling`-Gruppe
     * @param {object} params.store - FileStore (upsert)
     * @param {object} params.embeddings - EmbeddingsService (embed)
     * @param {object} params.qdrant - QdrantService (upsertBatch, deleteBySource)
     * @param {object} [params.images] - ImageStore (save, deleteByFile, list) — optional, Bild-Extraktion + knownNames
     * @param {object} [params.imageAnalysisService] - ImageAnalysisService (enqueueImages) — optional, Bild-Analyse-Enqueue (Plan §2.1)
     * @param {object} [params.imageLinker] - ImageLinker (extractReferencedImageIds) — optional; ohne Injektion greift der Standalone-Export
     * @param {Logger} [params.logger]
     */
    constructor({ config, store, embeddings, qdrant, images, imageAnalysisService, imageLinker, logger } = {}) {
        super({ config, store, logger });
        if (!embeddings || typeof embeddings.embed !== 'function') {
            throw new Error('DoclingProcessor requires an embeddings service with an embed method');
        }
        if (!qdrant || typeof qdrant.upsertBatch !== 'function' || typeof qdrant.deleteBySource !== 'function') {
            throw new Error('DoclingProcessor requires a qdrant service with upsertBatch and deleteBySource methods');
        }
        this.label = '[DoclingProcessor]';
        this.embeddings = embeddings;
        this.qdrant = qdrant;
        // Bild-Extraktion ist optional: ungültiges ImageStore-Objekt → Log + deaktiviert
        // (Chunking läuft weiter, kein Throw wie bei embeddings/qdrant).
        if (images && typeof images.save !== 'function') {
            this.logger.error(this.label, 'Ungültiges images-Objekt (save fehlt) — Bild-Extraktion deaktiviert');
            images = undefined;
        }
        this.images = images;
        this.imageAnalysisService = imageAnalysisService || null;
        this.imageLinker = imageLinker || null;
    }

    /** Config wird pro Job gelesen → Änderungen wirken ohne Neustart. */
    get doclingConfig() {
        return this.config.docling;
    }

    /**
     * Verarbeitet einen Job.
     * @param {object} job
     * @param {AbortSignal} [signal]
     * @param {(line: string) => void} [progress]
     * @returns {Promise<object>}
     */
    async process(job, signal, progress) {
        const startedAt = new Date().toISOString();
        if (job.event === 'delete') return this.processDelete(job, signal, progress);
        return this.processUpsert(job, signal, progress, { startedAt });
    }

    /** delete: Chunks aus Qdrant entfernen + Bilder löschen (optional) + Tombstone (geerbt). */
    async processDelete(job, signal, progress) {
        progress?.('Chunks aus Qdrant entfernen…');
        await this.qdrant.deleteBySource(job.path);
        await this.images?.deleteByFile(job.path);
        const entry = await this.markDeleted(job);
        progress?.('Tombstone gesetzt');
        this.logger.log(this.label, 'File gelöscht (Docling)', { path: job.path });
        return { status: 'deleted', path: job.path, event: job.event, size: null, entry };
    }

    /** create/modify: chunk → Orphan-Schutz → embed (pro Chunk, mit referenced_image_ids) → ein upsertBatch → Store-Update → enqueueImages (Race-Schutz §2.1). */
    async processUpsert(job, signal, progress, { startedAt } = {}) {
        const t0 = Date.now();
        progress?.(`Starte Verarbeitung (${job.event})`);
        let stats;
        try {
            stats = await stat(this.resolvePath(job));
        } catch (err) {
            if (err.code === 'ENOENT') return this.processDelete(job, signal, progress);
            throw err;
        }

        // Skip: Datei bereits `done` im Store + mtime unverändert → keine doppelte Verarbeitung.
        // `job.force` (Requeue aus der UI) → Skip überspringen: Qdrant-Daten werden
        // unten via deleteBySource entfernt und die Datei wird neu verarbeitet.
        try {
            const existing = await this.store.get(job.path);
            if (!job.force && existing && existing.status === 'done' && existing.mtime === stats.mtime.toISOString()) {
                progress?.('Übersprungen (bereits verarbeitet, mtime unverändert)');
                this.logger.log(this.label, 'File übersprungen (bereits done)', { path: job.path, mtime: stats.mtime.toISOString() });
                return { status: 'skipped', path: job.path, event: job.event, size: stats.size, entry: existing };
            }
        } catch {
            // Store nicht erreichbar → weiterverarbeiten (kein Skip).
        }

        const maxBytes = (this.config.storage.maxFileSizeMb ?? Infinity) * 1024 * 1024;
        if (stats.size > maxBytes) {
            await this.qdrant.deleteBySource(job.path);
            await this.images?.deleteByFile(job.path);
            const entry = await this.store.upsert(job.path, {
                size: stats.size,
                mtime: stats.mtime.toISOString(),
                ctime: stats.ctime.toISOString(),
                status: 'skipped',
                lastEvent: job.event,
                startedAt,
                finishedAt: new Date().toISOString(),
                chunkCount: 0,
                imageCount: null
            });
            progress?.('File übersprungen (zu groß)');
            this.logger.log(this.label, 'File übersprungen (zu groß)', {
                path: job.path,
                size: stats.size,
                maxFileSizeMb: this.config.storage.maxFileSizeMb
            });
            return { status: 'skipped', path: job.path, event: job.event, size: stats.size, entry };
        }

        // Vor docling: Datei mit echter Größe + Status 'processing' in der DB
        // anlegen/aktualisieren. So zeigt die UI die korrekte Größe, auch wenn
        // docling fehlschlägt (sonst size=NULL → "0 Bytes"). Die docling-Ergebnisse
        // (chunkCount/imageCount/duration) werden unten im Success-Pfad aktualisiert.
        // Nicht fatal: ein DB-Down darf die Verarbeitung nicht blockieren.
        try {
            await this.store.upsert(job.path, {
                size: stats.size,
                mtime: stats.mtime.toISOString(),
                ctime: stats.ctime.toISOString(),
                status: 'processing',
                lastEvent: job.event,
                startedAt,
                finishedAt: null,
                processedAt: null,
                deletedAt: null,
                chunkCount: null,
                imageCount: null,
                processingDurationMs: null
            });
        } catch (err) {
            this.logger.error(this.label, 'Store-Update vor docling fehlgeschlagen (weiterverarbeitet)', { path: job.path, error: err.message });
        }

        progress?.('Chunking (docling)…');
        const { chunks, document } = await this.chunk(job, signal);
        progress?.(`${chunks.length} Chunks gefunden`);

        // NEU: Bilder extrahieren + speichern (vor Qdrant: save-Fehler → Retry, kein Teilstand).
        let imageCount = 0;
        if (this.images && this.doclingConfig.extractImages !== false) {
            const images = this.extractImages(document);
            progress?.(`${images.length} Bilder extrahiert`);
            if (images.length) {
                await this.images.save(job.path, images);
                imageCount = images.length;
                progress?.('Bilder gespeichert');
            }
        }

        await this.qdrant.deleteBySource(job.path);

        // referenced_image_ids (Plan §6b.1): echte Bild-Namen aus dem ImageStore
        // als knownNames (exakter Abgleich); ohne ImageStore/list-Fehler greift
        // das Default-Namesschema der Pipeline (`image_N.<ext>`).
        const knownImageNames = await this._knownImageNames(job.path);

        // Points sammeln (Embed pro Chunk, Fortschritt/Abbruch unverändert)
        const batchSize = this.doclingConfig.batchSize ?? 150;
        const points = [];
        for (let i = 0; i < chunks.length; i++) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            progress?.(`Embedding Chunk ${i + 1}/${chunks.length}…`);
            const vector = await this.embeddings.embed(chunks[i].text);
            // Upsert-Progress wird NUR einmal am Ende geloggt (1 Call pro Datei)
            points.push({
                vector,
                text: chunks[i].text,
                path: job.path,
                source: job.path,
                headings: chunks[i].headings,
                page_numbers: chunks[i].page_numbers,
                chunk_index: chunks[i].chunk_index,
                captions: chunks[i].captions,
                referenced_image_ids: this._extractReferencedImageIds(chunks[i].text, job.path, knownImageNames)
            });
        }

        // 1 Upsert pro Datei (Fallback: Batches à batchSize)
        if (points.length > 0) {
            progress?.(`Upsert in Qdrant (${points.length} Chunks)…`);
            try {
                for (let i = 0; i < points.length; i += batchSize) {
                    await this.qdrant.upsertBatch(points.slice(i, i + batchSize));
                }
            } catch (err) {
                // Best-effort Cleanup NUR im Batch-Fallback (> 1 Batch) — sonst
                // (Normalfall, ein einziger Upsert) wurden ohnehin keine Points geschrieben.
                if (points.length > batchSize) {
                    try {
                        await this.qdrant.deleteBySource(job.path);
                    } catch (cleanupErr) {
                        this.logger.error(this.label, 'Cleanup (deleteBySource) im Fehler-Pfad fehlgeschlagen', { path: job.path, error: cleanupErr.message });
                    }
                }
                throw err;
            }
        }

        const entry = await this.store.upsert(job.path, {
            size: stats.size,
            mtime: stats.mtime.toISOString(),
            ctime: stats.ctime.toISOString(),
            status: 'done',
            lastEvent: job.event,
            processedAt: new Date().toISOString(),
            startedAt,
            finishedAt: new Date().toISOString(),
            chunkCount: chunks.length,
            imageCount,
            processingDurationMs: Date.now() - t0
        });

        // Race-Schutz (Plan §2.1): enqueueImages erst NACH upsertBatch — ein
        // schneller Vision-Call darf keinen Qdrant-Punkt schreiben, den
        // deleteBySource unmittelbar danach wieder löscht. Best-Effort: Fehler
        // werden geloggt (der Sweep findet Bilder ohne Analyse-Zeile nach).
        if (this.config.vision?.analyzeImages === true &&
            this.imageAnalysisService &&
            typeof this.imageAnalysisService.enqueueImages === 'function') {
            try {
                await this.imageAnalysisService.enqueueImages(job.path);
            } catch (err) {
                this.logger.error(this.label, 'enqueueImages fehlgeschlagen — Bild-Analyse wird vom Sweep nachgeholt', { path: job.path, error: err.message });
            }
        }

        progress?.('Fertig');
        this.logger.log(this.label, 'File verarbeitet (Docling)', { path: job.path, event: job.event, size: stats.size, chunks: chunks.length, images: imageCount });
        return { status: 'done', path: job.path, event: job.event, size: stats.size, entry };
    }

    /**
     * Echte Bild-Namen einer Datei (`ImageStore.list`) — `knownNames` für die
     * Referenz-Extraktion (exakter Abgleich). Ohne ImageStore oder bei Fehler
     * → `null` (Default-Namesschema der Pipeline `image_N.<ext>`).
     * @param {string} path - relativer Dateipfad
     * @returns {Promise<Set<string>|null>}
     */
    async _knownImageNames(path) {
        if (!this.images || typeof this.images.list !== 'function') return null;
        try {
            const rows = await this.images.list(path);
            const names = (Array.isArray(rows) ? rows : [])
                .map((img) => img?.name)
                .filter(Boolean);
            return new Set(names);
        } catch (err) {
            this.logger.error(this.label, 'images.list fehlgeschlagen — Default-Namesschema für Referenz-Extraktion', { path, error: err.message });
            return null;
        }
    }

    /**
     * Bild-Referenzen (image_hash-Werte) aus Chunk-Text extrahieren
     * (Plan §6b.1). Präferiert den injizierten `imageLinker`; ohne Injektion
     * greift der Standalone-Export. Fehler → leeres Array (Best-Effort: der
     * Job darf nicht wegen Link-Metadaten fehlschlagen).
     * @param {string} text - Chunk-Text (Markdown)
     * @param {string} path - relativer Dateipfad
     * @param {Set<string>|null} knownNames - echte Bild-Namen (oder null = Default-Schema)
     * @returns {string[]} image_hash-Werte, dedupliziert, in Referenz-Reihenfolge
     */
    _extractReferencedImageIds(text, path, knownNames) {
        try {
            if (this.imageLinker && typeof this.imageLinker.extractReferencedImageIds === 'function') {
                return this.imageLinker.extractReferencedImageIds(text, path, knownNames);
            }
            return extractReferencedImageIds(text, path, knownNames);
        } catch (err) {
            this.logger.error(this.label, 'Referenz-Extraktion fehlgeschlagen — referenced_image_ids leer', { path, error: err.message });
            return [];
        }
    }

    /**
     * docling-Chunking via multipart POST. 4xx (außer 408/429) → noRetry.
     * Bei `extractImages !== false` werden zusätzlich die Bild-Felder gesendet
     * (Chunks UND konvertiertes Dokument in einer Response).
     * Zweifach je nach config.docling.async: sync (POST /v1/chunk/hybrid/file)
     * oder opt-in Async (POST /v1/chunk/hybrid/file/async → Poll → Result).
     * @param {object} job
     * @param {AbortSignal} [signal]
     * @returns {Promise<{chunks: object[], document: object|null}>}
     */
    async chunk(job, signal) {
        if (this.doclingConfig?.async === true) return this.chunkAsync(job, signal);

        const { url, apiKey, timeoutSec } = this.doclingConfig;
        const base = normalizeUrl(url);

        const form = await this.buildChunkForm(job);

        try {
            const res = await axios.post(`${base}/v1/chunk/hybrid/file`, form, {
                headers: apiKey ? { 'X-Api-Key': apiKey } : {},
                timeout: timeoutSec * 1000,
                signal
            });
            return {
                chunks: res.data?.chunks || [],
                document: res.data?.documents?.[0]?.content || null
            };
        } catch (err) {
            throw classifyDoclingError(err);
        }
    }

    /**
     * Opt-in Async-Chunking-Pfad (`docling.async === true`): POST task → Poll → Result.
     * Selbe `{ chunks, document }`-Shape wie der Sync-Pfad. 4xx (außer 408/429) → noRetry.
     * @param {object} job
     * @param {AbortSignal} [signal]
     * @returns {Promise<{chunks: object[], document: object|null}>}
     */
    async chunkAsync(job, signal) {
        const { url, apiKey, timeoutSec } = this.doclingConfig;
        const base = normalizeUrl(url);

        const form = await this.buildChunkForm(job);

        try {
            const res = await axios.post(`${base}/v1/chunk/hybrid/file/async`, form, {
                headers: apiKey ? { 'X-Api-Key': apiKey } : {},
                timeout: timeoutSec * 1000,
                signal
            });
            const taskId = res?.data?.task_id;
            if (!taskId) throw new Error('docling async: task_id missing in response');

            const deadline = Date.now() + timeoutSec * 1000;
            let consecutiveFailures = 0;
            let status = null;
            while (true) {
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

                const remaining = deadline - Date.now();
                if (remaining <= 0) throw new Error(`docling async: timeout nach ${timeoutSec}s`);

                const waitSec = Math.max(1, Math.floor(remaining / 1000));

                let pollData = null;
                try {
                    const pollRes = await axios.get(`${base}/v1/status/poll/${taskId}?wait=${waitSec}`, {
                        headers: apiKey ? { 'X-Api-Key': apiKey } : {},
                        timeout: waitSec * 1000 + 5000,
                        signal
                    });
                    pollData = pollRes?.data ?? null;
                    status = pollData?.task_status;
                } catch (err) {
                    if (signal?.aborted || err?.name === 'AbortError') throw new DOMException('Aborted', 'AbortError');
                    consecutiveFailures += 1;
                    if (consecutiveFailures >= 3) throw classifyDoclingError(err);
                    const remainingNow = deadline - Date.now();
                    if (remainingNow <= 0) throw new Error(`docling async: timeout nach ${timeoutSec}s`);
                    await this.sleep(Math.min(5000, remainingNow), signal);
                    continue;
                }

                if (status === 'success') break;
                if (status === 'failure') {
                    const detail = pollData?.error_message || pollData?.failure?.message || '';
                    throw new Error(`docling async: task fehlgeschlagen${detail ? ': ' + detail : ''}`);
                }
                // pending / started / unbekannt
                const remaining2 = deadline - Date.now();
                if (remaining2 <= 0) throw new Error(`docling async: timeout nach ${timeoutSec}s`);
                await this.sleep(Math.min(5000, remaining2), signal);
            }

            try {
                const resultRes = await axios.get(`${base}/v1/result/${taskId}`, {
                    headers: apiKey ? { 'X-Api-Key': apiKey } : {},
                    timeout: timeoutSec * 1000,
                    signal
                });
                const data = resultRes?.data;
                return {
                    chunks: data?.chunks || [],
                    document: data?.documents?.[0]?.content || null
                };
            } catch (err) {
                throw classifyDoclingError(err);
            }
        } catch (err) {
            // task_id-missing-Fehler + AbortError + timeout + fehlgeschlagen werden nicht klassifiziert
            if (err?.name === 'AbortError' || err?.message?.startsWith('docling async')) throw err;
            throw classifyDoclingError(err);
        }
    }

    /**
     * Builds the multipart FormData for a chunk job (POST /v1/chunk/hybrid/file[/async]).
     * `maxTokens > 0` → chunking_max_tokens. `extractImages !== false` → 4 Bild-Felder.
     * @param {object} job
     * @returns {Promise<FormData>}
     */
    async buildChunkForm(job) {
        const { maxTokens, useMarkdownTables, useMarkdownImages, ocr, extractImages, imagesScale, mergePeers } = this.doclingConfig;
        const abs = this.resolvePath(job);
        const form = new FormData();
        const fileBuf = await readFile(abs);
        form.append('files', new Blob([fileBuf]), basename(abs));
        if (maxTokens > 0) form.append('chunking_max_tokens', String(maxTokens));
        form.append('chunking_use_markdown_tables', String(useMarkdownTables));
        form.append('chunking_use_markdown_images', String(useMarkdownImages));
        form.append('chunking_merge_peers', String(mergePeers ?? true));
        form.append('convert_do_ocr', String(ocr));
        if (extractImages !== false) {
            form.append('include_converted_doc', 'true');
            form.append('convert_image_export_mode', 'embedded');
            form.append('convert_include_images', 'true');
            form.append('convert_images_scale', String(imagesScale ?? 1.0));
        }
        return form;
    }

    /**
     * Abortable sleep: awaits in 50ms slices, throws AbortError if the signal aborts.
     * @param {number} ms
     * @param {AbortSignal} [signal]
     * @returns {Promise<void>}
     */
    async sleep(ms, signal) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            await new Promise((resolve) => setTimeout(resolve, Math.min(50, end - Date.now())));
        }
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }

    /**
     * Bilder aus dem konvertierten Dokument parsen (`json_content.pictures`).
     * Filter: `minImageWidth`/`minImageHeight` (Icons/Rauschen raus) +
     * Cap `maxImagesPerFile` (`0` = kein Cap). Namen: sequenziell NACH
     * Filterung (`image_1.<ext>`, `image_2.<ext>`, …) — deterministisch pro Run.
     * @param {object|null} document - `documents[0].content` aus der docling-Response
     * @returns {object[]} `[{ name, mimeType, data (Base64), page, caption, width, height }]`
     */
    extractImages(document) {
        const { minImageWidth = 100, minImageHeight = 100, maxImagesPerFile = 50 } = this.doclingConfig;
        const pics = document?.json_content?.pictures || [];
        const parsed = pics
            .map((p) => {
                const uri = p?.image?.uri || '';
                const m = /^data:([^;,]+)(?:;[^,]*)?,(.*)$/s.exec(uri);
                const mimeType = m?.[1] || p?.image?.mimetype || 'image/png';
                return {
                    mimeType,
                    data: m?.[2] || '',
                    page: p?.prov?.[0]?.page_no ?? null,
                    caption: (Array.isArray(p?.captions) ? p.captions : [])
                        .map((c) => (typeof c === 'string' ? c : c?.text))
                        .filter(Boolean).join(' ') || null,
                    width: Math.round(p?.image?.size?.width || 0),
                    height: Math.round(p?.image?.size?.height || 0)
                };
            })
            .filter((img) => img.data && img.width >= minImageWidth && img.height >= minImageHeight);
        const capped = maxImagesPerFile > 0 ? parsed.slice(0, maxImagesPerFile) : parsed;
        return capped.map((img, i) => ({
            name: `image_${i + 1}.${extFromMime(img.mimeType)}`,
            mimeType: img.mimeType,
            data: img.data,
            page: img.page,
            caption: img.caption,
            width: img.width,
            height: img.height
        }));
    }
}

export { DoclingProcessor };
