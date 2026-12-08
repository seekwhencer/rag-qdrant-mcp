import { readFile } from 'node:fs/promises';
import { ImageStore } from '../../Models/ImageStore.js';
import { tableToMarkdown } from '../VisionService.js';
import { noopLogger } from '../../Utils/logger.js';

/** Chunk-Typen von Bild-Punkten (Plan §7) — für Filter + Identifikation. */
const IMAGE_KINDS = ['image_description', 'image_table'];
/** Max. Text-Chunks für die direkte Referenz-Auflösung (Plan §6b.2). */
const PRIMARY_LIMIT = 50;
/** Max. Text-Chunks für den Seiten-Nachbarschafts-Fallback (Plan §6b.2). */
const FALLBACK_LIMIT = 100;
/** Default für `vision.maxImagesPerResult` (Token-Budget, Plan §6b.3). */
const DEFAULT_MAX_IMAGES_PER_RESULT = 3;
/** Default für `vision.linkFallbackPages` (±Seiten, Plan §15). */
const DEFAULT_LINK_FALLBACK_PAGES = 1;
/** Markdown-Images `![alt](pfad)` (primäres Referenz-Format, Plan §15). */
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)/g;
/** `[IMAGE_REF: name]`-Anker (sekundäres Referenz-Format, Plan §15). */
const IMAGE_REF_RE = /\[IMAGE_REF:\s*([^\]]+)\]/gi;
/** Namesschema der Pipeline (`DoclingProcessor.extractImages`: `image_N.<ext>`). */
const KNOWN_IMAGE_NAME_RE = /^image_\d+\.[A-Za-z0-9]+$/;

/**
 * Basename aus einem Pfad-/URL-Fragment (`/` und `\` werden getrennt).
 * @param {string} value
 * @returns {string}
 */
function baseName(value) {
    return String(value).split(/[\\/]/).pop();
}

/**
 * Array-sicherer Zugriff (nicht-Array → leeres Array).
 * @param {*} value
 * @returns {Array}
 */
function asArray(value) {
    return Array.isArray(value) ? value : [];
}

/**
 * Referenz-Extraktion (Plan §6b.1 — für Schritt 4/DoclingProcessor):
 * parst Chunk-Text auf Bild-Referenzen und liefert die `image_hash`-Werte.
 *
 * - Markdown-Images `![alt](pfad/zur/image_1.png)` sind primär,
 *   `[IMAGE_REF: name]`-Anker sekundär (beide werden geparst; `[IMAGE_REF: a, b]`
 *   mit Komma-Liste wird unterstützt).
 * - Als "bekannter Bild-Name" gilt das Namesschema der Pipeline
 *   (`image_N.<ext>`, erzeugt von `DoclingProcessor.extractImages`) — oder ein
 *   Name aus dem optionalen `knownNames`-Set (dann exakter Abgleich).
 * - Unbekannte Namen werden ignoriert (kein Fehler); keine Referenz → `[]`.
 *
 * @param {string} chunkText - Chunk-Text (Markdown)
 * @param {string} imagePath - relativer Dateipfad (identisch zu `files.path`)
 * @param {Set<string>|string[]} [knownNames] - option: bekannter Bild-Namen (exakter Abgleich statt Namensschema)
 * @returns {string[]} `image_hash`-Werte (`ImageStore.hashOf`), dedupliziert, in Referenz-Reihenfolge
 */
function extractReferencedImageIds(chunkText, imagePath, knownNames = null) {
    const text = typeof chunkText === 'string' ? chunkText : '';
    if (!text || !imagePath) return [];
    const known = knownNames instanceof Set
        ? knownNames
        : Array.isArray(knownNames)
            ? new Set(knownNames)
            : null;

    const names = [];
    let match;
    MARKDOWN_IMAGE_RE.lastIndex = 0;
    while ((match = MARKDOWN_IMAGE_RE.exec(text)) !== null) {
        names.push(baseName(match[1]));
    }
    IMAGE_REF_RE.lastIndex = 0;
    while ((match = IMAGE_REF_RE.exec(text)) !== null) {
        for (const part of String(match[1]).split(',')) {
            const name = baseName(part.trim());
            if (name) names.push(name);
        }
    }

    const hashes = [];
    const seen = new Set();
    for (const name of names) {
        if (!name) continue;
        const accepted = known ? known.has(name) : KNOWN_IMAGE_NAME_RE.test(name);
        if (!accepted) continue;
        const hash = ImageStore.hashOf(imagePath, name);
        if (seen.has(hash)) continue;
        seen.add(hash);
        hashes.push(hash);
    }
    return hashes;
}

/**
 * Normalisiert einen Suchtreffer auf die für den Linker relevanten Felder.
 * Unterstützt drei Shapes: Qdrant-Punkt (`{ id, score, payload }`),
 * flachen Chunk (`{ text, score, metadata }` — Shape von
 * `SearchService.searchAndReturnChunks`) und angereichertes Objekt
 * (`referencedImages`/`linkedTextChunks` auf Top-Level, wie von
 * `resolveLinks` erzeugt).
 * @param {object} item
 * @returns {object}
 */
function itemFields(item) {
    const payload = item && typeof item.payload === 'object' && item.payload !== null ? item.payload : null;
    const metadata = item && typeof item.metadata === 'object' && item.metadata !== null ? item.metadata : null;
    const pick = (snake, camel) => {
        if (payload && payload[snake] !== undefined) return payload[snake];
        if (metadata && metadata[snake] !== undefined) return metadata[snake];
        if (item && item[camel] !== undefined) return item[camel];
        return undefined;
    };
    return {
        kind: pick('kind', 'kind') ?? null,
        imageHash: pick('image_hash', 'imageHash') ?? null,
        referencedImageIds: asArray(pick('referenced_image_ids', 'referencedImageIds')),
        linkedTextIds: asArray(pick('linked_text_ids', 'linkedTextIds')),
        path: pick('path', 'path') ?? pick('source', 'source') ?? '',
        pageNumbers: asArray(pick('page_numbers', 'pageNumbers')),
        chunkIndex: pick('chunk_index', 'chunkIndex') ?? null,
        referencedImages: Array.isArray(item?.referencedImages) ? item.referencedImages : []
    };
}

/**
 * Ob ein Treffer ein Bild-Chip ist (`kind` image_* oder `image_hash` gesetzt).
 * @param {object} f - Ergebnis von `itemFields`
 * @returns {boolean}
 */
function isImageItem(f) {
    return IMAGE_KINDS.includes(f.kind) || !!f.imageHash;
}

/**
 * Deduplizierung von Suchergebnissen (Plan §6b.3 Punkt 3): ein Bild wird nur
 * einmal behalten — auch wenn es sowohl direkt gefunden als auch über einen
 * Text-Chip referenziert wurde.
 *
 * Regeln:
 * - Eigenständige Bild-Treffer (`kind` image_* oder `image_hash`) werden über
 *   (`image_hash`, `kind`) dedupliziert: derselbe Hash mit unterschiedlichem
 *   `kind` (Beschreibung + Tabelle) sind unterschiedliche Chunks und bleiben
 *   beide erhalten; exakte Duplikate → erstes gewinnt.
 * - Angehängte Bilder (`referencedImages` an einem Text-Treffer) werden
 *   verworfen, wenn der `image_hash` als eigenständiger Treffer existiert
 *   (eigenständig gewinnt); sonst gewinnt das erste Anhang-Objekt.
 * - Text-Treffer bleiben unverändert; `linkedTextChunks` werden NICHT
 *   dedupliziert (der Plan verlangt nur Bild-Deduplizierung).
 *
 * @param {Array<object>} results - Suchergebnisse (Qdrant-Punkte, flache Chunks oder angereichert)
 * @returns {Array<object>} dedupliziertes Ergebnis (nicht-Array-Input unverändert)
 */
function dedupeResults(results) {
    if (!Array.isArray(results)) return results;

    const standaloneHashes = new Set();
    for (const item of results) {
        const f = itemFields(item);
        if (isImageItem(f) && f.imageHash) standaloneHashes.add(f.imageHash);
    }

    const emittedStandalone = new Set();
    const emittedAttached = new Set();
    const output = [];
    for (const item of results) {
        const f = itemFields(item);
        if (isImageItem(f)) {
            const identity = f.imageHash
                ? f.imageHash
                : `path:${f.path}:${f.pageNumbers.join(',')}`;
            const key = `${identity}:${f.kind ?? ''}`;
            if (emittedStandalone.has(key)) continue;
            emittedStandalone.add(key);
            output.push(item);
            continue;
        }
        if (f.referencedImages.length === 0) {
            output.push(item);
            continue;
        }
        const kept = [];
        for (const img of f.referencedImages) {
            const hash = img && typeof img === 'object' ? img.image_hash : null;
            if (hash && standaloneHashes.has(hash)) continue;
            if (hash) {
                if (emittedAttached.has(hash)) continue;
                emittedAttached.add(hash);
            }
            kept.push(img);
        }
        if (kept.length === f.referencedImages.length) {
            output.push(item);
            continue;
        }
        output.push({ ...item, referencedImages: kept });
    }
    return output;
}

/**
 * Bidirektionale Verknüpfung Text ↔ Bild (Plan §6b).
 *
 * - `extractReferencedImageIds(chunkText, imagePath)` (auch als Standalone-
 *   Export): Bild-Referenzen aus Chunk-Text parsen → `image_hash`-Werte
 *   (Schritt 4/DoclingProcessor, Plan §6b.1).
 * - `resolveLinkedTextIds(analysis, context)`: `linked_text_ids` für eine
 *   fertige Bild-Analyse bestimmen — primär direkte Referenzen (Text-Chunks,
 *   deren `referenced_image_ids` den Hash enthalten), Fallback
 *   Seitennachbarschaft (±`linkFallbackPages`, sortiert nach `chunk_index`)
 *   (Worker-Schritt 5, Plan §6b.2). Hook für `ImageAnalysisService`
 *   (Constructor-Option `imageLinker`; Signatur-Vertrag:
 *   `resolveLinkedTextIds(analysis, context) → Promise<string[]>`,
 *   `analysis` = `{description,isTable,tableJson}|null`,
 *   `context` = `{hash,fileId,path,page,caption}`).
 * - `resolveLinks(hit, opts)`: Retrieval-Zeit-Anreicherung eines Suchtreffers
 *   (Text → Bild-Metadaten, Bild → Text-Chunks) mit Token-Budgeting
 *   (`maxImagesPerResult`) und Schaltbarkeits-Flag (`resolveImageLinks`)
 *   (Plan §6b.3). Autarke Funktion — die Integration in
 *   `SearchService.searchAndReturnChunks` ist ein späterer Schritt.
 * - `dedupeResults(results)` (Standalone-Export): Deduplizierung der
 *   Suchergebnisse (Plan §6b.3 Punkt 3).
 *
 * Qdrant-Zugriff über den injizierten `QdrantService` (bestehender Client —
 * `qdrant.client.scroll`/`retrieve`, kein neuer Client/Service); Payload-
 * Filter folgen der bestehenden Filter-Syntax (`SearchService.buildFilter`).
 * Bestehende Punkte ohne `kind`/`referenced_image_ids` bleiben gültig —
 * alle Felder sind additiv/optional (Plan §6b.3 Rückwärtskompatibilität).
 * Verwaiste/fehlende Punkte werden übersprungen (kein Throw).
 */
class ImageLinker {
    /**
     * @param {object} params
     * @param {Config} params.config - Config-Objekt mit `.vision`-Gruppe (`linkFallbackPages`, `maxImagesPerResult`, `resolveImageLinks`)
     * @param {QdrantService} params.qdrant - bestehender Qdrant-Service (scroll/retrieve über `.client`)
     * @param {ImageAnalysisStore} [params.imageAnalysisStore] - SQL-Wahrheit (`findByHash`, `listContext`) für Bild-Metadaten + `linked_text_ids`
     * @param {ImageStore} [params.imageStore] - echte Bild-Payloads (`resolveByHash` → Disk-Read) für das Token-Budgeting
     * @param {Logger} [params.logger]
     */
    constructor({
        config,
        qdrant,
        imageAnalysisStore = null,
        imageStore = null,
        logger
    } = {}) {
        if (!config || !config.vision) {
            throw new Error('ImageLinker requires a config with a vision group');
        }
        if (!qdrant) {
            throw new Error('ImageLinker requires a qdrant service');
        }
        this.label = '[ImageLinker]';
        this.logger = logger || noopLogger();
        this.config = config;
        this.qdrant = qdrant;
        this.imageAnalysisStore = imageAnalysisStore;
        this.imageStore = imageStore;
    }

    /**
     * Referenz-Extraktion (delegiert an den Standalone-Export).
     * @param {string} chunkText
     * @param {string} imagePath
     * @param {Set<string>|string[]} [knownNames]
     * @returns {string[]}
     */
    extractReferencedImageIds(chunkText, imagePath, knownNames = null) {
        return extractReferencedImageIds(chunkText, imagePath, knownNames);
    }

    /**
     * Bestimmt `linked_text_ids` für eine fertige Analyse (Worker-Schritt 5,
     * Plan §6b.2) — Hook-Implementierung für `ImageAnalysisService`.
     *
     * 1. Primär: Text-Chunks derselben Datei, deren `referenced_image_ids`
     *    den aktuellen `image_hash` enthalten (direkte Referenz).
     * 2. Fallback: Text-Chunks derselben Seite ±`linkFallbackPages`
     *    (Default ±1), sortiert nach `chunk_index`. Wenn auch das leer ist →
     *    `[]`.
     *
     * Bild-Punkte (`kind` image_*) werden über beide Filter ausgeschlossen
     * (Selbstreferenz-Schutz). Query-Fehler propagieren — der Service fängt
     * sie ab (Log + `[]`, die Analyse schlägt nicht fehl).
     *
     * `analysis` wird für die Auflösung nicht benötigt (die Verknüpfung ist
     * strukturell: Referenzen + Seitenkontext); die Signatur folgt dem
     * Hook-Vertrag von `ImageAnalysisService`.
     *
     * @param {object|null} analysis - `{ description, isTable, tableJson }` (null = Parse-Fallback)
     * @param {object} context - `{ hash, fileId, path, page, caption }`
     * @returns {Promise<string[]>} Qdrant-Point-UUIDs der verknüpften Text-Chunks
     */
    async resolveLinkedTextIds(analysis, context) {
        const { hash, path, page } = context || {};
        if (!hash) return [];

        const primaryFilter = {
            must: [
                { key: 'referenced_image_ids', match: { any: [hash] } },
                ...(path ? [{ key: 'source', match: { value: path } }] : [])
            ],
            must_not: [{ key: 'kind', match: { any: IMAGE_KINDS } }]
        };
        const primary = await this._scroll(primaryFilter, PRIMARY_LIMIT);
        if (primary.length > 0) return this._pointIds(primary);

        if (!path || page === null || page === undefined) return [];
        const radius = this._linkFallbackPages();
        const pages = [];
        for (let p = page - radius; p <= page + radius; p++) {
            if (p >= 1) pages.push(p);
        }
        if (pages.length === 0) return [];

        const fallbackFilter = {
            must: [
                { key: 'source', match: { value: path } },
                { key: 'page_numbers', match: { any: pages } }
            ],
            must_not: [{ key: 'kind', match: { any: IMAGE_KINDS } }]
        };
        const fallback = await this._scroll(fallbackFilter, FALLBACK_LIMIT);
        return this._pointIds(fallback);
    }

    /**
     * Retrieval-Zeit-Auflösung eines Suchtreffers (Plan §6b.3).
     *
     * - Text-Chip mit `referenced_image_ids` → Bild-Metadaten (Beschreibung,
     *   ggf. Tabellen-Markdown) werden als `referencedImages` angehängt.
     * - Bild-Chip (`kind: image_description`/`image_table`) → `linked_text_ids`
     *   werden gelesen (zuerst aus dem Payload, sonst per SQL über
     *   `imageAnalysisStore.findByHash`) → Text-Chunks als
     *   `linkedTextChunks` angehängt.
     * - Token-Budgeting: max `vision.maxImagesPerResult` (Default 3) Bilder
     *   als echte Bild-Payloads (`includeImageData` + `imageData` bei
     *   injiziertem `imageStore`), in Referenz-Reihenfolge (Relevanz-Proxy);
     *   weitere nur als Text-Beschreibung. `0` = keine Bild-Payloads.
     * - `vision.resolveImageLinks === false` → Treffer unverändert
     *   (kein zusätzlicher Qdrant-/DB-Abruf).
     *
     * Best-Effort: Fehler werden geloggt, der Treffer bleibt unverändert
     * (die Suche schlägt nicht fehl). Verwaiste UUIDs/nicht-analysierte Bilder
     * werden übersprungen (Plan §6b.5).
     *
     * @param {object} hit - Suchtreffer (Qdrant-Punkt, flacher Chunk oder angereichert)
     * @param {object} [opts]
     * @param {number} [opts.maxImagesPerResult] - Override für das Token-Budget
     * @returns {Promise<object>} angereicherter Treffer (oder unverändert)
     */
    async resolveLinks(hit, opts = {}) {
        if (!hit || typeof hit !== 'object') return hit;
        if (!this._resolveEnabled()) return hit;
        const f = itemFields(hit);
        try {
            if (isImageItem(f)) return await this._attachLinkedText(hit, f);
            if (f.referencedImageIds.length > 0) return await this._attachReferencedImages(hit, f, opts);
        } catch (err) {
            this.logger.error(this.label, 'resolveLinks fehlgeschlagen — Treffer bleibt unverändert', { error: err?.message });
        }
        return hit;
    }

    /**
     * Scrollt Punkte mit einem Payload-Filter über den bestehenden Qdrant-
     * Client (eine Seite, `with_vector: false`).
     * @param {object} filter - Qdrant-Filter (`{ must, must_not }`)
     * @param {number} limit
     * @returns {Promise<Array<object>>} Punkte
     */
    async _scroll(filter, limit) {
        const result = await this.qdrant.client.scroll(this.qdrant.collection, {
            filter,
            limit,
            with_payload: true,
            with_vector: false
        });
        return asArray(result?.points);
    }

    /**
     * Holt Punkte per Point-ID (verwaiste IDs fehlen im Ergebnis → werden
     * übersprungen, kein Throw).
     * @param {string[]} ids - Qdrant-Point-UUIDs
     * @returns {Promise<Array<object>>} gefundene Punkte
     */
    async _retrieveByIds(ids) {
        const records = await this.qdrant.client.retrieve(this.qdrant.collection, {
            ids,
            with_payload: true,
            with_vector: false
        });
        return asArray(records);
    }

    /**
     * Point-IDs (als Strings) aus Scroll-Ergebnissen — sortiert nach
     * `chunk_index` (null zuletzt), dann nach id (deterministisch);
     * ungültige Einträge werden übersprungen.
     * @param {Array<object>} points
     * @returns {string[]}
     */
    _pointIds(points) {
        const sorted = [...points].sort((a, b) => {
            const ai = a?.payload?.chunk_index;
            const bi = b?.payload?.chunk_index;
            const aNull = ai === null || ai === undefined;
            const bNull = bi === null || bi === undefined;
            if (aNull !== bNull) return aNull ? 1 : -1;
            if (!aNull && ai !== bi) return ai - bi;
            return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
        });
        const ids = [];
        const seen = new Set();
        for (const point of sorted) {
            const id = point?.id === null || point?.id === undefined ? null : String(point.id);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            ids.push(id);
        }
        return ids;
    }

    /**
     * Bild-Metadaten für einen `image_hash` (Plan §6b.3 Punkt 1): SQL-Wahrheit
     * (`imageAnalysisStore.findByHash`) zuerst, sonst der Qdrant-Punkt mit
     * `payload.image_hash === hash`. Nicht gefunden/nicht analysiert → `null`
     * (Caller überspringt — kein Fehler, Plan §6b.5).
     * @param {string} hash
     * @returns {Promise<{image_hash: string, description: string, isTable: boolean, tableMarkdown: string|null, page: number|null, caption: string|null}|null>}
     */
    async _fetchImageMeta(hash) {
        if (this.imageAnalysisStore) {
            try {
                const row = await this.imageAnalysisStore.findByHash(hash);
                if (row && row.description) {
                    return {
                        image_hash: hash,
                        description: row.description,
                        isTable: !!row.isTable,
                        tableMarkdown: row.isTable ? this._tableMarkdown(row.tableJson) : null,
                        page: null,
                        caption: null
                    };
                }
            } catch (err) {
                this.logger.error(this.label, `findByHash fehlgeschlagen für ${hash}`, { error: err?.message });
            }
        }
        try {
            const points = await this._scroll({ must: [{ key: 'image_hash', match: { value: hash } }] }, 2);
            if (points.length > 0) {
                const payload = points[0].payload || {};
                const isTable = payload.kind === 'image_table';
                const text = payload.text || '';
                return {
                    image_hash: hash,
                    description: text,
                    isTable,
                    tableMarkdown: isTable && text ? text : null,
                    page: Array.isArray(payload.page_numbers) && payload.page_numbers.length ? payload.page_numbers[0] : null,
                    caption: Array.isArray(payload.captions) && payload.captions.length ? payload.captions[0] : null
                };
            }
        } catch (err) {
            this.logger.error(this.label, `image_hash-Abfrage fehlgeschlagen für ${hash}`, { error: err?.message });
        }
        return null;
    }

    /**
     * Hängt referenzierte Bilder an einen Text-Treffer an
     * (`referencedImages`, Plan §6b.3 Punkt 1 + 4). Seiten-/Caption-Kontext
     * kommt gebündelt aus `listContext` (ein Query). Nicht gefundene Bilder
     * werden übersprungen; werden keine gefunden, bleibt der Treffer
     * unverändert ("nur Text zurückgeben", Plan §6b.5).
     * @param {object} hit
     * @param {object} f - itemFields des Treffers
     * @param {object} [opts]
     * @returns {Promise<object>}
     */
    async _attachReferencedImages(hit, f, opts = {}) {
        const maxImages = this._maxImagesPerResult(opts);
        const hashes = [...new Set(f.referencedImageIds)];
        let contexts = new Map();
        if (this.imageAnalysisStore) {
            try {
                contexts = (await this.imageAnalysisStore.listContext(hashes)) || new Map();
            } catch (err) {
                this.logger.error(this.label, 'listContext fehlgeschlagen — Seitenkontext entfällt', { error: err?.message });
            }
        }
        const images = [];
        for (const hash of hashes) {
            const meta = await this._fetchImageMeta(hash);
            if (!meta) continue;
            const ctx = contexts.get(hash);
            if (ctx) {
                if (ctx.page !== null && ctx.page !== undefined) meta.page = ctx.page;
                if (ctx.caption) meta.caption = ctx.caption;
            }
            images.push(meta);
        }
        if (images.length === 0) return hit;
        images.forEach((img, i) => {
            img.includeImageData = maxImages > 0 && i < maxImages;
        });
        for (const img of images) {
            if (img.includeImageData) img.imageData = await this._loadImageData(img.image_hash);
        }
        return { ...hit, referencedImages: images };
    }

    /**
     * Hängt verknüpfte Text-Chunks an einen Bild-Treffer an
     * (`linkedTextChunks`, Plan §6b.3 Punkt 2). `linked_text_ids` zuerst aus
     * dem Payload (falls ein späterer Schritt sie dort ablegt), sonst per SQL
     * (`imageAnalysisStore.findByHash` → `linkedTextIds`). Verwaiste UUIDs
     * werden übersprungen; ohne IDs bleibt der Treffer unverändert.
     * @param {object} hit
     * @param {object} f - itemFields des Treffers
     * @returns {Promise<object>}
     */
    async _attachLinkedText(hit, f) {
        let ids = f.linkedTextIds;
        if (ids.length === 0 && f.imageHash && this.imageAnalysisStore) {
            try {
                const row = await this.imageAnalysisStore.findByHash(f.imageHash);
                if (row && Array.isArray(row.linkedTextIds)) ids = row.linkedTextIds;
            } catch (err) {
                this.logger.error(this.label, `findByHash fehlgeschlagen für ${f.imageHash}`, { error: err?.message });
            }
        }
        if (ids.length === 0) return hit;
        const points = await this._retrieveByIds(ids);
        const chunks = [];
        for (const point of points) {
            if (!point) continue;
            const payload = point.payload || {};
            chunks.push({
                id: point.id === null || point.id === undefined ? '' : String(point.id),
                text: payload.text || '',
                path: payload.path ?? payload.source ?? '',
                page_numbers: asArray(payload.page_numbers),
                chunk_index: payload.chunk_index ?? null
            });
        }
        if (chunks.length === 0) return hit;
        return { ...hit, linkedTextChunks: chunks };
    }

    /**
     * Echtes Bild-Payload (Data-URI) für das Token-Budgeting: Disk-Read über
     * `imageStore.resolveByHash` (Traversal-Guard sitzt dort). Ohne
     * `imageStore` oder bei Lesefehler → `null` (nur dann wird das
     * `includeImageData`-Flag gesetzt).
     * @param {string} hash
     * @returns {Promise<string|null>}
     */
    async _loadImageData(hash) {
        if (!this.imageStore || typeof this.imageStore.resolveByHash !== 'function') return null;
        try {
            const resolved = await this.imageStore.resolveByHash(hash);
            if (!resolved || !resolved.absPath) return null;
            const buf = await readFile(resolved.absPath);
            const mime = resolved.mimeType || 'image/png';
            return `data:${mime};base64,${buf.toString('base64')}`;
        } catch (err) {
            this.logger.error(this.label, `Bild-Daten konnten nicht geladen werden (${hash})`, { error: err?.message });
            return null;
        }
    }

    /**
     * Tabellen-JSON → Markdown: `{ title, headers, rows }` direkt; im
     * multiple-Modus liegt `tableJson` als Array von Tabellen oder als
     * `{ tables: [...] }` vor — beides wird joined (Muster
     * `ImageAnalysisService._tableMarkdown`).
     * @param {object|object[]|null} tableJson
     * @returns {string|null}
     */
    _tableMarkdown(tableJson) {
        if (!tableJson) return null;
        const render = (table) => {
            try {
                return tableToMarkdown(table);
            } catch {
                return null;
            }
        };
        let joined;
        if (Array.isArray(tableJson)) {
            joined = tableJson.map(render).filter(Boolean).join('\n\n');
        } else if (typeof tableJson === 'object' && Array.isArray(tableJson.tables)) {
            joined = tableJson.tables.map(render).filter(Boolean).join('\n\n');
        } else if (typeof tableJson === 'object') {
            joined = render(tableJson);
        } else {
            return null;
        }
        return joined || null;
    }

    /**
     * Schaltbarkeits-Flag `vision.resolveImageLinks` (Default true; nur
     * explizit `false` deaktiviert).
     * @returns {boolean}
     */
    _resolveEnabled() {
        return this.config.vision?.resolveImageLinks !== false;
    }

    /**
     * Token-Budget: max. Bilder pro Suchergebnis als echte Bild-Payloads
     * (`vision.maxImagesPerResult`, Default 3; `0` = keine).
     * @param {object} [opts] - `{ maxImagesPerResult }`-Override
     * @returns {number}
     */
    _maxImagesPerResult(opts = {}) {
        if (opts && opts.maxImagesPerResult !== undefined) {
            const override = Math.floor(Number(opts.maxImagesPerResult));
            if (Number.isFinite(override) && override >= 0) return override;
        }
        const n = Math.floor(Number(this.config.vision?.maxImagesPerResult));
        return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_IMAGES_PER_RESULT;
    }

    /**
     * Fallback-Radius in Seiten (`vision.linkFallbackPages`, Default ±1).
     * @returns {number}
     */
    _linkFallbackPages() {
        const n = Math.floor(Number(this.config.vision?.linkFallbackPages));
        return Number.isFinite(n) && n >= 0 ? n : DEFAULT_LINK_FALLBACK_PAGES;
    }
}

export { ImageLinker, dedupeResults, extractReferencedImageIds };