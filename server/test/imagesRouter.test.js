import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { ImagesRouter } from '../src/Router/ImagesRouter.js';

/**
 * Fake-Dependencies für den ImagesRouter (Service + Store + ImageStore).
 * @param {object} [overrides]
 * @returns {object}
 */
const makeDeps = (overrides = {}) => ({
    imageAnalysisService: {
        pause: vi.fn(),
        resume: vi.fn(),
        getFreshSnapshot: vi.fn().mockResolvedValue({ ts: 'now', enabled: true, paused: false, stats: {}, queue: [] })
    },
    imageAnalysisStore: {
        listPage: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc' }),
        findByHash: vi.fn().mockResolvedValue(null),
        resetForReanalyze: vi.fn().mockResolvedValue(0)
    },
    imageStore: {
        list: vi.fn().mockResolvedValue([])
    },
    ...overrides
});

/**
 * Startet eine minimale Express-App mit dem Router auf einem ephemeren Port.
 * @param {object} deps - Fake-Dependencies
 * @returns {Promise<{ server: import('node:http').Server, base: string }>}
 */
const startServer = (deps) => new Promise((resolve) => {
    const app = express();
    app.use(express.json());
    app.use(new ImagesRouter(deps).router);
    const srv = app.listen(0, () => {
        const { port } = srv.address();
        resolve({ server: srv, base: `http://127.0.0.1:${port}` });
    });
});

describe('ImagesRouter List-Endpunkt', () => {
    let server;
    let base;
    let deps;

    const samplePage = {
        items: [
            {
                hash: 'a'.repeat(64), path: 'docs/a.pdf', imageName: 'image_1.png', page: 3,
                status: 'done', retries: 0, error: null, description: 'Eine Tabelle.',
                isTable: true, tableJson: { title: 'T', headers: ['a'], rows: [] },
                model: 'llama3.2-vision', indexedAt: '2026-12-06T10:00:00.000Z',
                createdAt: '2026-12-06T09:00:00.000Z', updatedAt: '2026-12-06T10:00:00.000Z'
            }
        ],
        total: 42,
        page: 2,
        pageSize: 50,
        sort: 'path',
        dir: 'asc'
    };

    beforeEach(async () => {
        deps = makeDeps();
        deps.imageAnalysisStore.listPage.mockResolvedValue(samplePage);
        ({ server, base } = await startServer(deps));
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/images/list liefert 200 + { items, total, page, pageSize, sort, dir }', async () => {
        const res = await fetch(`${base}/api/images/list?page=2&pageSize=50&sort=path&dir=asc`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual(samplePage);
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({ page: 2, pageSize: 50, sort: 'path', dir: 'asc' });
    });

    it('GET /api/images/list ohne Parameter nutzt Defaults (page=1, pageSize=20, sort=updatedAt, dir=desc)', async () => {
        const res = await fetch(`${base}/api/images/list`);
        expect(res.status).toBe(200);
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc' });
    });

    it('GET /api/images/list mit ungültiger page liefert 400 invalid_page', async () => {
        for (const q of ['page=0', 'page=-1', 'page=abc', 'page=1.5']) {
            const res = await fetch(`${base}/api/images/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_page');
            expect(body.error).toBeTruthy();
        }
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list mit ungültiger pageSize liefert 400 invalid_page_size', async () => {
        for (const q of ['pageSize=5', 'pageSize=999999', 'pageSize=abc', 'pageSize=-10']) {
            const res = await fetch(`${base}/api/images/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_page_size');
            expect(body.error).toBeTruthy();
        }
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list mit ungültigem sort liefert 400 invalid_sort', async () => {
        for (const q of ['sort=foo', 'sort=mtime', 'sort=SIZE']) {
            const res = await fetch(`${base}/api/images/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_sort');
            expect(body.error).toBeTruthy();
        }
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list mit ungültigem dir liefert 400 invalid_dir', async () => {
        for (const q of ['dir=up', 'dir=ASC', 'dir=abc']) {
            const res = await fetch(`${base}/api/images/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_dir');
            expect(body.error).toBeTruthy();
        }
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list mit pageSize=0 delegiert pageSize 0 (alle Einträge, kein LIMIT)', async () => {
        deps.imageAnalysisStore.listPage.mockResolvedValue({ ...samplePage, total: 1, page: 1, pageSize: 0, sort: 'updatedAt', dir: 'desc' });

        const res = await fetch(`${base}/api/images/list?page=1&pageSize=0`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.pageSize).toBe(0);
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({ page: 1, pageSize: 0, sort: 'updatedAt', dir: 'desc' });
    });

    it('GET /api/images/list leitet invalid_sort aus dem Store als 400 weiter', async () => {
        deps.imageAnalysisStore.listPage.mockRejectedValue(Object.assign(new Error('invalid sort: foo'), { code: 'invalid_sort' }));

        const res = await fetch(`${base}/api/images/list?page=1&pageSize=20&sort=updatedAt&dir=desc`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_sort');
    });

    it('GET /api/images/list mit Filter-Parametern delegiert das filter-Objekt', async () => {
        const res = await fetch(`${base}/api/images/list?page=1&pageSize=20&sort=status&dir=asc&q=report&status=done,error&isTable=true`);
        expect(res.status).toBe(200);
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({
            page: 1,
            pageSize: 20,
            sort: 'status',
            dir: 'asc',
            filter: {
                q: 'report',
                status: ['done', 'error'],
                isTable: true
            }
        });
    });

    it('GET /api/images/list parst isTable=false als boolean', async () => {
        const res = await fetch(`${base}/api/images/list?isTable=false`);
        expect(res.status).toBe(200);
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({
            page: 1,
            pageSize: 20,
            sort: 'updatedAt',
            dir: 'desc',
            filter: { isTable: false }
        });
    });

    it('GET /api/images/list mit ungültigem isTable liefert 400 invalid_filter', async () => {
        const res = await fetch(`${base}/api/images/list?isTable=vielleicht`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_filter');
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list mit leerem status liefert 400 invalid_filter', async () => {
        const res = await fetch(`${base}/api/images/list?status=,,`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_filter');
        expect(deps.imageAnalysisStore.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/images/list ohne Filter-Parameter delegiert KEIN filter-Feld', async () => {
        await fetch(`${base}/api/images/list?page=1&pageSize=20&sort=updatedAt&dir=desc`);
        const call = deps.imageAnalysisStore.listPage.mock.calls[0][0];
        expect(call.filter).toBeUndefined();
        expect(call).toEqual({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc' });
    });
});

describe('ImagesRouter Detail-Endpunkt', () => {
    let server;
    let base;
    let deps;

    beforeEach(async () => {
        deps = makeDeps();
        ({ server, base } = await startServer(deps));
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/images/detail liefert 200 + vollständige Analyse', async () => {
        const analysis = {
            hash: 'a'.repeat(64),
            fileId: 42,
            status: 'done',
            retries: 0,
            retryAt: null,
            description: 'Eine Tabelle mit Umsätzen.',
            isTable: true,
            tableJson: { title: 'Q1', headers: ['Spalte'], rows: [['1']] },
            linkedTextIds: ['uuid-1'],
            indexedAt: '2026-12-06T10:00:00.000Z',
            model: 'llama3.2-vision',
            error: null,
            createdAt: '2026-12-06T09:00:00.000Z',
            updatedAt: '2026-12-06T10:00:00.000Z'
        };
        deps.imageAnalysisStore.findByHash.mockResolvedValue(analysis);

        const res = await fetch(`${base}/api/images/detail?hash=${'a'.repeat(64)}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual(analysis);
        expect(deps.imageAnalysisStore.findByHash).toHaveBeenCalledWith('a'.repeat(64));
    });

    it('GET /api/images/detail ohne hash liefert 400 missing_hash', async () => {
        const res = await fetch(`${base}/api/images/detail`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_hash');
        expect(body.error).toBeTruthy();
        expect(deps.imageAnalysisStore.findByHash).not.toHaveBeenCalled();
    });

    it('GET /api/images/detail bei unbekanntem Hash liefert 404 analysis_not_found', async () => {
        deps.imageAnalysisStore.findByHash.mockResolvedValue(null);

        const res = await fetch(`${base}/api/images/detail?hash=unknown`);
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.code).toBe('analysis_not_found');
        expect(deps.imageAnalysisStore.findByHash).toHaveBeenCalledWith('unknown');
    });
});

describe('ImagesRouter Reanalyze-Endpunkt', () => {
    let server;
    let base;
    let deps;

    beforeEach(async () => {
        deps = makeDeps();
        ({ server, base } = await startServer(deps));
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('POST /api/images/reanalyze mit { hash } setzt genau eine Zeile zurück', async () => {
        deps.imageAnalysisStore.resetForReanalyze.mockResolvedValue(1);

        const res = await fetch(`${base}/api/images/reanalyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hash: 'a'.repeat(64) })
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(1);
        expect(body.snapshot).toBeTruthy();
        // Kein `detail` im Body → Store behält den bisherigen Wert (undefined).
        expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith(['a'.repeat(64)], undefined);
        expect(deps.imageStore.list).not.toHaveBeenCalled();
    });

    it('POST /api/images/reanalyze mit { path } setzt alle Bilder der Datei zurück', async () => {
        deps.imageStore.list.mockResolvedValue([{ hash: 'h1' }, { hash: 'h2' }]);
        deps.imageAnalysisStore.resetForReanalyze.mockResolvedValue(2);

        const res = await fetch(`${base}/api/images/reanalyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'docs/a.pdf' })
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(2);
        expect(deps.imageStore.list).toHaveBeenCalledWith('docs/a.pdf');
        expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith(['h1', 'h2'], undefined);
    });

    it('POST /api/images/reanalyze mit hash gewinnt gegenüber path (einzeln)', async () => {
        const res = await fetch(`${base}/api/images/reanalyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hash: 'a'.repeat(64), path: 'docs/a.pdf' })
        });
        expect(res.status).toBe(200);
        expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith(['a'.repeat(64)], undefined);
        expect(deps.imageStore.list).not.toHaveBeenCalled();
    });

    it('POST /api/images/reanalyze mit gültigem detail reicht es an den Store weiter', async () => {
        for (const detail of ['standard', 'detailed', 'exhaustive']) {
            deps.imageAnalysisStore.resetForReanalyze.mockClear();
            const res = await fetch(`${base}/api/images/reanalyze`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ hash: 'a'.repeat(64), detail })
            });
            expect(res.status).toBe(200);
            expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith(['a'.repeat(64)], detail);
        }
    });

    it('POST /api/images/reanalyze mit ungültigem detail liefert 400 invalid_detail', async () => {
        const res = await fetch(`${base}/api/images/reanalyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hash: 'a'.repeat(64), detail: 'ultra' })
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_detail');
        expect(deps.imageAnalysisStore.resetForReanalyze).not.toHaveBeenCalled();
        expect(deps.imageStore.list).not.toHaveBeenCalled();
    });

    it('POST /api/images/reanalyze ohne Parameter liefert 400 missing_hash_or_path', async () => {
        const res = await fetch(`${base}/api/images/reanalyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_hash_or_path');
        expect(deps.imageAnalysisStore.resetForReanalyze).not.toHaveBeenCalled();
        expect(deps.imageStore.list).not.toHaveBeenCalled();
    });
});

describe('ImagesRouter Queue-Endpunkte', () => {
    let server;
    let base;
    let deps;

    beforeEach(async () => {
        deps = makeDeps();
        ({ server, base } = await startServer(deps));
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('POST /api/images/queue/pause pausiert + liefert 200 + Snapshot', async () => {
        deps.imageAnalysisService.getFreshSnapshot.mockResolvedValue({ ts: 'now', paused: true, stats: {}, queue: [] });

        const res = await fetch(`${base}/api/images/queue/pause`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.paused).toBe(true);
        expect(deps.imageAnalysisService.pause).toHaveBeenCalledTimes(1);
        expect(deps.imageAnalysisService.getFreshSnapshot).toHaveBeenCalledTimes(1);
    });

    it('POST /api/images/queue/resume setzt fort + liefert 200 + Snapshot', async () => {
        deps.imageAnalysisService.getFreshSnapshot.mockResolvedValue({ ts: 'now', paused: false, stats: {}, queue: [] });

        const res = await fetch(`${base}/api/images/queue/resume`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.paused).toBe(false);
        expect(deps.imageAnalysisService.resume).toHaveBeenCalledTimes(1);
        expect(deps.imageAnalysisService.getFreshSnapshot).toHaveBeenCalledTimes(1);
    });

    it('POST /api/images/queue/retry-errored sammelt error-Hashes + liefert { count, snapshot }', async () => {
        deps.imageAnalysisStore.listPage.mockResolvedValue({
            items: [{ hash: 'h1' }, { hash: 'h2' }],
            total: 2,
            page: 1,
            pageSize: 0,
            sort: 'updatedAt',
            dir: 'desc'
        });
        deps.imageAnalysisStore.resetForReanalyze.mockResolvedValue(2);

        const res = await fetch(`${base}/api/images/queue/retry-errored`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(2);
        expect(body.snapshot).toBeTruthy();
        expect(deps.imageAnalysisStore.listPage).toHaveBeenCalledWith({
            page: 1,
            pageSize: 0,
            sort: 'updatedAt',
            dir: 'desc',
            filter: { status: ['error'] }
        });
        expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith(['h1', 'h2']);
    });

    it('POST /api/images/queue/retry-errored ohne error-Zeilen liefert count 0', async () => {
        deps.imageAnalysisStore.listPage.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 0, sort: 'updatedAt', dir: 'desc' });

        const res = await fetch(`${base}/api/images/queue/retry-errored`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(0);
        expect(deps.imageAnalysisStore.resetForReanalyze).toHaveBeenCalledWith([]);
    });
});