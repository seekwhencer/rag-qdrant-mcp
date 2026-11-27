import axios from 'axios';
import { stat, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { FileProcessor } from './FileProcessor.js';
import { normalizeUrl } from '../../Utils/url.js';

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
 * Echte Verarbeitung: docling-Chunking → Embeddings → Qdrant.
 *
 * - create/modify → Store-Update (size + status processing, docling-Felder reset) →
 *   chunk() (docling) → Bilder extrahieren + speichern (optional) →
 *   deleteBySource (Orphan-Schutz) → pro Chunk embed() + upsert() →
 *   Store-Update (status done, chunkCount, imageCount)
 * - Size wird VOR docling geschrieben → UI zeigt echte Größe, auch bei docling-Fehler
 *   (sonst size=NULL → "0 Bytes"); docling-Ergebnisse sind das Update danach.
 * - delete → deleteBySource (Chunks entfernen) → images.deleteByFile (optional) →
 *   markDeleted (Tombstone, geerbt)
 * - Race: File während Processing gelöscht (ENOENT) → wie delete behandeln
 * - Size-Limit: File > maxFileSizeMb → skipped (kein Fehler)
 * - Abort: AbortSignal wird an axios übergeben + zwischen Chunks geprüft
 * - 4xx (außer 408/429) → err.noRetry = true (FileQueue: direkt error, kein Retry)
 * - Bild-Extraktion ist optional (ImageStore injiziert + `docling.extractImages !== false`);
 *   `images.save()` wirft → Job-Retry (Qdrant ist zu diesem Zeitpunkt noch nicht angefasst)
 */
class DoclingProcessor extends FileProcessor {
    /**
     * @param {object} params
     * @param {object} params.config - Config-Objekt mit `.storage` + `.docling`-Gruppe
     * @param {object} params.store - FileStore (upsert)
     * @param {object} params.embeddings - EmbeddingsService (embed)
     * @param {object} params.qdrant - QdrantService (upsert, deleteBySource)
     * @param {object} [params.images] - ImageStore (save, deleteByFile) — optional, Bild-Extraktion
     * @param {Logger} [params.logger]
     */
    constructor({ config, store, embeddings, qdrant, images, logger } = {}) {
        super({ config, store, logger });
        if (!embeddings || typeof embeddings.embed !== 'function') {
            throw new Error('DoclingProcessor requires an embeddings service with an embed method');
        }
        if (!qdrant || typeof qdrant.upsert !== 'function' || typeof qdrant.deleteBySource !== 'function') {
            throw new Error('DoclingProcessor requires a qdrant service with upsert and deleteBySource methods');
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

    /** create/modify: chunk → Orphan-Schutz → embed+upsert → Store-Update. */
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
            const entry = await this.store.upsert(job.path, {
                size: stats.size,
                mtime: stats.mtime.toISOString(),
                ctime: stats.ctime.toISOString(),
                status: 'skipped',
                lastEvent: job.event,
                startedAt,
                finishedAt: new Date().toISOString()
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

        for (let i = 0; i < chunks.length; i++) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            progress?.(`Embedding Chunk ${i + 1}/${chunks.length}…`);
            const vector = await this.embeddings.embed(chunks[i].text);
            progress?.(`Upsert Chunk ${i + 1}/${chunks.length}…`);
            await this.qdrant.upsert(vector, {
                text: chunks[i].text,
                path: job.path,
                source: job.path,
                headings: chunks[i].headings,
                page_numbers: chunks[i].page_numbers,
                chunk_index: chunks[i].chunk_index,
                captions: chunks[i].captions
            });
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
        progress?.('Fertig');
        this.logger.log(this.label, 'File verarbeitet (Docling)', { path: job.path, event: job.event, size: stats.size, chunks: chunks.length, images: imageCount });
        return { status: 'done', path: job.path, event: job.event, size: stats.size, entry };
    }

    /**
     * docling-Chunking via multipart POST. 4xx (außer 408/429) → noRetry.
     * Bei `extractImages !== false` werden zusätzlich die Bild-Felder gesendet
     * (Chunks UND konvertiertes Dokument in einer Response).
     * @param {object} job
     * @param {AbortSignal} [signal]
     * @returns {Promise<{chunks: object[], document: object|null}>}
     */
    async chunk(job, signal) {
        const { url, apiKey, timeoutSec, maxTokens, useMarkdownTables, useMarkdownImages, ocr, extractImages, imagesScale } = this.doclingConfig;
        const base = normalizeUrl(url);
        const abs = this.resolvePath(job);

        const form = new FormData();
        const fileBuf = await readFile(abs);
        form.append('files', new Blob([fileBuf]), basename(abs));
        if (maxTokens > 0) form.append('chunking_max_tokens', String(maxTokens));
        form.append('chunking_use_markdown_tables', String(useMarkdownTables));
        form.append('chunking_use_markdown_images', String(useMarkdownImages));
        form.append('chunking_merge_peers', 'true');
        form.append('convert_do_ocr', String(ocr));
        if (extractImages !== false) {
            form.append('include_converted_doc', 'true');
            form.append('convert_image_export_mode', 'embedded');
            form.append('convert_include_images', 'true');
            form.append('convert_images_scale', String(imagesScale ?? 1.0));
        }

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
            const status = err?.response?.status;
            if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
                err.noRetry = true;
            }
            throw err;
        }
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
