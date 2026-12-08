import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const axiosMock = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('axios', () => ({ default: axiosMock }));

import { DoclingProcessor } from '../src/Services/File/DoclingProcessor.js';
import { ImageLinker } from '../src/Services/Image/ImageLinker.js';
import { ImageStore } from '../src/Models/ImageStore.js';

const dirs = [];

/** In-Memory-Fake-Store mit async Store-Interface (Merge-Semantik, latest-wins). */
function makeFakeStore() {
    const entries = new Map();
    return {
        async upsert(relPath, meta = {}) {
            const existing = entries.get(relPath) || {};
            const entry = { ...existing, ...meta, path: relPath, updatedAt: new Date().toISOString() };
            entries.set(relPath, entry);
            return entry;
        },
        async list() {
            return [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
        },
        async get(relPath) {
            return entries.get(relPath) || null;
        },
        async close() {}
    };
}

/** Temp-Ordner als storage-Root + Fakes (embeddings/qdrant/store/logger). */
function makeEnv({ maxFileSizeMb = 1024 } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'doclingproc-'));
    dirs.push(dir);
    const config = {
        storage: { root: dir, maxFileSizeMb },
        docling: {
            url: 'http://docling:5001',
            apiKey: 'dk-test',
            timeoutSec: 300,
            maxTokens: 512,
            useMarkdownTables: true,
            useMarkdownImages: false,
            ocr: true
        }
    };
    const store = makeFakeStore();
    const embeddings = { embed: vi.fn().mockResolvedValue([0.1, 0.2]) };
    const qdrant = {
        upsertBatch: vi.fn().mockResolvedValue(undefined),
        deleteBySource: vi.fn().mockResolvedValue(undefined)
    };
    const logger = { log: vi.fn(), error: vi.fn() };
    return { dir, config, store, embeddings, qdrant, logger };
}

function makeJob(path, event) {
    return { id: `job-${path}-${event}`, path, event, status: 'processing' };
}

/** 1x1-Pixel-PNG als Base64 (kleiner gültiger Payload für Data-URIs). */
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** Fake-ImageStore (save/deleteByFile als Spies). */
function makeFakeImages() {
    return {
        save: vi.fn().mockResolvedValue(undefined),
        deleteByFile: vi.fn().mockResolvedValue(undefined)
    };
}

/** Gültiges Picture-Objekt (Data-URI, prov, captions, size). */
function makePicture({ page = 1, captions = [], width = 200, height = 150, mime = 'image/png' } = {}) {
    return {
        label: 'picture',
        prov: [{ page_no: page, bbox: { l: 1, t: 1, r: 2, b: 2 } }],
        captions,
        image: {
            mimetype: mime,
            size: { width, height },
            uri: `data:${mime};base64,${PNG_B64}`
        }
    };
}

beforeEach(() => {
    axiosMock.post.mockReset();
    axiosMock.get.mockReset();
});

afterEach(() => {
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('DoclingProcessor', () => {
    it('validiert embeddings und qdrant im Konstruktor', () => {
        const { config, store } = makeEnv();
        expect(() => new DoclingProcessor({ config, store })).toThrow('embeddings');
        expect(() => new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() } })).toThrow('qdrant');
        expect(() => new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant: {} })).toThrow('qdrant');
    });

    it('create: Happy Path (chunk → embed → upsert, Store done + chunkCount)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: ['H1'], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: ['H2'], page_numbers: [2], chunk_index: 1, captions: ['c'] }
        ] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(axiosMock.post).toHaveBeenCalledTimes(1);
        const [url, , cfg] = axiosMock.post.mock.calls[0];
        expect(url).toBe('http://docling:5001/v1/chunk/hybrid/file');
        expect(cfg.headers['X-Api-Key']).toBe('dk-test');
        expect(embeddings.embed).toHaveBeenCalledTimes(2);
        expect(embeddings.embed).toHaveBeenNthCalledWith(1, 'chunk1');
        expect(embeddings.embed).toHaveBeenNthCalledWith(2, 'chunk2');
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
        const [batch] = qdrant.upsertBatch.mock.calls[0];
        expect(batch).toHaveLength(2);
        expect(batch[0]).toEqual({
            vector: [0.1, 0.2],
            text: 'chunk1', path: 'a.pdf', source: 'a.pdf',
            headings: ['H1'], page_numbers: [1], chunk_index: 0, captions: [],
            referenced_image_ids: []
        });
        expect(batch[1]).toEqual({
            vector: [0.1, 0.2],
            text: 'chunk2', path: 'a.pdf', source: 'a.pdf',
            headings: ['H2'], page_numbers: [2], chunk_index: 1, captions: ['c'],
            referenced_image_ids: []
        });
        const entry = await store.get('a.pdf');
        expect(entry.status).toBe('done');
        expect(entry.chunkCount).toBe(2);
    });

    it('modify: Orphan-Schutz (deleteBySource vor den upserts)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.process(makeJob('a.pdf', 'modify'));

        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(1);
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('a.pdf');
        expect(qdrant.deleteBySource.mock.invocationCallOrder[0]).toBeLessThan(qdrant.upsertBatch.mock.invocationCallOrder[0]);
    });

    it('force: bereits done + mtime unverändert → NEU verarbeiten (kein Skip, deleteBySource + upsert)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        const abs = join(dir, 'a.pdf');
        writeFileSync(abs, 'pdf-content');
        const stats = await import('node:fs/promises').then((m) => m.stat(abs));

        // Store: bereits `done` mit identischer mtime → ohne force würde es skippen.
        await store.upsert('a.pdf', {
            size: stats.size,
            mtime: stats.mtime.toISOString(),
            status: 'done',
            lastEvent: 'create'
        });
        axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process({ ...makeJob('a.pdf', 'modify'), force: true });

        expect(result.status).toBe('done');
        expect(axiosMock.post).toHaveBeenCalledTimes(1);
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('a.pdf');
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
    });

    it('ohne force: bereits done + mtime unverändert → skipped (kein docling-Call)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        const abs = join(dir, 'a.pdf');
        writeFileSync(abs, 'pdf-content');
        const stats = await import('node:fs/promises').then((m) => m.stat(abs));

        await store.upsert('a.pdf', {
            size: stats.size,
            mtime: stats.mtime.toISOString(),
            status: 'done',
            lastEvent: 'create'
        });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'modify'));

        expect(result.status).toBe('skipped');
        expect(axiosMock.post).not.toHaveBeenCalled();
        expect(qdrant.upsertBatch).not.toHaveBeenCalled();
    });

    it('delete: Chunks entfernen + Tombstone', async () => {
        const { config, store, qdrant } = makeEnv();
        const processor = new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'delete'));

        expect(result.status).toBe('deleted');
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('a.pdf');
        const entry = await store.get('a.pdf');
        expect(entry.status).toBe('deleted');
        expect(entry.deletedAt).toBeTruthy();
    });

    it('delete: Processing-Daten zurückgesetzt (processedAt/chunkCount/imageCount/duration → null)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: ['H1'], page_numbers: [1], chunk_index: 0, captions: [] }
        ] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        // Erst verarbeiten (done, mit chunkCount/processedAt/duration)
        await processor.process(makeJob('a.pdf', 'create'));
        const before = await store.get('a.pdf');
        expect(before.status).toBe('done');
        expect(before.chunkCount).toBe(1);
        expect(before.processedAt).toBeTruthy();
        expect(before.processingDurationMs).toBeTypeOf('number');

        // Dann löschen → alle Processing-Daten müssen zurückgesetzt sein
        const result = await processor.process(makeJob('a.pdf', 'delete'));
        expect(result.status).toBe('deleted');
        const entry = await store.get('a.pdf');
        expect(entry.status).toBe('deleted');
        expect(entry.deletedAt).toBeTruthy();
        expect(entry.processedAt).toBeNull();
        expect(entry.startedAt).toBeNull();
        expect(entry.finishedAt).toBeNull();
        expect(entry.chunkCount).toBeNull();
        expect(entry.processingDurationMs).toBeNull();
        expect(entry.imageCount).toBeNull();
    });

    it('ENOENT-Race: Datei weg → wie delete behandeln', async () => {
        const { dir, config, store, qdrant } = makeEnv();
        const abs = join(dir, 'a.pdf');
        writeFileSync(abs, 'content');
        const processor = new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant });
        rmSync(abs);
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('deleted');
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('a.pdf');
        const entry = await store.get('a.pdf');
        expect(entry.status).toBe('deleted');
    });

    it('Size-Limit: > maxFileSizeMb → skipped (kein docling-Call)', async () => {
        const { dir, config, store, qdrant } = makeEnv({ maxFileSizeMb: 1 });
        writeFileSync(join(dir, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
        const processor = new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant });
        const result = await processor.process(makeJob('big.bin', 'create'));

        expect(result.status).toBe('skipped');
        expect(axiosMock.post).not.toHaveBeenCalled();
        expect(qdrant.upsertBatch).not.toHaveBeenCalled();
        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(1);
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('big.bin');
        const entry = await store.get('big.bin');
        expect(entry.status).toBe('skipped');
        expect(entry.chunkCount).toBe(0);
    });

    it('Size-Limit: Skip-Cleanup mit Bildern → deleteBySource + images.deleteByFile + Store skipped (chunkCount=0, imageCount=null)', async () => {
        const { dir, config, store, qdrant } = makeEnv({ maxFileSizeMb: 1 });
        writeFileSync(join(dir, 'big.bin'), Buffer.alloc(2.5 * 1024 * 1024));
        const images = makeFakeImages();
        const processor = new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant, images });
        const result = await processor.process(makeJob('big.bin', 'create'));

        expect(result.status).toBe('skipped');
        expect(axiosMock.post).not.toHaveBeenCalled();
        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(1);
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('big.bin');
        expect(images.deleteByFile).toHaveBeenCalledTimes(1);
        expect(images.deleteByFile).toHaveBeenCalledWith('big.bin');
        const entry = await store.get('big.bin');
        expect(entry.status).toBe('skipped');
        expect(entry.chunkCount).toBe(0);
        expect(entry.imageCount).toBeNull();
    });

    it('docling 500: process() rejectet (retrybar, kein noRetry)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockRejectedValue(Object.assign(new Error('Internal Server Error'), { response: { status: 500 } }));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const err = await processor.process(makeJob('a.pdf', 'create')).catch((e) => e);
        expect(err.response.status).toBe(500);
        expect(err.noRetry).toBeUndefined();
    });

    it('docling 422: process() rejectet + noRetry', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockRejectedValue(Object.assign(new Error('Unprocessable Entity'), { response: { status: 422 } }));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toMatchObject({ noRetry: true });
    });

    it('Abort: abgebrochenes Signal → AbortError + Signal an axios übergeben', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const controller = new AbortController();
        controller.abort();
        await expect(processor.process(makeJob('a.pdf', 'create'), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        const [, , cfg] = axiosMock.post.mock.calls[0];
        expect(cfg.signal).toBe(controller.signal);
    });

    it('0 Chunks: done, chunkCount 0, kein embed/upsert', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'empty.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('empty.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(embeddings.embed).not.toHaveBeenCalled();
        expect(qdrant.upsertBatch).not.toHaveBeenCalled();
        const entry = await store.get('empty.pdf');
        expect(entry.chunkCount).toBe(0);
    });

    it('chunk(): sendet die 4 Bild-Felder (extractImages !== false)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.include_converted_doc).toBe('true');
        expect(entries.convert_image_export_mode).toBe('embedded');
        expect(entries.convert_include_images).toBe('true');
        expect(entries.convert_images_scale).toBe('1');
    });

    it('chunk(): sendet konfigurierte imagesScale', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.imagesScale = 2.5;
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.convert_images_scale).toBe('2.5');
    });

    it('chunk(): extractImages=false → keine der 4 Bild-Felder (Backward-Compat)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.extractImages = false;
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.include_converted_doc).toBeUndefined();
        expect(entries.convert_image_export_mode).toBeUndefined();
        expect(entries.convert_include_images).toBeUndefined();
        expect(entries.convert_images_scale).toBeUndefined();
    });

    it('chunk(): sendet chunking_merge_peers=true wenn mergePeers=true', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.mergePeers = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.chunking_merge_peers).toBe('true');
    });

    it('chunk(): sendet chunking_merge_peers=false wenn mergePeers=false', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.mergePeers = false;
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.chunking_merge_peers).toBe('false');
    });

    it('chunk(): sendet chunking_merge_peers=true wenn mergePeers nicht gesetzt (Backward-Compat)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        // AltConfig ohne mergePeers (makeEnv setzt es nicht) → Default true
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await processor.chunk(makeJob('a.pdf', 'create'));

        const form = axiosMock.post.mock.calls[0][1];
        const entries = Object.fromEntries(form.entries());
        expect(entries.chunking_merge_peers).toBe('true');
    });

    it('processUpsert: Bilder extrahieren + speichern (imageCount im Store)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: {
            chunks: [{ text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] }],
            documents: [{ content: { json_content: { pictures: [
                makePicture({ page: 1, captions: ['Abb. 1'], width: 200, height: 150 }),
                makePicture({ page: 2, captions: [{ text: 'Abb. 2' }], width: 300, height: 200 })
            ] } } }]
        } });

        const images = makeFakeImages();
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(images.save).toHaveBeenCalledTimes(1);
        expect(images.save).toHaveBeenCalledWith('a.pdf', [
            { name: 'image_1.png', mimeType: 'image/png', data: PNG_B64, page: 1, caption: 'Abb. 1', width: 200, height: 150 },
            { name: 'image_2.png', mimeType: 'image/png', data: PNG_B64, page: 2, caption: 'Abb. 2', width: 300, height: 200 }
        ]);
        const entry = await store.get('a.pdf');
        expect(entry.imageCount).toBe(2);
    });

    it('processUpsert: 0 Bilder (zu klein) → save NICHT, imageCount 0, done', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: {
            chunks: [{ text: 'chunk1' }],
            documents: [{ content: { json_content: { pictures: [makePicture({ width: 50, height: 50 })] } } }]
        } });

        const images = makeFakeImages();
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(images.save).not.toHaveBeenCalled();
        const entry = await store.get('a.pdf');
        expect(entry.imageCount).toBe(0);
    });

    it('processUpsert: document=null → Chunks trotzdem upsertet, imageCount 0', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

        const images = makeFakeImages();
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(embeddings.embed).toHaveBeenCalledTimes(1);
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
        expect(images.save).not.toHaveBeenCalled();
        const entry = await store.get('a.pdf');
        expect(entry.imageCount).toBe(0);
    });

    it('processUpsert: images.save wirft → process() rejectet (Qdrant nicht angefasst)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockResolvedValue({ data: {
            chunks: [{ text: 'chunk1' }],
            documents: [{ content: { json_content: { pictures: [makePicture()] } } }]
        } });

        const images = makeFakeImages();
        images.save.mockRejectedValue(new Error('disk full'));
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images });

        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toThrow('disk full');
        expect(qdrant.upsertBatch).not.toHaveBeenCalled();
        // Neues Verhalten: Store wurde VOR docling mit size + status 'processing'
        // angelegt (kein "0 Bytes"); die docling-Ergebnisse (chunkCount) fehlen noch.
        const entry = await store.get('a.pdf');
        expect(entry).not.toBeNull();
        expect(entry.status).toBe('processing');
        expect(entry.size).toBeTypeOf('number');
        expect(entry.chunkCount).toBeNull();
    });

    it('docling-Fehler: Store hat size + status processing (kein "0 Bytes")', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'content');
        axiosMock.post.mockRejectedValue(Object.assign(new Error('Gateway Timeout'), { response: { status: 504 } }));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toMatchObject({ response: { status: 504 } });

        // Vor docling wurde die Datei mit echter Größe + status 'processing' in der
        // DB angelegt → die UI zeigt die korrekte Größe, auch wenn docling fehlschlägt.
        // (FileService._markFileError setzt danach status 'error'; size bleibt erhalten.)
        const entry = await store.get('a.pdf');
        expect(entry).not.toBeNull();
        expect(entry.size).toBeTypeOf('number');
        expect(entry.size).toBeGreaterThan(0);
        expect(entry.status).toBe('processing');
        expect(entry.chunkCount).toBeNull();
        expect(entry.imageCount).toBeNull();
        expect(entry.processingDurationMs).toBeNull();
    });

    it('processDelete: images.deleteByFile wird aufgerufen (vor dem Tombstone)', async () => {
        const { config, store, qdrant } = makeEnv();
        store.upsert = vi.fn(store.upsert);
        const images = makeFakeImages();
        const processor = new DoclingProcessor({ config, store, embeddings: { embed: vi.fn() }, qdrant, images });
        const result = await processor.process(makeJob('a.pdf', 'delete'));

        expect(result.status).toBe('deleted');
        expect(images.deleteByFile).toHaveBeenCalledTimes(1);
        expect(images.deleteByFile).toHaveBeenCalledWith('a.pdf');
        expect(images.deleteByFile.mock.invocationCallOrder[0]).toBeLessThan(store.upsert.mock.invocationCallOrder[0]);
    });

    it('extractImages: Filter (min-Größe) + Cap (maxImagesPerFile) + sequenzielle Namen', () => {
        const { config, store, embeddings, qdrant } = makeEnv();
        config.docling.minImageWidth = 100;
        config.docling.minImageHeight = 100;
        config.docling.maxImagesPerFile = 2;
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });

        const document = { json_content: { pictures: [
            makePicture({ width: 50, height: 50 }),
            makePicture({ page: 1, width: 200, height: 150 }),
            makePicture({ page: 2, width: 300, height: 200 }),
            makePicture({ page: 3, width: 400, height: 300 })
        ] } };

        const images = processor.extractImages(document);
        expect(images).toHaveLength(2);
        expect(images[0].name).toBe('image_1.png');
        expect(images[1].name).toBe('image_2.png');
        expect(images[0].page).toBe(1);
        expect(images[1].page).toBe(2);
    });

    it('extractImages: maxImagesPerFile=0 → kein Cap', () => {
        const { config, store, embeddings, qdrant } = makeEnv();
        config.docling.minImageWidth = 100;
        config.docling.minImageHeight = 100;
        config.docling.maxImagesPerFile = 0;
        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });

        const document = { json_content: { pictures: [
            makePicture({ width: 50, height: 50 }),
            makePicture({ width: 200, height: 150 }),
            makePicture({ width: 300, height: 200 }),
            makePicture({ width: 400, height: 300 })
        ] } };

        const images = processor.extractImages(document);
        expect(images).toHaveLength(3);
        expect(images.map((i) => i.name)).toEqual(['image_1.png', 'image_2.png', 'image_3.png']);
    });

    it('batchFallback: batchSize=1 → 1 upsertBatch-Call pro Punkt', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.batchSize = 1;
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] },
            { text: 'chunk3', headings: [], page_numbers: [3], chunk_index: 2, captions: [] }
        ] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(3);
        expect(qdrant.upsertBatch.mock.calls[0][0]).toHaveLength(1);
        expect(qdrant.upsertBatch.mock.calls[0][0][0].text).toBe('chunk1');
        expect(qdrant.upsertBatch.mock.calls[1][0]).toHaveLength(1);
        expect(qdrant.upsertBatch.mock.calls[1][0][0].text).toBe('chunk2');
        expect(qdrant.upsertBatch.mock.calls[2][0]).toHaveLength(1);
        expect(qdrant.upsertBatch.mock.calls[2][0][0].text).toBe('chunk3');
    });

    it('batchFallback: batchSize=2 → 2 Calls (2 Points + 1 Punkt)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.batchSize = 2;
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] },
            { text: 'chunk3', headings: [], page_numbers: [3], chunk_index: 2, captions: [] }
        ] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(2);
        expect(qdrant.upsertBatch.mock.calls[0][0]).toHaveLength(2);
        expect(qdrant.upsertBatch.mock.calls[0][0].map((p) => p.text)).toEqual(['chunk1', 'chunk2']);
        expect(qdrant.upsertBatch.mock.calls[1][0]).toHaveLength(1);
        expect(qdrant.upsertBatch.mock.calls[1][0][0].text).toBe('chunk3');
    });

    it('batchFallback: kein batchSize (Default 150) → 1 Call mit allen Points', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        // AltConfig ohne batchSize → Default 150 → 1 Call
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] }
        ] } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const result = await processor.process(makeJob('a.pdf', 'create'));

        expect(result.status).toBe('done');
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
        const [batch] = qdrant.upsertBatch.mock.calls[0];
        expect(batch).toHaveLength(2);
        expect(batch.map((p) => p.text)).toEqual(['chunk1', 'chunk2']);
    });
    it('abort während embed-Loop (nicht chunk()) → AbortError, 1× deleteBySource (pre-loop), kein upsert', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] }
        ] } });

        const controller = new AbortController();
        embeddings.embed.mockImplementation(async () => {
            controller.abort();
            return [0.1];
        });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await expect(processor.process(makeJob('a.pdf', 'create'), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });

        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(1);
        expect(qdrant.upsertBatch).not.toHaveBeenCalled();
    });

    it('batch-Fallback mid-loop: upsertBatch wirft im 2. Batch → Original-Fehler rethrown, 2× deleteBySource', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.batchSize = 1;
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] },
            { text: 'chunk3', headings: [], page_numbers: [3], chunk_index: 2, captions: [] }
        ] } });

        const origError = new Error('Qdrant upsert failed');
        qdrant.upsertBatch
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(origError);

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toBe(origError);

        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(2);
        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(2);
        expect(qdrant.deleteBySource).toHaveBeenCalledWith('a.pdf');
    });

    it('batch-Fallback: Cleanup (deleteBySource) wirft → Original-Fehler rethrown, Cleanup geloggt', async () => {
        const { dir, config, store, embeddings, qdrant, logger } = makeEnv();
        config.docling.batchSize = 1;
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] }
        ] } });

        const origError = new Error('Qdrant upsert failed');
        qdrant.upsertBatch
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(origError);
        qdrant.deleteBySource
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('cleanup failed'));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, logger });
        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toBe(origError);

        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(2);
        expect(logger.error).toHaveBeenCalledWith('[DoclingProcessor]', 'Cleanup (deleteBySource) im Fehler-Pfad fehlgeschlagen', { path: 'a.pdf', error: 'cleanup failed' });
    });

    it('Normalfall: single upsertBatch wirft → kein Cleanup (deleteBySource nur pre-loop), Original-Fehler rethrown', async () => {
        const { dir, config, store, embeddings, qdrant, logger } = makeEnv();
        writeFileSync(join(dir, 'a.pdf'), 'pdf-content');
        axiosMock.post.mockResolvedValue({ data: { chunks: [
            { text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
            { text: 'chunk2', headings: [], page_numbers: [2], chunk_index: 1, captions: [] }
        ] } });

        const origError = new Error('Qdrant upsert failed');
        qdrant.upsertBatch.mockRejectedValue(origError);

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant, logger });
        await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toBe(origError);

        expect(qdrant.deleteBySource).toHaveBeenCalledTimes(1);
        expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
        expect(logger.error).not.toHaveBeenCalled();
    });

    describe('Bild-Analyse-Integration (Schritt 4)', () => {
        function makeFakeImageAnalysis() {
            return { enqueueImages: vi.fn().mockResolvedValue(0) };
        }

        function makeFakeImagesWithList(names) {
            return {
                save: vi.fn().mockResolvedValue(undefined),
                deleteByFile: vi.fn().mockResolvedValue(undefined),
                list: vi.fn().mockResolvedValue(names.map((name) => ({ name })))
            };
        }

        function makeRealLinker() {
            return new ImageLinker({ config: { vision: {} }, qdrant: {} });
        }

        it('analyzeImages=true: enqueueImages wird NACH upsertBatch aufgerufen (Race-Schutz §2.1, nicht nach images.save())', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            config.vision = { analyzeImages: true };
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: {
                chunks: [{ text: 'chunk1', headings: [], page_numbers: [1], chunk_index: 0, captions: [] }],
                documents: [{ content: { json_content: { pictures: [makePicture()] } } }]
            } });

            const images = makeFakeImages();
            const imageAnalysisService = makeFakeImageAnalysis();
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images, imageAnalysisService });
            const result = await processor.process(makeJob('a.pdf', 'create'));

            expect(result.status).toBe('done');
            expect(imageAnalysisService.enqueueImages).toHaveBeenCalledTimes(1);
            expect(imageAnalysisService.enqueueImages).toHaveBeenCalledWith('a.pdf');
            const saveOrder = images.save.mock.invocationCallOrder[0];
            const upsertOrder = qdrant.upsertBatch.mock.invocationCallOrder[0];
            const enqueueOrder = imageAnalysisService.enqueueImages.mock.invocationCallOrder[0];
            expect(upsertOrder).toBeGreaterThan(saveOrder);
            expect(enqueueOrder).toBeGreaterThan(upsertOrder);
        });

        it('analyzeImages=false: enqueueImages wird nicht aufgerufen', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            config.vision = { analyzeImages: false };
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

            const imageAnalysisService = makeFakeImageAnalysis();
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, imageAnalysisService });
            const result = await processor.process(makeJob('a.pdf', 'create'));

            expect(result.status).toBe('done');
            expect(imageAnalysisService.enqueueImages).not.toHaveBeenCalled();
        });

        it('ohne vision-Config: enqueueImages wird nicht aufgerufen', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

            const imageAnalysisService = makeFakeImageAnalysis();
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, imageAnalysisService });
            const result = await processor.process(makeJob('a.pdf', 'create'));

            expect(result.status).toBe('done');
            expect(imageAnalysisService.enqueueImages).not.toHaveBeenCalled();
        });

        it('upsertBatch-Fehler: enqueueImages wird nicht aufgerufen (Fehler-Pfad)', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            config.vision = { analyzeImages: true };
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });
            qdrant.upsertBatch.mockRejectedValue(new Error('qdrant down'));

            const imageAnalysisService = makeFakeImageAnalysis();
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, imageAnalysisService });
            await expect(processor.process(makeJob('a.pdf', 'create'))).rejects.toThrow('qdrant down');

            expect(imageAnalysisService.enqueueImages).not.toHaveBeenCalled();
        });

        it('enqueueImages-Fehler: Job bleibt done (Best-Effort, geloggt)', async () => {
            const { dir, config, store, embeddings, qdrant, logger } = makeEnv();
            config.vision = { analyzeImages: true };
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [{ text: 'chunk1' }] } });

            const imageAnalysisService = makeFakeImageAnalysis();
            imageAnalysisService.enqueueImages.mockRejectedValue(new Error('db down'));
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, imageAnalysisService, logger });
            const result = await processor.process(makeJob('a.pdf', 'create'));

            expect(result.status).toBe('done');
            expect(logger.error).toHaveBeenCalledWith('[DoclingProcessor]', 'enqueueImages fehlgeschlagen — Bild-Analyse wird vom Sweep nachgeholt', { path: 'a.pdf', error: 'db down' });
        });

        it('referenced_image_ids: Markdown-Image + IMAGE_REF-Anker → Hashes im Payload, ohne Referenz leeres Array', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [
                { text: 'Siehe ![Diagramm](bilder/image_1.png) und [IMAGE_REF: image_2.png]', headings: [], page_numbers: [1], chunk_index: 0, captions: [] },
                { text: 'Normaler Text ohne Referenz', headings: [], page_numbers: [2], chunk_index: 1, captions: [] }
            ] } });

            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, imageLinker: makeRealLinker() });
            await processor.process(makeJob('a.pdf', 'create'));

            const [batch] = qdrant.upsertBatch.mock.calls[0];
            expect(batch[0].referenced_image_ids).toEqual([
                ImageStore.hashOf('a.pdf', 'image_1.png'),
                ImageStore.hashOf('a.pdf', 'image_2.png')
            ]);
            expect(batch[1].referenced_image_ids).toEqual([]);
        });

        it('referenced_image_ids: knownNames aus ImageStore.list (exakter Abgleich, unbekannte Namen ignoriert)', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [
                { text: 'Siehe ![a](image_1.png) und ![b](image_9.png)', headings: [], page_numbers: [1], chunk_index: 0, captions: [] }
            ] } });

            const images = makeFakeImagesWithList(['image_1.png', 'diagram.jpg']);
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images, imageLinker: makeRealLinker() });
            await processor.process(makeJob('a.pdf', 'create'));

            expect(images.list).toHaveBeenCalledWith('a.pdf');
            const [batch] = qdrant.upsertBatch.mock.calls[0];
            expect(batch[0].referenced_image_ids).toEqual([ImageStore.hashOf('a.pdf', 'image_1.png')]);
        });

        it('referenced_image_ids: images.list-Fehler → Default-Namesschema (image_N greift)', async () => {
            const { dir, config, store, embeddings, qdrant, logger } = makeEnv();
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [
                { text: 'Siehe ![a](image_1.png)', headings: [], page_numbers: [1], chunk_index: 0, captions: [] }
            ] } });

            const images = {
                save: vi.fn().mockResolvedValue(undefined),
                deleteByFile: vi.fn().mockResolvedValue(undefined),
                list: vi.fn().mockRejectedValue(new Error('db down'))
            };
            const processor = new DoclingProcessor({ config, store, embeddings, qdrant, images, imageLinker: makeRealLinker(), logger });
            await processor.process(makeJob('a.pdf', 'create'));

            expect(logger.error).toHaveBeenCalledWith('[DoclingProcessor]', 'images.list fehlgeschlagen — Default-Namesschema für Referenz-Extraktion', { path: 'a.pdf', error: 'db down' });
            const [batch] = qdrant.upsertBatch.mock.calls[0];
            expect(batch[0].referenced_image_ids).toEqual([ImageStore.hashOf('a.pdf', 'image_1.png')]);
        });

        it('referenced_image_ids: ohne imageLinker-Injektion greift der Standalone-Export', async () => {
            const { dir, config, store, embeddings, qdrant } = makeEnv();
            writeFileSync(join(dir, 'a.pdf'), 'content');
            axiosMock.post.mockResolvedValue({ data: { chunks: [
                { text: 'Siehe ![a](image_1.png)', headings: [], page_numbers: [1], chunk_index: 0, captions: [] }
            ] } });

            const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
            await processor.process(makeJob('a.pdf', 'create'));

            const [batch] = qdrant.upsertBatch.mock.calls[0];
            expect(batch[0].referenced_image_ids).toEqual([ImageStore.hashOf('a.pdf', 'image_1.png')]);
        });
    });
});

describe('chunk() async path', () => {
    it('async: task_id → poll success → result → { chunks, document }', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get
            .mockResolvedValueOnce({ data: { task_status: 'success' } })
            .mockResolvedValueOnce({ data: {
                chunks: [{ text: 'chunk1', headings: ['H1'], page_numbers: [1], chunk_index: 0, captions: [] }],
                documents: [{ content: { json_content: { pictures: [] } } }]
            } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const { chunks, document } = await processor.chunk(makeJob('a.pdf', 'create'));

        expect(axiosMock.post).toHaveBeenCalledTimes(1);
        expect(axiosMock.post.mock.calls[0][0]).toBe('http://docling:5001/v1/chunk/hybrid/file/async');
        expect(axiosMock.get).toHaveBeenCalledTimes(2);
        const pollUrl = axiosMock.get.mock.calls[0][0];
        expect(pollUrl).toContain('task-123');
        expect(pollUrl).toContain('wait=');
        expect(axiosMock.get.mock.calls[1][0]).toContain('/v1/result/task-123');
        expect(chunks).toHaveLength(1);
        expect(chunks[0].text).toBe('chunk1');
        expect(document).toEqual({ json_content: { pictures: [] } });
    });

    it('async: task failed → error (retryable, no noRetry)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get.mockResolvedValue({ data: { task_status: 'failure', error_message: 'boom' } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const err = await processor.chunk(makeJob('a.pdf', 'create')).catch((e) => e);

        expect(err.message).toContain('boom');
        expect(err.noRetry).toBeUndefined();
        expect(axiosMock.get).toHaveBeenCalledTimes(1);
    });

    it('async: 3 consecutive poll failures → throws (underlying error, no noRetry)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get.mockRejectedValue(Object.assign(new Error('Internal Server Error'), { response: { status: 500 } }));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        processor.sleep = vi.fn().mockResolvedValue(undefined); // Backoff ausblenden → test schnell
        const err = await processor.chunk(makeJob('a.pdf', 'create')).catch((e) => e);

        expect(err.response?.status).toBe(500);
        expect(err.noRetry).toBeUndefined();
        expect(axiosMock.get).toHaveBeenCalledTimes(3);
    });

    it('async: abort während backoff sleep → AbortError', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        const controller = new AbortController();
        let abortFired = false;
        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get.mockImplementation(async () => {
            if (!abortFired) {
                abortFired = true;
                controller.abort();
                return { data: { task_status: 'pending' } };
            }
            throw new Error('should not reach second poll');
        });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        await expect(processor.chunk(makeJob('a.pdf', 'create'), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(axiosMock.get).toHaveBeenCalledTimes(1);
    });

    it('async: timeout → error', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        config.docling.timeoutSec = 0.5;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get.mockResolvedValue({ data: { task_status: 'pending' } });

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const err = await processor.chunk(makeJob('a.pdf', 'create')).catch((e) => e);

        expect(err.message).toContain('timeout');
    });

    it('async: result fetch failure propagates (no noRetry)', async () => {
        const { dir, config, store, embeddings, qdrant } = makeEnv();
        config.docling.async = true;
        writeFileSync(join(dir, 'a.pdf'), 'content');

        axiosMock.post.mockResolvedValue({ data: { task_id: 'task-123' } });
        axiosMock.get
            .mockResolvedValueOnce({ data: { task_status: 'success' } })
            .mockRejectedValueOnce(Object.assign(new Error('Internal Server Error'), { response: { status: 500 } }));

        const processor = new DoclingProcessor({ config, store, embeddings, qdrant });
        const err = await processor.chunk(makeJob('a.pdf', 'create')).catch((e) => e);

        expect(err.response?.status).toBe(500);
        expect(err.noRetry).toBeUndefined();
        expect(axiosMock.get).toHaveBeenCalledTimes(2);
    });
});
