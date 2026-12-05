import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FilesRouter } from '../src/Router/FilesRouter.js';

/**
 * Fake FileService: nur die für die Image-Endpunkte relevanten Methoden.
 * @param {object} [overrides]
 * @returns {object}
 */
const makeFileService = (overrides = {}) => ({
    listImages: vi.fn().mockResolvedValue([]),
    resolveImageByHash: vi.fn().mockResolvedValue(null),
    ...overrides
});

describe('FilesRouter Image-Endpunkte', () => {
    let server;
    let base;
    let fileService;
    let tempDir;

    /**
     * Startet eine minimale Express-App mit dem Router auf einem ephemeren Port.
     * @param {object} service - Fake FileService
     * @returns {Promise<void>}
     */
    const startServer = (service) => new Promise((resolve) => {
        const app = express();
        app.use(new FilesRouter(service).router);
        const srv = app.listen(0, () => {
            server = srv;
            const { port } = server.address();
            base = `http://127.0.0.1:${port}`;
            resolve();
        });
    });

    beforeEach(async () => {
        fileService = makeFileService();
        await startServer(fileService);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
            tempDir = null;
        }
    });

    it('GET /api/files/images liefert 200 + { path, images }', async () => {
        const images = [
            { hash: 'abc123', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 1234, width: 100, height: 50, page: 1, caption: null },
            { hash: 'def456', name: 'image_2.png', mimeType: 'image/png', sizeBytes: 2345, width: 80, height: 40, page: 2, caption: 'Chart' }
        ];
        fileService.listImages.mockResolvedValue(images);

        const res = await fetch(`${base}/api/files/images?path=docs/a.pdf`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({ path: 'docs/a.pdf', images });
        expect(fileService.listImages).toHaveBeenCalledWith('docs/a.pdf');
    });

    it('GET /api/files/images ohne path liefert 400 missing_path', async () => {
        const res = await fetch(`${base}/api/files/images`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_path');
        expect(body.error).toBeTruthy();
        expect(fileService.listImages).not.toHaveBeenCalled();
    });

    it('GET /api/files/images/data liefert 200 + Content-Type + Binär-Inhalt', async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'filesrouter-img-'));
        const filePath = join(tempDir, 'image_1.png');
        const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        writeFileSync(filePath, content);

        fileService.resolveImageByHash.mockResolvedValue({
            absPath: filePath,
            name: 'image_1.png',
            mimeType: 'image/png',
            size: content.length,
            width: 10,
            height: 5,
            page: 1,
            caption: null
        });

        const res = await fetch(`${base}/api/files/images/data?hash=abc123`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/png');
        expect(res.headers.get('content-length')).toBe(String(content.length));
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(content)).toBe(true);
        expect(fileService.resolveImageByHash).toHaveBeenCalledWith('abc123');
    });

    it('GET /api/files/images/data ohne hash liefert 400 missing_hash', async () => {
        const res = await fetch(`${base}/api/files/images/data`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_hash');
        expect(body.error).toBeTruthy();
        expect(fileService.resolveImageByHash).not.toHaveBeenCalled();
    });

    it('GET /api/files/images/data mit unbekanntem Hash liefert 404 image_not_found', async () => {
        fileService.resolveImageByHash.mockResolvedValue(null);

        const res = await fetch(`${base}/api/files/images/data?hash=unknown`);
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.code).toBe('image_not_found');
        expect(body.error).toBeTruthy();
        expect(fileService.resolveImageByHash).toHaveBeenCalledWith('unknown');
    });
});

describe('FilesRouter Requeue-Endpunkt', () => {
    let server;
    let base;
    let fileService;

    const startServer = (service) => new Promise((resolve) => {
        const app = express();
        app.use(express.json());
        app.use(new FilesRouter(service).router);
        const srv = app.listen(0, () => {
            server = srv;
            const { port } = server.address();
            base = `http://127.0.0.1:${port}`;
            resolve();
        });
    });

    beforeEach(async () => {
        fileService = {
            requeueFile: vi.fn().mockResolvedValue({ id: 'job-1', path: 'docs/a.pdf', event: 'modify', force: true, status: 'pending' }),
            getSnapshot: vi.fn().mockResolvedValue({ ts: 'now', files: [], queue: [] })
        };
        await startServer(fileService);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('POST /api/files/requeue liefert 200 + { job, snapshot }', async () => {
        const res = await fetch(`${base}/api/files/requeue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'docs/a.pdf' })
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.job.path).toBe('docs/a.pdf');
        expect(body.job.force).toBe(true);
        expect(body.snapshot).toBeTruthy();
        expect(fileService.requeueFile).toHaveBeenCalledWith('docs/a.pdf');
    });

    it('POST /api/files/requeue ohne path liefert 400 missing_path', async () => {
        const res = await fetch(`${base}/api/files/requeue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_path');
        expect(fileService.requeueFile).not.toHaveBeenCalled();
    });

    it('POST /api/files/requeue bei laufendem Job liefert 409 job_processing', async () => {
        fileService.requeueFile.mockRejectedValue(Object.assign(new Error('File is currently being processed'), { code: 'job_processing' }));

        const res = await fetch(`${base}/api/files/requeue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'docs/a.pdf' })
        });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe('job_processing');
    });
});

describe('FilesRouter Detail-Endpunkt', () => {
    let server;
    let base;
    let fileService;

    const startServer = (service) => new Promise((resolve) => {
        const app = express();
        app.use(new FilesRouter(service).router);
        const srv = app.listen(0, () => {
            server = srv;
            const { port } = server.address();
            base = `http://127.0.0.1:${port}`;
            resolve();
        });
    });

    beforeEach(async () => {
        fileService = {
            getFileDetail: vi.fn().mockResolvedValue({
                path: 'docs/a.pdf',
                size: 1024,
                status: 'done',
                lastEvent: 'create',
                chunkCount: 5,
                imageCount: 3,
                mtime: '2026-11-15T22:00:00.000Z',
                ctime: '2026-11-15T21:59:00.000Z',
                processedAt: '2026-11-15T22:00:05.000Z',
                startedAt: '2026-11-15T22:00:00.000Z',
                finishedAt: '2026-11-15T22:00:05.000Z',
                createdAt: '2026-11-15T21:00:00.000Z',
                updatedAt: '2026-11-15T22:00:05.000Z'
            })
        };
        await startServer(fileService);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/files/detail liefert 200 + Detail (inkl. createdAt)', async () => {
        const res = await fetch(`${base}/api/files/detail?path=docs/a.pdf`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.path).toBe('docs/a.pdf');
        expect(body.chunkCount).toBe(5);
        expect(body.imageCount).toBe(3);
        expect(body.createdAt).toBe('2026-11-15T21:00:00.000Z');
        expect(fileService.getFileDetail).toHaveBeenCalledWith('docs/a.pdf');
    });

    it('GET /api/files/detail ohne path liefert 400 missing_path', async () => {
        const res = await fetch(`${base}/api/files/detail`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('missing_path');
        expect(body.error).toBeTruthy();
        expect(fileService.getFileDetail).not.toHaveBeenCalled();
    });

    it('GET /api/files/detail bei unbekanntem Pfad liefert 404 file_not_found', async () => {
        fileService.getFileDetail.mockRejectedValue(Object.assign(new Error('File not found'), { code: 'file_not_found' }));

        const res = await fetch(`${base}/api/files/detail?path=unknown.pdf`);
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.code).toBe('file_not_found');
        expect(fileService.getFileDetail).toHaveBeenCalledWith('unknown.pdf');
    });
});

describe('FilesRouter Queue-Clear + Tombstones', () => {
    let server;
    let base;
    let fileService;

    const startServer = (service) => new Promise((resolve) => {
        const app = express();
        app.use(new FilesRouter(service).router);
        const srv = app.listen(0, () => {
            server = srv;
            const { port } = server.address();
            base = `http://127.0.0.1:${port}`;
            resolve();
        });
    });

    beforeEach(async () => {
        fileService = {
            clearQueue: vi.fn().mockResolvedValue(3),
            deleteTombstones: vi.fn().mockResolvedValue(2),
            getSnapshot: vi.fn().mockResolvedValue({ ts: 'now', files: [], queue: [] })
        };
        await startServer(fileService);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('POST /api/files/queue/clear liefert 200 + { count, snapshot }', async () => {
        const res = await fetch(`${base}/api/files/queue/clear`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(3);
        expect(body.snapshot).toBeTruthy();
        expect(fileService.clearQueue).toHaveBeenCalledTimes(1);
    });

    it('DELETE /api/files/tombstones liefert 200 + { count, snapshot }', async () => {
        const res = await fetch(`${base}/api/files/tombstones`, { method: 'DELETE' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.count).toBe(2);
        expect(body.snapshot).toBeTruthy();
        expect(fileService.deleteTombstones).toHaveBeenCalledTimes(1);
    });

    it('DELETE /api/files/queue/:jobId bleibt erreichbar (kein Route-Shading)', async () => {
        fileService.removeJob = vi.fn().mockResolvedValue(null);
        const res = await fetch(`${base}/api/files/queue/job-1`, { method: 'DELETE' });
        expect(res.status).toBe(404);
        expect(fileService.removeJob).toHaveBeenCalledWith('job-1');
    });
});

describe('FilesRouter List-Endpunkt', () => {
    let server;
    let base;
    let fileService;

    const startServer = (service) => new Promise((resolve) => {
        const app = express();
        app.use(new FilesRouter(service).router);
        const srv = app.listen(0, () => {
            server = srv;
            const { port } = server.address();
            base = `http://127.0.0.1:${port}`;
            resolve();
        });
    });

    const samplePage = {
        items: [
            { path: 'docs/a.pdf', size: 1024, mtime: '2026-11-20T10:15:30.000Z', status: 'done', lastEvent: 'modify' }
        ],
        total: 128,
        page: 1,
        pageSize: 20,
        sort: 'mtime',
        dir: 'desc'
    };

    beforeEach(async () => {
        fileService = {
            listPage: vi.fn().mockResolvedValue(samplePage)
        };
        await startServer(fileService);
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/files/list liefert 200 + { items, total, page, pageSize, sort, dir }', async () => {
        const res = await fetch(`${base}/api/files/list?page=1&pageSize=20&sort=mtime&dir=desc`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual(samplePage);
        expect(fileService.listPage).toHaveBeenCalledWith({ page: 1, pageSize: 20, sort: 'mtime', dir: 'desc' });
    });

    it('GET /api/files/list ohne Parameter nutzt Defaults (page=1, pageSize=20, sort=mtime, dir=desc)', async () => {
        const res = await fetch(`${base}/api/files/list`);
        expect(res.status).toBe(200);
        expect(fileService.listPage).toHaveBeenCalledWith({ page: 1, pageSize: 20, sort: 'mtime', dir: 'desc' });
    });

    it('GET /api/files/list mit ungültiger page liefert 400 invalid_page', async () => {
        for (const q of ['page=0', 'page=-1', 'page=abc', 'page=1.5']) {
            const res = await fetch(`${base}/api/files/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_page');
            expect(body.error).toBeTruthy();
        }
        expect(fileService.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/files/list mit ungültiger pageSize liefert 400 invalid_page_size', async () => {
        for (const q of ['pageSize=5', 'pageSize=999999', 'pageSize=abc', 'pageSize=-10']) {
            const res = await fetch(`${base}/api/files/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_page_size');
            expect(body.error).toBeTruthy();
        }
        expect(fileService.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/files/list mit ungültigem sort liefert 400 invalid_sort', async () => {
        for (const q of ['sort=foo', 'sort=SIZE', 'sort=abc']) {
            const res = await fetch(`${base}/api/files/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_sort');
            expect(body.error).toBeTruthy();
        }
        expect(fileService.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/files/list mit ungültigem dir liefert 400 invalid_dir', async () => {
        for (const q of ['dir=up', 'dir=ASC', 'dir=abc']) {
            const res = await fetch(`${base}/api/files/list?${q}`);
            expect(res.status).toBe(400);
            const body = await res.json();
            expect(body.code).toBe('invalid_dir');
            expect(body.error).toBeTruthy();
        }
        expect(fileService.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/files/list mit pageSize=0 delegiert pageSize 0 (alle Einträge, kein LIMIT)', async () => {
        fileService.listPage.mockResolvedValue({ ...samplePage, items: samplePage.items.concat({ path: 'docs/b.pdf', size: 2048, mtime: '2026-11-19T09:00:00.000Z', status: 'done', lastEvent: 'create' }), total: 2, pageSize: 0, sort: 'size', dir: 'asc' });

        const res = await fetch(`${base}/api/files/list?page=1&pageSize=0&sort=size&dir=asc`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.pageSize).toBe(0);
        expect(body.items).toHaveLength(2);
        expect(fileService.listPage).toHaveBeenCalledWith({ page: 1, pageSize: 0, sort: 'size', dir: 'asc' });
    });

    it('GET /api/files/list leitet invalid_sort aus dem Store als 400 weiter', async () => {
        fileService.listPage.mockRejectedValue(Object.assign(new Error('invalid sort: foo'), { code: 'invalid_sort' }));

        const res = await fetch(`${base}/api/files/list?page=1&pageSize=20&sort=mtime&dir=desc`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_sort');
    });

    it('GET /api/files/list mit Filter-Parametern delegiert das filter-Objekt', async () => {
        const res = await fetch(
            `${base}/api/files/list?page=1&pageSize=20&sort=status&dir=asc&q=report&sizeMin=100&sizeMax=999&durationMin=5&durationMax=50&status=done,error&lastEvent=create`
        );
        expect(res.status).toBe(200);
        expect(fileService.listPage).toHaveBeenCalledWith({
            page: 1,
            pageSize: 20,
            sort: 'status',
            dir: 'asc',
            filter: {
                q: 'report',
                sizeMin: 100,
                sizeMax: 999,
                durationMin: 5,
                durationMax: 50,
                status: ['done', 'error'],
                lastEvent: 'create'
            }
        });
    });

    it('GET /api/files/list ohne Filter-Parameter delegiert KEIN filter-Feld', async () => {
        await fetch(`${base}/api/files/list?page=1&pageSize=20&sort=mtime&dir=desc`);
        const call = fileService.listPage.mock.calls[0][0];
        expect(call.filter).toBeUndefined();
        expect(call).toEqual({ page: 1, pageSize: 20, sort: 'mtime', dir: 'desc' });
    });

    it('GET /api/files/list mit negativem sizeMin liefert 400 invalid_filter', async () => {
        const res = await fetch(`${base}/api/files/list?sizeMin=-5`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_filter');
        expect(fileService.listPage).not.toHaveBeenCalled();
    });

    it('GET /api/files/list mit leerem status liefert 400 invalid_filter', async () => {
        const res = await fetch(`${base}/api/files/list?status=,,`);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('invalid_filter');
        expect(fileService.listPage).not.toHaveBeenCalled();
    });
});
