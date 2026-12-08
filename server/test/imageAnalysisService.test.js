import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ImageAnalysisService } from '../src/Services/Image/ImageAnalysisService.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

let imgDir;

function makeImg(name, size = 16) {
    const path = join(imgDir, name);
    writeFileSync(path, Buffer.alloc(size, 1));
    return path;
}

function makeConfig(overrides = {}) {
    return {
        vision: {
            analyzeImages: true,
            url: 'http://vision.local',
            model: 'llava',
            analysisConcurrency: 1,
            analysisPollIntervalSec: 10,
            analysisMaxRetries: 3,
            analysisRetryDelaySec: 10,
            analysisIndexTargets: 'both',
            analysisMaxImageBytes: 20,
            analysisMultipleTables: false,
            ...overrides
        }
    };
}

/** In-Memory-Fake von ImageAnalysisStore (camelCase-Rows, echte Claim-Semantik). */
function makeAnalysisStore({ fileImages = {} } = {}) {
    const rows = new Map();
    const iso = () => new Date().toISOString();
    const blank = (hash, fileId) => ({
        hash,
        fileId,
        status: 'pending',
        retries: 0,
        retryAt: null,
        description: null,
        isTable: false,
        tableJson: null,
        linkedTextIds: null,
        analysisDetail: null,
        indexedAt: null,
        model: null,
        error: null,
        createdAt: iso(),
        updatedAt: iso()
    });
    const store = {
        rows,
        get: (hash) => rows.get(hash) || null,
        async resetProcessingToPending() {
            let n = 0;
            for (const r of rows.values()) {
                if (r.status === 'processing') { r.status = 'pending'; n++; }
            }
            return n;
        },
        async claimNext(limit = 1) {
            const want = Math.max(1, limit);
            const due = Date.now();
            const claimed = [];
            for (const r of rows.values()) {
                if (claimed.length >= want) break;
                if (r.status !== 'pending') continue;
                if (r.retryAt && new Date(r.retryAt).getTime() > due) continue;
                r.status = 'processing';
                claimed.push({ ...r });
            }
            return claimed;
        },
        async markDone(hash, result) {
            const r = rows.get(hash);
            if (!r) return 0;
            Object.assign(r, {
                status: 'done',
                description: result.description ?? null,
                isTable: !!result.isTable,
                tableJson: result.tableJson ?? null,
                linkedTextIds: result.linkedTextIds ?? null,
                model: result.model ?? null,
                retries: 0,
                retryAt: null,
                error: null,
                updatedAt: iso()
            });
            return 1;
        },
        async markError(hash, error) {
            const r = rows.get(hash);
            if (!r) return 0;
            Object.assign(r, { status: 'error', error: String(error ?? '').slice(0, 512), updatedAt: iso() });
            return 1;
        },
        async markIndexed(hash) {
            const r = rows.get(hash);
            if (!r) return 0;
            r.indexedAt = iso();
            return 1;
        },
        async markPendingRetry(hash, retries, retryAt) {
            const r = rows.get(hash);
            if (!r) return 0;
            Object.assign(r, {
                status: 'pending',
                retries,
                retryAt: retryAt ? new Date(retryAt).toISOString() : null,
                updatedAt: iso()
            });
            return 1;
        },
        async setStatus(hash, status, extra = {}) {
            const r = rows.get(hash);
            if (!r) return 0;
            r.status = status;
            for (const [k, v] of Object.entries(extra)) r[k] = v;
            r.updatedAt = iso();
            return 1;
        },
        async listReindexCandidates(limit = 10) {
            return [...rows.values()]
                .filter((r) => r.status === 'done' && !r.indexedAt)
                .slice(0, limit)
                .map((r) => ({ ...r }));
        },
        async listRetryDue(limit = 10) {
            const due = Date.now();
            return [...rows.values()]
                .filter((r) => r.status === 'pending' && r.retryAt && new Date(r.retryAt).getTime() <= due)
                .slice(0, limit)
                .map((r) => ({ ...r }));
        },
        async listPending(limit = 10) {
            return [...rows.values()].filter((r) => r.status === 'pending').slice(0, limit).map((r) => ({ ...r }));
        },
        async ensureForFile(fileId) {
            let n = 0;
            for (const hash of fileImages[fileId] || []) {
                if (rows.has(hash)) continue;
                rows.set(hash, blank(hash, fileId));
                n++;
            }
            return n;
        },
        async listActive(limit = 200) {
            const order = { processing: 0, pending: 1, error: 2 };
            return [...rows.values()]
                .filter((r) => ['pending', 'processing', 'error'].includes(r.status))
                .sort((a, b) => (order[a.status] - order[b.status]) || a.createdAt.localeCompare(b.createdAt))
                .slice(0, limit)
                .map((r) => ({
                    hash: r.hash,
                    path: `docs/file-${r.fileId}.pdf`,
                    imageName: `image_${r.hash.slice(0, 4)}.png`,
                    page: 1,
                    status: r.status,
                    retries: r.retries,
                    error: r.error,
                    createdAt: r.createdAt,
                    updatedAt: r.updatedAt
                }));
        },
        async listContext(hashes) {
            const map = new Map();
            for (const hash of hashes || []) {
                const r = rows.get(hash);
                if (!r) continue;
                map.set(hash, { path: `docs/file-${r.fileId}.pdf`, page: 1, caption: null });
            }
            return map;
        },
        async stats() {
            const s = { pending: 0, processing: 0, done: 0, error: 0, skipped: 0, tables: 0, images: rows.size };
            for (const r of rows.values()) {
                if (s[r.status] !== undefined) s[r.status]++;
                if (r.isTable) s.tables++;
            }
            return s;
        },
        async findByHash(hash) {
            const r = rows.get(hash);
            return r ? { ...r } : null;
        }
    };
    return store;
}

function seedPending(store, hashes, overrides = {}) {
    for (const hash of hashes) {
        store.rows.set(hash, {
            hash,
            fileId: 1,
            status: 'pending',
            retries: 0,
            retryAt: null,
            description: null,
            isTable: false,
            tableJson: null,
            linkedTextIds: null,
            analysisDetail: null,
            indexedAt: null,
            model: null,
            error: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            ...overrides
        });
    }
}

function makeImageStore(files = {}) {
    return {
        async resolveByHash(hash) {
            const f = files[hash];
            if (!f) return null;
            return {
                absPath: f.absPath,
                name: f.name,
                mimeType: f.mimeType || 'image/png',
                size: f.size ?? 16,
                width: null,
                height: null,
                page: f.page ?? 1,
                caption: f.caption ?? null
            };
        }
    };
}

function makeVision({ responses = [], gate = null, fail = false } = {}) {
    const calls = [];
    return {
        calls,
        async describeStructured(image, { prompt, context, signal, detail } = {}) {
            calls.push({ image, prompt, context, signal, detail });
            if (gate) await gate;
            if (fail) throw new Error('vision 500');
            if (responses.length > 0) return responses.shift();
            return '{"description":"Beschreibung","is_table":false}';
        }
    };
}

function makeAbortableVision() {
    const calls = [];
    return {
        calls,
        async describeStructured(image, { signal } = {}) {
            calls.push(signal);
            await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, 100);
                const onAbort = () => {
                    clearTimeout(t);
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                };
                if (signal?.aborted) { onAbort(); return; }
                signal?.addEventListener('abort', onAbort, { once: true });
            });
            return '{"description":"ok","is_table":false}';
        }
    };
}

function makeQdrant({ fail = false } = {}) {
    const upserts = [];
    return {
        upserts,
        async upsertBatch(points) {
            if (fail) throw new Error('qdrant down');
            upserts.push(...points);
        }
    };
}

function makeEmbeddings() {
    const calls = [];
    return {
        calls,
        async embed(text) {
            calls.push(text);
            return [0.1, 0.2, 0.3];
        }
    };
}

function makeFileStore(ids = {}) {
    return {
        async ensureIds(paths) {
            return Object.fromEntries(paths.map((p) => [p, ids[p] ?? 1]));
        }
    };
}

function makeService({ config, store, images, vision, qdrant, embeddings, fileStore, imageLinker } = {}) {
    return new ImageAnalysisService({
        config: config || makeConfig(),
        imageAnalysisStore: store || makeAnalysisStore(),
        imageStore: images || makeImageStore(),
        visionService: vision || makeVision(),
        embeddingsService: embeddings === undefined ? makeEmbeddings() : embeddings,
        qdrantService: qdrant === undefined ? makeQdrant() : qdrant,
        fileStore: fileStore || makeFileStore(),
        imageLinker,
        logger: { log: () => {}, error: () => {} }
    });
}

async function waitFor(cond, timeout = 2000) {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > timeout) throw new Error('waitFor timeout');
        await new Promise((r) => setTimeout(r, 5));
    }
}

beforeEach(() => {
    imgDir = mkdtempSync(join(tmpdir(), 'imganalysis-'));
});

afterEach(() => {
    vi.useRealTimers();
});

describe('ImageAnalysisService', () => {
    it('dispatch: claimt pending-Zeilen und verarbeitet sie (done + model + context)', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png', page: 3, caption: 'Cap' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(store.get(HASH_A).description).toBe('Beschreibung');
        expect(store.get(HASH_A).model).toBe('llava');
        expect(vision.calls).toHaveLength(1);
        expect(vision.calls[0].context).toEqual({ path: 'docs/file-1.pdf', page: 3, caption: 'Cap' });
        expect(vision.calls[0].image.startsWith('data:image/png;base64,')).toBe(true);
        // Kein Detailgrad gesetzt → standard wird an den Vision-Call durchgereicht.
        expect(vision.calls[0].detail).toBeNull();
    });

    it('dispatch: analysisDetail der Zeile wird an describeStructured weitergereicht', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A], { analysisDetail: 'exhaustive' });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(vision.calls).toHaveLength(1);
        expect(vision.calls[0].detail).toBe('exhaustive');
    });

    it('retry nach Parse-Fehler: zweiter Vision-Call behält den Detailgrad bei', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A], { analysisDetail: 'detailed' });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        // Erstes Mal ungültiges JSON → Parse-Fallback-Retry; zweites Mal gültig.
        const vision = makeVision({ responses: ['kein json', '{"description":"Beschreibung","is_table":false}'] });
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(vision.calls).toHaveLength(2);
        expect(vision.calls[0].detail).toBe('detailed');
        expect(vision.calls[1].detail).toBe('detailed');
    });

    it('dispatch: Concurrency begrenzt parallele Worker', async () => {
        let release;
        const gate = new Promise((r) => (release = r));
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A, HASH_B, HASH_C]);
        const images = makeImageStore({
            [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' },
            [HASH_B]: { absPath: makeImg('b.png'), name: 'b.png' },
            [HASH_C]: { absPath: makeImg('c.png'), name: 'c.png' }
        });
        const vision = makeVision({ gate });
        const service = makeService({ config: makeConfig({ analysisConcurrency: 2 }), store, images, vision });

        await service.dispatch();
        await waitFor(() => vision.calls.length === 2);
        expect(vision.calls.length).toBe(2);

        release();
        await waitFor(() => [HASH_A, HASH_B, HASH_C].every((h) => store.get(h).status === 'done'));
        expect(vision.calls.length).toBe(3);
    });

    it('claim: Zeile mit Zukunfts-retry_at wird nicht geclampt', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A], { retryAt: new Date(Date.now() + 60000).toISOString() });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await new Promise((r) => setTimeout(r, 50));

        expect(store.get(HASH_A).status).toBe('pending');
        expect(vision.calls).toHaveLength(0);
    });

    it('retry: Fehler → markPendingRetry (retries+1, Zukunfts-retry_at), Zeile pending', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision({ fail: true });
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).retries === 1);

        const row = store.get(HASH_A);
        expect(row.status).toBe('pending');
        expect(row.retries).toBe(1);
        expect(new Date(row.retryAt).getTime()).toBeGreaterThan(Date.now());
        expect(vision.calls).toHaveLength(1);
    });

    it('retry: nach Max-Retries → markError mit Fehlermeldung', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision({ fail: true });
        const service = makeService({ config: makeConfig({ analysisMaxRetries: 2 }), store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).retries === 1);

        store.get(HASH_A).retryAt = new Date(Date.now() - 1000).toISOString();
        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'error');

        expect(vision.calls).toHaveLength(2);
        expect(store.get(HASH_A).error).toBe('vision 500');
    });

    it('fallback: ungültiges JSON → 1× Retry mit Nachweis-Prompt → Fallback Rohtext', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision({ responses: ['kein json', 'immer noch kein json'] });
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(vision.calls).toHaveLength(2);
        expect(vision.calls[1].prompt).toContain('Antworte erneut nur mit gültigem JSON');
        const row = store.get(HASH_A);
        expect(row.description).toBe('immer noch kein json');
        expect(row.isTable).toBe(false);
        expect(row.tableJson).toBeNull();
    });

    it('fallback: ungültig dann gültig → geparstes Ergebnis (kein Fallback)', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision({ responses: ['kaputt', '{"description":"Gut","is_table":true,"table":{"title":null,"headers":["A"],"rows":[["1"]]}}'] });
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        const row = store.get(HASH_A);
        expect(row.description).toBe('Gut');
        expect(row.isTable).toBe(true);
        expect(row.tableJson).toEqual({ title: null, headers: ['A'], rows: [['1']] });
    });

    it('enqueueImages: legt Zeilen an + sofortiger Dispatch', async () => {
        const store = makeAnalysisStore({ fileImages: { 1: [HASH_A] } });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision, fileStore: makeFileStore({ 'report.pdf': 1 }) });

        const created = await service.enqueueImages('report.pdf');
        expect(created).toBe(1);
        await waitFor(() => store.get(HASH_A).status === 'done');
        expect(vision.calls).toHaveLength(1);
    });

    it('enqueueImages: analyzeImages=false → No-Op (keine Zeilen)', async () => {
        const store = makeAnalysisStore({ fileImages: { 1: [HASH_A] } });
        const service = makeService({ config: makeConfig({ analyzeImages: false }), store });

        const created = await service.enqueueImages('report.pdf');
        expect(created).toBe(0);
        expect(store.rows.size).toBe(0);
    });

    it('race: Zeile zwischen Claim und Update gelöscht → kein Throw, Ergebnis verworfen', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const qdrant = makeQdrant();
        const vision = {
            async describeStructured() {
                store.rows.delete(HASH_A); // FK-CASCADE simuliert
                return '{"description":"x","is_table":false}';
            }
        };
        const service = makeService({ store, images, vision, qdrant });

        await expect(service.dispatch()).resolves.not.toThrow();
        await waitFor(() => !store.rows.has(HASH_A));
        await new Promise((r) => setTimeout(r, 50));

        expect(qdrant.upserts).toHaveLength(0);
    });

    it('reindex: done + indexed_at NULL → Qdrant-Upsert OHNE Vision-Call, indexed_at gesetzt', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'Eine Tabelle', isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: null, model: 'llava', error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const vision = makeVision();
        const qdrant = makeQdrant();
        const embeddings = makeEmbeddings();
        const service = makeService({ store, images: makeImageStore(), vision, qdrant, embeddings });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);

        expect(vision.calls).toHaveLength(0);
        expect(embeddings.calls).toEqual(['Eine Tabelle']);
        expect(qdrant.upserts).toHaveLength(1);
        expect(qdrant.upserts[0]).toMatchObject({ kind: 'image_description', text: 'Eine Tabelle', source: 'docs/file-1.pdf', image_hash: HASH_A });
    });

    it('reindex: Tabelle → zwei Punkte (image_description + image_table)', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'Tabelle X', isTable: true,
            tableJson: { title: null, headers: ['A', 'B'], rows: [['1', '2']] },
            linkedTextIds: null, indexedAt: null, model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const qdrant = makeQdrant();
        const service = makeService({ store, images: makeImageStore(), qdrant });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);

        const kinds = qdrant.upserts.map((p) => p.kind);
        expect(kinds).toEqual(['image_description', 'image_table']);
        expect(qdrant.upserts[1].text).toContain('| A | B |');
    });

    it('qdrant-Fehler: indexed_at bleibt NULL, Retry über retry_at (Status done)', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const qdrant = makeQdrant({ fail: true });
        const service = makeService({ config: makeConfig({ analysisMaxRetries: 2 }), store, images, qdrant });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).retries === 1);

        const row = store.get(HASH_A);
        expect(row.status).toBe('done');
        expect(row.indexedAt).toBeNull();
        expect(new Date(row.retryAt).getTime()).toBeGreaterThan(Date.now());
        expect(row.error).toBe('qdrant down');

        store.get(HASH_A).retryAt = new Date(Date.now() - 1000).toISOString();
        await service.sweep();
        await waitFor(() => store.get(HASH_A).status === 'error');

        expect(store.get(HASH_A).error).toBe('Qdrant-Index fehlgeschlagen');
        expect(store.get(HASH_A).description).toBe('Beschreibung');
    });

    it('pause/resume: Dispatcher stoppt, laufende Worker laufen zu Ende', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A, HASH_B]);
        const images = makeImageStore({
            [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' },
            [HASH_B]: { absPath: makeImg('b.png'), name: 'b.png' }
        });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        service.pause();
        await service.dispatch();
        await new Promise((r) => setTimeout(r, 50));
        expect(vision.calls).toHaveLength(0);
        expect(store.get(HASH_A).status).toBe('pending');

        service.resume();
        await waitFor(() => [HASH_A, HASH_B].every((h) => store.get(h).status === 'done'));
    });

    it('skipped: analyzeImages=true aber vision.url leer → Status skipped, kein Vision-Call', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ config: makeConfig({ url: '' }), store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'skipped');

        expect(vision.calls).toHaveLength(0);
        expect(store.get(HASH_A).retries).toBe(0);
    });

    it('sweep: findet fällige retry_at-Zeilen und verarbeitet sie', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A], { retryAt: new Date(Date.now() - 1000).toISOString() });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).status === 'done');
        expect(vision.calls).toHaveLength(1);
    });

    it('sweep: findet Reindex-Kandidaten (done + indexed_at NULL)', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'Rest', isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: null, model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const qdrant = makeQdrant();
        const service = makeService({ store, images: makeImageStore(), qdrant });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);
        expect(qdrant.upserts).toHaveLength(1);
    });

    it('start: Startup-Reset (processing → pending) + sofortiger Dispatch + Sweep-Timer', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'processing', retries: 0, retryAt: null,
            description: null, isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: null, model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision();
        const service = makeService({ store, images, vision });

        await service.start();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(service._sweepTimer).toBeTruthy();
        expect(vision.calls).toHaveLength(1);
        await service.stop();
    });

    it('config change (vision): Dispatch läuft an (Concurrency-Änderung wirkt pro Tick)', async () => {
        const config = new EventEmitter();
        config.vision = makeConfig().vision;
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({
            [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' },
            [HASH_B]: { absPath: makeImg('b.png'), name: 'b.png' }
        });
        const vision = makeVision();
        const service = makeService({ config, store, images, vision });

        await service.start();
        seedPending(store, [HASH_B]);
        config.emit('change', { changed: ['vision'] });
        await waitFor(() => store.get(HASH_B).status === 'done');

        await service.stop();
    });

    it('broadcast: debounced update-Snapshot an Listener', async () => {
        vi.useFakeTimers();
        const store = makeAnalysisStore();
        const service = makeService({ store });
        const payloads = [];
        service.addListener((p) => payloads.push(p));

        service.scheduleBroadcast();
        await vi.advanceTimersByTimeAsync(150);

        expect(payloads).toHaveLength(1);
        const msg = JSON.parse(payloads[0]);
        expect(msg.type).toBe('update');
        expect(msg.data.enabled).toBe(true);
        expect(msg.data.paused).toBe(false);
        expect(msg.data.concurrency).toBe(1);
        expect(msg.data.store.connected).toBe(true);
        expect(msg.data.stats).toBeTruthy();
        expect(msg.data.queue).toEqual([]);
        await service.stop();
    });

    it('getFreshSnapshot: frischer Snapshot aus dem Store (processing zuerst, done ausgeschlossen)', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'processing', retries: 0, retryAt: null,
            description: null, isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: null, model: null, error: null,
            createdAt: new Date('2026-12-07T09:00:00.000Z').toISOString(), updatedAt: new Date().toISOString()
        });
        seedPending(store, [HASH_B]);
        store.rows.set(HASH_C, {
            hash: HASH_C, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'fertig', isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: new Date().toISOString(), model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const service = makeService({ store });

        const snap = await service.getFreshSnapshot();
        expect(snap.queue.map((q) => q.hash)).toEqual([HASH_A, HASH_B]);
        expect(snap.queue[0].status).toBe('processing');
        expect(snap.queue[0].path).toBe('docs/file-1.pdf');
        expect(snap.stats.pending).toBe(1);
        expect(snap.stats.processing).toBe(1);
        expect(snap.stats.done).toBe(1);
    });

    it('stop: laufende Worker bekommen AbortSignal, Zeile geht zurück nach pending', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeAbortableVision();
        const service = makeService({ store, images, vision });

        await service.dispatch();
        await waitFor(() => vision.calls.length === 1);
        await service.stop();
        await waitFor(() => store.get(HASH_A).status === 'pending');

        expect(store.get(HASH_A).retryAt).toBeNull();
    });

    it('ohne qdrant/embeddings: No-Op — indexed_at bleibt NULL', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const embeddings = makeEmbeddings();
        const service = makeService({ store, images, qdrant: null, embeddings: null });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(store.get(HASH_A).indexedAt).toBeNull();
        expect(embeddings.calls).toHaveLength(0);
    });

    it('size guard: Bild über analysisMaxImageBytes → markError, kein Vision-Call', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('big.png', 2 * 1024 * 1024), name: 'big.png' } });
        const vision = makeVision();
        const service = makeService({ config: makeConfig({ analysisMaxImageBytes: 1 }), store, images, vision });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'error');

        expect(store.get(HASH_A).error).toContain('zu groß');
        expect(vision.calls).toHaveLength(0);
    });

    it('multipleTables: tables[] → tableJson als Array + image_table-Punkt', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const vision = makeVision({
            responses: ['{"description":"d","is_table":true,"tables":[{"title":null,"headers":["A"],"rows":[["1"]]}]}']
        });
        const qdrant = makeQdrant();
        const service = makeService({ config: makeConfig({ analysisMultipleTables: true }), store, images, vision, qdrant });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');

        expect(store.get(HASH_A).tableJson).toEqual([{ title: null, headers: ['A'], rows: [['1']] }]);
        const kinds = qdrant.upserts.map((p) => p.kind);
        expect(kinds).toEqual(['image_description', 'image_table']);
    });

    it('imageLinker-Hook: linked_text_ids werden gesetzt; Linker-Fehler → [] (kein Crash)', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const service = makeService({
            store,
            images,
            imageLinker: { resolveLinkedTextIds: async () => ['uuid-1', 'uuid-2'] }
        });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).status === 'done');
        expect(store.get(HASH_A).linkedTextIds).toEqual(['uuid-1', 'uuid-2']);

        const store2 = makeAnalysisStore();
        seedPending(store2, [HASH_B]);
        const images2 = makeImageStore({ [HASH_B]: { absPath: makeImg('b.png'), name: 'b.png' } });
        const service2 = makeService({
            store: store2,
            images: images2,
            imageLinker: {
                resolveLinkedTextIds: async () => { throw new Error('linker down'); }
            }
        });
        await service2.dispatch();
        await waitFor(() => store2.get(HASH_B).status === 'done');
        expect(store2.get(HASH_B).linkedTextIds).toEqual([]);
    });

    it('indexTargets=table: ohne Tabelle kein image_table-Punkt, Phase trotzdem abgeschlossen', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'Kein Bild mit Tabelle', isTable: false, tableJson: null, linkedTextIds: null,
            indexedAt: null, model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const qdrant = makeQdrant();
        const service = makeService({ config: makeConfig({ analysisIndexTargets: 'table' }), store, images: makeImageStore(), qdrant });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);

        expect(qdrant.upserts).toHaveLength(0);
    });

    it('Qdrant-Punkte tragen kind/image_hash/referenced_image_ids/linked_text_ids (Schritt 6)', async () => {
        const store = makeAnalysisStore();
        seedPending(store, [HASH_A]);
        const images = makeImageStore({ [HASH_A]: { absPath: makeImg('a.png'), name: 'a.png' } });
        const qdrant = makeQdrant();
        const service = makeService({
            store,
            images,
            qdrant,
            imageLinker: { resolveLinkedTextIds: async () => ['uuid-1'] }
        });

        await service.dispatch();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);

        expect(qdrant.upserts).toHaveLength(1);
        expect(qdrant.upserts[0]).toMatchObject({
            kind: 'image_description',
            text: 'Beschreibung',
            source: 'docs/file-1.pdf',
            path: 'docs/file-1.pdf',
            image_hash: HASH_A,
            referenced_image_ids: [],
            linked_text_ids: ['uuid-1']
        });
    });

    it('reindex: linked_text_ids aus der DB-Zeile landen im Qdrant-Punkt', async () => {
        const store = makeAnalysisStore();
        store.rows.set(HASH_A, {
            hash: HASH_A, fileId: 1, status: 'done', retries: 0, retryAt: null,
            description: 'Rest', isTable: false, tableJson: null, linkedTextIds: ['uuid-9'],
            indexedAt: null, model: null, error: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        });
        const qdrant = makeQdrant();
        const service = makeService({ store, images: makeImageStore(), qdrant });

        await service.sweep();
        await waitFor(() => store.get(HASH_A).indexedAt !== null);

        expect(qdrant.upserts).toHaveLength(1);
        expect(qdrant.upserts[0]).toMatchObject({
            kind: 'image_description',
            image_hash: HASH_A,
            referenced_image_ids: [],
            linked_text_ids: ['uuid-9']
        });
    });
});