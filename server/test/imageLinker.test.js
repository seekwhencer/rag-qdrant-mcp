import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageLinker, dedupeResults, extractReferencedImageIds } from '../src/Services/Image/ImageLinker.js';
import { ImageStore } from '../src/Models/ImageStore.js';

const PATH = 'report.pdf';
const HASH_1 = ImageStore.hashOf(PATH, 'image_1.png');
const HASH_2 = ImageStore.hashOf(PATH, 'image_2.png');
const HASH_3 = ImageStore.hashOf(PATH, 'image_3.png');

let imgDir;

beforeEach(() => {
    imgDir = mkdtempSync(join(tmpdir(), 'imagelinker-'));
});

/** Payload-Match wie Qdrant: `match.value` (Skalar oder Array-Inhalt) / `match.any` (Schnittmenge). */
function matchesCond(payload, cond) {
    const value = payload ? payload[cond.key] : undefined;
    const match = cond.match || {};
    if (match.value !== undefined) {
        if (Array.isArray(value)) return value.includes(match.value);
        return value === match.value;
    }
    if (match.any !== undefined) {
        const list = Array.isArray(value) ? value : [value];
        return match.any.some((v) => list.includes(v));
    }
    return false;
}

/** Fake-Qdrant mit In-Memory-Filter-Engine über `points` + ID-Lookup über `records`. */
function makeQdrant({ points = [], records = {}, failScroll = null } = {}) {
    const calls = { scroll: [], retrieve: [] };
    return {
        collection: 'research',
        calls,
        points,
        client: {
            async scroll(collection, params) {
                calls.scroll.push({ collection, ...params });
                if (failScroll) throw new Error(failScroll);
                let out = points;
                const filter = params.filter;
                if (filter) {
                    out = out.filter((p) => {
                        for (const cond of filter.must || []) if (!matchesCond(p.payload, cond)) return false;
                        for (const cond of filter.must_not || []) if (matchesCond(p.payload, cond)) return false;
                        return true;
                    });
                }
                return { points: out.slice(0, params.limit ?? 10) };
            },
            async retrieve(collection, params) {
                calls.retrieve.push({ collection, ...params });
                return params.ids.map((id) => records[id]).filter(Boolean);
            }
        }
    };
}

/** Fake-ImageAnalysisStore (camelCase-Rows wie `rowToAnalysis`). */
function makeAnalysisStore({ rows = {}, contexts = {} } = {}) {
    const calls = { findByHash: [], listContext: [] };
    return {
        rows,
        calls,
        async findByHash(hash) {
            calls.findByHash.push(hash);
            return rows[hash] ? { ...rows[hash] } : null;
        },
        async listContext(hashes) {
            calls.listContext.push(hashes);
            const map = new Map();
            for (const h of hashes || []) {
                if (contexts[h]) map.set(h, contexts[h]);
            }
            return map;
        }
    };
}

function makeConfig(overrides = {}) {
    return {
        vision: {
            resolveImageLinks: true,
            maxImagesPerResult: 3,
            linkFallbackPages: 1,
            ...overrides
        }
    };
}

function makeLinker({ config, qdrant, imageAnalysisStore, imageStore } = {}) {
    return new ImageLinker({
        config: config || makeConfig(),
        qdrant: qdrant || makeQdrant(),
        imageAnalysisStore,
        imageStore,
        logger: { log: () => {}, error: () => {} }
    });
}

function textPoint(id, overrides = {}) {
    const {
        path = PATH,
        pages = [1],
        chunkIndex = 0,
        referencedImageIds = [],
        kind = 'text',
        text = 'chunk text'
    } = overrides;
    return {
        id,
        score: 0.5,
        payload: {
            text,
            path,
            source: path,
            headings: [],
            page_numbers: pages,
            chunk_index: chunkIndex,
            captions: [],
            kind,
            referenced_image_ids: referencedImageIds
        }
    };
}

function imagePoint(id, imageHash, overrides = {}) {
    const { kind = 'image_description', pages = [1], text = 'description', path = PATH } = overrides;
    return {
        id,
        score: 0.9,
        payload: {
            text,
            path,
            source: path,
            headings: [],
            page_numbers: pages,
            chunk_index: null,
            captions: [],
            kind,
            image_hash: imageHash
        }
    };
}

describe('extractReferencedImageIds', () => {
    it('Markdown-Image → Hash des bekannten Bild-Namens', () => {
        expect(extractReferencedImageIds('Text ![Diagramm](images/image_1.png) Ende', PATH)).toEqual([HASH_1]);
    });

    it('[IMAGE_REF: ...]-Anker → Hash', () => {
        expect(extractReferencedImageIds('Siehe [IMAGE_REF: image_2.png] für Details.', PATH)).toEqual([HASH_2]);
    });

    it('mehrere Bilder (Markdown + IMAGE_REF) → alle Hashes, dedupliziert, in Referenz-Reihenfolge', () => {
        const text = '![a](image_1.png) [IMAGE_REF: image_2.png] und noch mal ![b](image_1.png)';
        expect(extractReferencedImageIds(text, PATH)).toEqual([HASH_1, HASH_2]);
    });

    it('unbekannte Bild-Namen werden ignoriert (kein Fehler)', () => {
        expect(extractReferencedImageIds('![Logo](logo.png) [IMAGE_REF: chart.jpg]', PATH)).toEqual([]);
    });

    it('keine Referenz → leeres Array', () => {
        expect(extractReferencedImageIds('Normaler Text ohne Bilder.', PATH)).toEqual([]);
    });

    it('[IMAGE_REF: ...] mit Komma-Liste', () => {
        expect(extractReferencedImageIds('[IMAGE_REF: image_1.png, image_2.png]', PATH)).toEqual([HASH_1, HASH_2]);
    });

    it('Pfad mit Verzeichnissen → Basename wird verwendet', () => {
        expect(extractReferencedImageIds('![x](./assets/sub/image_3.png)', PATH)).toEqual([HASH_3]);
    });

    it('Markdown-Image mit Titel', () => {
        expect(extractReferencedImageIds('![a](image_1.png "Caption")', PATH)).toEqual([HASH_1]);
    });

    it('knownNames-Override: beliebige Namen werden akzeptiert (exakter Abgleich)', () => {
        const logoHash = ImageStore.hashOf(PATH, 'logo.png');
        expect(extractReferencedImageIds('![Logo](logo.png)', PATH, ['logo.png'])).toEqual([logoHash]);
        expect(extractReferencedImageIds('![Logo](logo.png)', PATH, ['other.png'])).toEqual([]);
    });

    it('leere/ungültige Eingaben → []', () => {
        expect(extractReferencedImageIds('', PATH)).toEqual([]);
        expect(extractReferencedImageIds('![a](image_1.png)', '')).toEqual([]);
        expect(extractReferencedImageIds(null, PATH)).toEqual([]);
        expect(extractReferencedImageIds(undefined, undefined)).toEqual([]);
    });

    it('Klassen-Method delegiert an den Standalone-Export', () => {
        const linker = makeLinker();
        expect(linker.extractReferencedImageIds('![a](image_1.png)', PATH)).toEqual([HASH_1]);
    });
});

describe('ImageLinker constructor', () => {
    it('wirft ohne config.vision', () => {
        expect(() => new ImageLinker({ qdrant: makeQdrant() })).toThrow('vision group');
    });

    it('wirft ohne qdrant', () => {
        expect(() => new ImageLinker({ config: makeConfig() })).toThrow('qdrant service');
    });
});

describe('ImageLinker.resolveLinkedTextIds', () => {
    it('direkte Referenz: Text-Chunk mit referenced_image_ids → dessen Point-ID', async () => {
        const qdrant = makeQdrant({ points: [textPoint('uuid-1', { referencedImageIds: [HASH_1] })] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 1 });

        expect(ids).toEqual(['uuid-1']);
        const filter = qdrant.calls.scroll[0].filter;
        expect(filter.must).toContainEqual({ key: 'referenced_image_ids', match: { any: [HASH_1] } });
        expect(filter.must).toContainEqual({ key: 'source', match: { value: PATH } });
        expect(filter.must_not).toContainEqual({ key: 'kind', match: { any: ['image_description', 'image_table'] } });
    });

    it('direkte Referenz gewinnt über Fallback (nur eine Query)', async () => {
        const qdrant = makeQdrant({ points: [
            textPoint('uuid-1', { referencedImageIds: [HASH_1], pages: [5] }),
            textPoint('uuid-2', { pages: [1], chunkIndex: 0 })
        ] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 1 });

        expect(ids).toEqual(['uuid-1']);
        expect(qdrant.calls.scroll).toHaveLength(1);
    });

    it('Fallback: Seitennachbarschaft ±1, sortiert nach chunk_index, Bild-Punkte ausgeschlossen', async () => {
        const qdrant = makeQdrant({ points: [
            textPoint('uuid-a', { pages: [3], chunkIndex: 2 }),
            textPoint('uuid-b', { pages: [1], chunkIndex: 0 }),
            textPoint('uuid-c', { pages: [2], chunkIndex: 1 }),
            textPoint('uuid-d', { pages: [5], chunkIndex: 3 }),
            imagePoint('uuid-img', HASH_1, { pages: [2] })
        ] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 2 });

        expect(ids).toEqual(['uuid-b', 'uuid-c', 'uuid-a']);
        expect(qdrant.calls.scroll[1].filter.must).toContainEqual({ key: 'page_numbers', match: { any: [1, 2, 3] } });
    });

    it('Fallback mit linkFallbackPages=0 → nur dieselbe Seite', async () => {
        const qdrant = makeQdrant({ points: [
            textPoint('uuid-b', { pages: [1], chunkIndex: 0 }),
            textPoint('uuid-c', { pages: [2], chunkIndex: 1 })
        ] });
        const linker = makeLinker({ config: makeConfig({ linkFallbackPages: 0 }), qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 2 });

        expect(ids).toEqual(['uuid-c']);
        expect(qdrant.calls.scroll[1].filter.must).toContainEqual({ key: 'page_numbers', match: { any: [2] } });
    });

    it('beide Wege leer → []', async () => {
        const linker = makeLinker({ qdrant: makeQdrant() });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 2 });

        expect(ids).toEqual([]);
    });

    it('page null → kein Fallback → []', async () => {
        const qdrant = makeQdrant({ points: [textPoint('uuid-x', { pages: [1] })] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: null });

        expect(ids).toEqual([]);
        expect(qdrant.calls.scroll).toHaveLength(1);
    });

    it('path null → primär funktioniert (ohne source-Filter); Fallback entfällt', async () => {
        const qdrant = makeQdrant({ points: [textPoint('uuid-1', { referencedImageIds: [HASH_1] })] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: null, page: 1 });

        expect(ids).toEqual(['uuid-1']);
        expect(qdrant.calls.scroll[0].filter.must).toHaveLength(1);
    });

    it('path null + keine direkte Referenz → [] (kein Fallback)', async () => {
        const linker = makeLinker({ qdrant: makeQdrant({ points: [textPoint('uuid-x')] }) });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: null, page: 1 });

        expect(ids).toEqual([]);
    });

    it('analysis-Objekt (nicht null) → gleiches Ergebnis (Hook-Vertrag)', async () => {
        const qdrant = makeQdrant({ points: [textPoint('uuid-1', { referencedImageIds: [HASH_1] })] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(
            { description: 'Desc', isTable: false, tableJson: null },
            { hash: HASH_1, fileId: 1, path: PATH, page: 1, caption: null }
        );

        expect(ids).toEqual(['uuid-1']);
    });

    it('Punkte ohne chunk_index → zuletzt, dann nach id', async () => {
        const qdrant = makeQdrant({ points: [
            textPoint('uuid-z', { referencedImageIds: [HASH_1], chunkIndex: null }),
            textPoint('uuid-a', { referencedImageIds: [HASH_1], chunkIndex: 5 }),
            textPoint('uuid-b', { referencedImageIds: [HASH_1], chunkIndex: null })
        ] });
        const linker = makeLinker({ qdrant });

        const ids = await linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 1 });

        expect(ids).toEqual(['uuid-a', 'uuid-b', 'uuid-z']);
    });

    it('Query-Fehler propagiert (ImageAnalysisService fängt ab → [])', async () => {
        const linker = makeLinker({ qdrant: makeQdrant({ failScroll: 'qdrant down' }) });

        await expect(linker.resolveLinkedTextIds(null, { hash: HASH_1, path: PATH, page: 1 })).rejects.toThrow('qdrant down');
    });

    it('Kontext ohne hash → [] (keine Query)', async () => {
        const qdrant = makeQdrant();
        const linker = makeLinker({ qdrant });

        expect(await linker.resolveLinkedTextIds(null, { path: PATH, page: 1 })).toEqual([]);
        expect(await linker.resolveLinkedTextIds(null, {})).toEqual([]);
        expect(qdrant.calls.scroll).toHaveLength(0);
    });
});

describe('dedupeResults', () => {
    it('Bild nur einmal: eigenständiger Treffer gewinnt, Anhang wird verworfen', () => {
        const textHit = {
            id: 'uuid-t', score: 0.8,
            payload: { text: 't', path: PATH, page_numbers: [1], kind: 'text' },
            referencedImages: [{ image_hash: HASH_1, description: 'Bild' }]
        };
        const imageHit = {
            id: 'uuid-i', score: 0.9,
            payload: { text: 'd', path: PATH, page_numbers: [1], kind: 'image_description', image_hash: HASH_1 }
        };

        const out = dedupeResults([textHit, imageHit]);

        expect(out).toHaveLength(2);
        expect(out[0].referencedImages).toEqual([]);
        expect(out[1]).toBe(imageHit);
    });

    it('ohne eigenständigen Treffer → erstes Anhang-Objekt gewinnt, Duplikat verworfen', () => {
        const hit1 = { id: 'uuid-1', payload: { kind: 'text' }, referencedImages: [{ image_hash: HASH_1 }, { image_hash: HASH_1 }] };
        const hit2 = { id: 'uuid-2', payload: { kind: 'text' }, referencedImages: [{ image_hash: HASH_1 }] };

        const out = dedupeResults([hit1, hit2]);

        expect(out[0].referencedImages).toHaveLength(1);
        expect(out[1].referencedImages).toEqual([]);
    });

    it('gleicher Hash, unterschiedlicher kind → beide bleiben (Beschreibung + Tabelle)', () => {
        const desc = { id: 'uuid-d', payload: { kind: 'image_description', image_hash: HASH_1, page_numbers: [1] } };
        const table = { id: 'uuid-t', payload: { kind: 'image_table', image_hash: HASH_1, page_numbers: [1] } };

        expect(dedupeResults([desc, table])).toEqual([desc, table]);
    });

    it('exaktes Duplikat eigenständig (gleicher hash + kind) → zweites verworfen', () => {
        const a = { id: 'uuid-a', payload: { kind: 'image_description', image_hash: HASH_1, page_numbers: [1] } };
        const b = { id: 'uuid-b', payload: { kind: 'image_description', image_hash: HASH_1, page_numbers: [1] } };

        expect(dedupeResults([a, b])).toEqual([a]);
    });

    it('Text-Treffer bleiben unverändert; Nicht-Array-Input unverändert zurückgegeben', () => {
        const textHit = { id: 'uuid-t', payload: { kind: 'text', text: 'x' } };

        expect(dedupeResults([textHit])[0]).toBe(textHit);
        expect(dedupeResults('not an array')).toBe('not an array');
        expect(dedupeResults([])).toEqual([]);
    });

    it('Anhang ohne Hash → bleibt erhalten', () => {
        const hit = { id: 'uuid-t', payload: { kind: 'text' }, referencedImages: [{ description: 'ohne Hash' }] };

        const out = dedupeResults([hit]);

        expect(out[0].referencedImages).toHaveLength(1);
    });
});

describe('ImageLinker.resolveLinks', () => {
    it('Text→Bild (SQL): Beschreibung + Tabellen-Markdown + Seitenkontext werden angehängt', async () => {
        const store = makeAnalysisStore({
            rows: {
                [HASH_1]: {
                    hash: HASH_1, description: 'Eine Tabelle', isTable: true,
                    tableJson: { title: null, headers: ['A', 'B'], rows: [['1', '2']] },
                    linkedTextIds: null
                }
            },
            contexts: { [HASH_1]: { path: PATH, page: 3, caption: 'Cap' } }
        });
        const linker = makeLinker({ imageAnalysisStore: store });
        const hit = {
            id: 'uuid-t', score: 0.9,
            payload: { text: 'Text', path: PATH, source: PATH, page_numbers: [2], kind: 'text', referenced_image_ids: [HASH_1] }
        };

        const out = await linker.resolveLinks(hit);

        expect(out.id).toBe('uuid-t');
        expect(out.referencedImages).toHaveLength(1);
        expect(out.referencedImages[0]).toMatchObject({
            image_hash: HASH_1,
            description: 'Eine Tabelle',
            isTable: true,
            page: 3,
            caption: 'Cap',
            includeImageData: true
        });
        expect(out.referencedImages[0].tableMarkdown).toContain('| A | B |');
    });

    it('Text→Bild (Qdrant-Fallback ohne Store): Metadaten aus dem Bild-Punkt', async () => {
        const qdrant = makeQdrant({ points: [imagePoint('uuid-i', HASH_1, { text: 'Beschreibung', pages: [4] })] });
        const linker = makeLinker({ qdrant });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out.referencedImages[0]).toMatchObject({
            image_hash: HASH_1,
            description: 'Beschreibung',
            isTable: false,
            page: 4
        });
    });

    it('nicht-analysiertes Bild → übersprungen; nichts gefunden → Treffer unverändert', async () => {
        const linker = makeLinker({ imageAnalysisStore: makeAnalysisStore(), qdrant: makeQdrant() });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out).toBe(hit);
        expect(out.referencedImages).toBeUndefined();
    });

    it('Bild→Text: linked_text_ids aus dem Payload, verwaiste UUIDs werden übersprungen', async () => {
        const qdrant = makeQdrant({ records: { 'uuid-1': textPoint('uuid-1', { text: 'Kontext', pages: [2], chunkIndex: 1 }) } });
        const linker = makeLinker({ qdrant });
        const hit = {
            id: 'uuid-i', score: 0.9,
            payload: { kind: 'image_description', image_hash: HASH_1, linked_text_ids: ['uuid-1', 'uuid-2'] }
        };

        const out = await linker.resolveLinks(hit);

        expect(out.linkedTextChunks).toHaveLength(1);
        expect(out.linkedTextChunks[0]).toMatchObject({ id: 'uuid-1', text: 'Kontext', path: PATH, chunk_index: 1 });
    });

    it('Bild→Text per SQL (Payload ohne linked_text_ids)', async () => {
        const store = makeAnalysisStore({ rows: { [HASH_1]: { hash: HASH_1, linkedTextIds: ['uuid-1'] } } });
        const qdrant = makeQdrant({ records: { 'uuid-1': textPoint('uuid-1') } });
        const linker = makeLinker({ imageAnalysisStore: store, qdrant });
        const hit = { id: 'uuid-i', payload: { kind: 'image_table', image_hash: HASH_1 } };

        const out = await linker.resolveLinks(hit);

        expect(qdrant.calls.retrieve[0].ids).toEqual(['uuid-1']);
        expect(out.linkedTextChunks).toHaveLength(1);
    });

    it('Bild-Treffer ohne linked ids → unverändert', async () => {
        const linker = makeLinker();
        const hit = { id: 'uuid-i', payload: { kind: 'image_description', image_hash: HASH_1 } };

        const out = await linker.resolveLinks(hit);

        expect(out).toBe(hit);
    });

    it('Token-Budgeting: maxImagesPerResult begrenzt die Bild-Payloads', async () => {
        const rows = {};
        for (let i = 1; i <= 5; i++) rows[`h${i}`] = { hash: `h${i}`, description: `Bild ${i}`, isTable: false };
        const linker = makeLinker({ imageAnalysisStore: makeAnalysisStore({ rows }), config: makeConfig({ maxImagesPerResult: 3 }) });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: ['h1', 'h2', 'h3', 'h4', 'h5'] } };

        const out = await linker.resolveLinks(hit);

        expect(out.referencedImages.map((img) => img.includeImageData)).toEqual([true, true, true, false, false]);
    });

    it('maxImagesPerResult=0 → keine Bild-Payloads', async () => {
        const rows = { [HASH_1]: { hash: HASH_1, description: 'Bild', isTable: false } };
        const linker = makeLinker({ imageAnalysisStore: makeAnalysisStore({ rows }), config: makeConfig({ maxImagesPerResult: 0 }) });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out.referencedImages[0].includeImageData).toBe(false);
    });

    it('opts.maxImagesPerResult überschreibt die Config', async () => {
        const rows = {
            [HASH_1]: { hash: HASH_1, description: 'Bild 1', isTable: false },
            [HASH_2]: { hash: HASH_2, description: 'Bild 2', isTable: false }
        };
        const linker = makeLinker({ imageAnalysisStore: makeAnalysisStore({ rows }) });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1, HASH_2] } };

        const out = await linker.resolveLinks(hit, { maxImagesPerResult: 0 });

        expect(out.referencedImages.map((img) => img.includeImageData)).toEqual([false, false]);
    });

    it('imageData: echtes Bild via imageStore (Data-URI), nur im Budget', async () => {
        const filePath = join(imgDir, 'image_1.png');
        writeFileSync(filePath, Buffer.from('fakepng'));
        const imageStore = {
            async resolveByHash(hash) {
                return hash === HASH_1 ? { absPath: filePath, mimeType: 'image/png' } : null;
            }
        };
        const rows = {
            [HASH_1]: { hash: HASH_1, description: 'Bild 1', isTable: false },
            [HASH_2]: { hash: HASH_2, description: 'Bild 2', isTable: false }
        };
        const linker = makeLinker({
            imageAnalysisStore: makeAnalysisStore({ rows }),
            imageStore,
            config: makeConfig({ maxImagesPerResult: 1 })
        });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1, HASH_2] } };

        const out = await linker.resolveLinks(hit);

        expect(out.referencedImages[0].includeImageData).toBe(true);
        expect(out.referencedImages[0].imageData.startsWith('data:image/png;base64,')).toBe(true);
        expect(out.referencedImages[1].includeImageData).toBe(false);
        expect(out.referencedImages[1].imageData).toBeUndefined();
    });

    it('resolveImageLinks=false → Treffer unverändert, keine Queries', async () => {
        const store = makeAnalysisStore({ rows: { [HASH_1]: { hash: HASH_1, description: 'x' } } });
        const qdrant = makeQdrant({ points: [textPoint('uuid-1', { referencedImageIds: [HASH_1] })] });
        const linker = makeLinker({ config: makeConfig({ resolveImageLinks: false }), imageAnalysisStore: store, qdrant });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out).toBe(hit);
        expect(qdrant.calls.scroll).toHaveLength(0);
        expect(store.calls.findByHash).toHaveLength(0);
        expect(store.calls.listContext).toHaveLength(0);
    });

    it('Fehler während der Anreicherung → Treffer unverändert (kein Throw)', async () => {
        const store = {
            async findByHash() { throw new Error('db down'); },
            async listContext() { throw new Error('db down'); }
        };
        const linker = makeLinker({ imageAnalysisStore: store, qdrant: makeQdrant({ failScroll: 'qdrant down' }) });
        const hit = { id: 'uuid-t', payload: { kind: 'text', referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out).toBe(hit);
    });

    it('flacher Chunk (metadata-Shape) wird ebenfalls angereichert', async () => {
        const rows = { [HASH_1]: { hash: HASH_1, description: 'Bild', isTable: false } };
        const linker = makeLinker({ imageAnalysisStore: makeAnalysisStore({ rows }) });
        const hit = { text: 'chunk', score: 0.7, metadata: { path: PATH, page_numbers: [1], referenced_image_ids: [HASH_1] } };

        const out = await linker.resolveLinks(hit);

        expect(out.text).toBe('chunk');
        expect(out.referencedImages).toHaveLength(1);
    });
});