import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

// Fake-Pool für `mysql2/promise` (via vi.hoisted, damit er vor dem
// Mock-Factory-Call existiert) — Muster wie `imageStore.test.js`.
const { fakePool } = vi.hoisted(() => {
    const fakePool = {
        query: vi.fn(),
        end: vi.fn()
    };
    return { fakePool };
});

vi.mock('mysql2/promise', () => ({
    default: {
        createPool: vi.fn(() => fakePool)
    }
}));

import { Database } from '../src/Database.js';
import { ImageAnalysisStore } from '../src/Models/ImageAnalysisStore.js';
import { toDbDatetime } from '../src/Models/FileStore.js';

const dbConfig = {
    host: '127.0.0.1',
    port: 3306,
    user: 'rag',
    password: 'secret',
    database: 'ragqdrant',
    poolSize: 5,
    connectTimeoutMs: 5000,
    retryDelaySec: 10,
    maxRetries: 0
};

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeRow(overrides = {}) {
    return {
        image_hash: HASH_A,
        file_id: 42,
        status: 'pending',
        retries: 0,
        retry_at: null,
        description: null,
        is_table: 0,
        table_json: null,
        linked_text_ids: null,
        indexed_at: null,
        model: null,
        error: null,
        created_at: new Date('2026-12-06T09:00:00.000Z'),
        updated_at: new Date('2026-12-06T09:00:00.000Z'),
        ...overrides
    };
}

function makeStore() {
    const logger = { log: vi.fn(), error: vi.fn() };
    const database = new Database({ db: dbConfig, logger });
    const store = new ImageAnalysisStore({ db: database, logger });
    return { store, logger };
}

describe('ImageAnalysisStore', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // mockReset entfernt auch nicht verbrauchte Once-Queues/Implementierungen
        // des Vor-Tests (vi.clearAllMocks lässt sie stehen).
        fakePool.query.mockReset();
    });

    it('constructor rejects a database without a pool', () => {
        expect(() => new ImageAnalysisStore({})).toThrow(
            'ImageAnalysisStore requires a Database instance with a pool'
        );
    });

    it('upsertPending inserts a pending row via INSERT IGNORE (idempotent)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const inserted = await store.upsertPending(HASH_A, 42);
        expect(inserted).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('INSERT IGNORE INTO image_analyses (image_hash, file_id)');
        expect(params).toEqual([HASH_A, 42]);
    });

    it('ensureForFile reads file_images hashes and batch-inserts pending rows', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ hash: HASH_A }, { hash: HASH_B }]]) // SELECT hash FROM file_images
            .mockResolvedValueOnce([{ affectedRows: 2 }]);                 // INSERT IGNORE (2 Tupel)
        const inserted = await store.ensureForFile(42, 'docs/report.pdf');
        expect(inserted).toBe(2);
        expect(fakePool.query.mock.calls[0][0]).toContain('SELECT hash FROM file_images WHERE file_id = ?');
        expect(fakePool.query.mock.calls[0][1]).toEqual([42]);
        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('INSERT IGNORE INTO image_analyses (image_hash, file_id) VALUES (?, ?), (?, ?)');
        expect(params).toEqual([HASH_A, 42, HASH_B, 42]);
    });

    it('ensureForFile is a no-op when the file has no images', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[]]);
        expect(await store.ensureForFile(42, 'docs/report.pdf')).toBe(0);
        expect(fakePool.query).toHaveBeenCalledTimes(1);
    });

    it('setStatus updates status + whitelisted extras; invalid status/key throw', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const changed = await store.setStatus(HASH_A, 'processing', { retries: 2, model: 'gpt-4o' });
        expect(changed).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('UPDATE image_analyses SET status = ?, retries = ?, model = ?');
        expect(sql).toContain('WHERE image_hash = ?');
        expect(params).toEqual(['processing', 2, 'gpt-4o', HASH_A]);

        await expect(store.setStatus(HASH_A, 'bogus')).rejects.toThrow('invalid status');
        await expect(store.setStatus(HASH_A, 'pending', { nope: 1 })).rejects.toThrow('invalid extra key');
    });

    it('markDone writes description/table/model, resets retries, clears error and retry_at', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const tableJson = { title: 'Q1', headers: ['Spalte'], rows: [['1']] };
        const changed = await store.markDone(HASH_A, {
            description: 'Eine Tabelle mit Umsätzen.',
            isTable: true,
            tableJson,
            linkedTextIds: ['uuid-1', 'uuid-2'],
            model: 'llama3.2-vision'
        });
        expect(changed).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'done'");
        expect(sql).toContain('retries = 0');
        expect(sql).toContain('retry_at = NULL');
        expect(sql).toContain('error = NULL');
        expect(params).toEqual([
            'Eine Tabelle mit Umsätzen.',
            1,
            JSON.stringify(tableJson),
            JSON.stringify(['uuid-1', 'uuid-2']),
            'llama3.2-vision',
            HASH_A
        ]);
    });

    it('markDone serializes tableJson/linkedTextIds to JSON (null stays null)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        await store.markDone(HASH_A, { description: 'x' });
        const [, params] = fakePool.query.mock.calls[0];
        expect(params).toEqual(['x', 0, null, null, null, HASH_A]);
    });

    it('markError sets status error and truncates the message to 512 chars', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const changed = await store.markError(HASH_A, 'x'.repeat(600));
        expect(changed).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'error'");
        expect(params[0]).toHaveLength(512);
        expect(params[1]).toBe(HASH_A);
    });

    it('claimNext is atomic: two concurrent claims → exactly one wins', async () => {
        const { store } = makeStore();
        const rowA = makeRow({ image_hash: HASH_A });
        const rowB = makeRow({ image_hash: HASH_B });
        let updateCount = 0;
        fakePool.query.mockImplementation(async (sql) => {
            if (sql.includes('SELECT * FROM image_analyses')) return [[rowA, rowB]];
            // Bedingtes Claim-UPDATE: der erste Aufruf gewinnt, danach verliert
            // jeder weitere (simuliert den konkurrierenden Worker).
            updateCount += 1;
            return [{ affectedRows: updateCount === 1 ? 1 : 0 }];
        });

        const [first, second] = await Promise.all([
            store.claimNext(1),
            store.claimNext(1)
        ]);

        const claimedHashes = [...first, ...second].map((r) => r.hash);
        expect(claimedHashes).toHaveLength(1); // genau eine Zeile geclampt
        expect(new Set(claimedHashes).size).toBe(1);
        expect(updateCount).toBe(3); // 1 UPDATE des Winners + 2 Versuche des Verlierers
    });

    it('claimNext claims up to processingLimit and skips already-claimed rows', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[makeRow(), makeRow({ image_hash: HASH_B }), makeRow({ image_hash: 'c'.repeat(64) })]])
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // Claim A: gewonnen
            .mockResolvedValueOnce([{ affectedRows: 0 }]) // Claim B: verloren
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // Claim C: gewonnen
        const claimed = await store.claimNext(2);
        expect(claimed.map((r) => r.hash)).toEqual([HASH_A, 'c'.repeat(64)]);

        const [selectSql, selectParams] = fakePool.query.mock.calls[0];
        expect(selectSql).toContain("WHERE status = 'pending'");
        expect(selectSql).toContain('retry_at IS NULL OR retry_at <= NOW(3)');
        expect(selectSql).toContain('LIMIT ?');
        expect(selectParams).toEqual([6]); // want (2) × Puffer-Faktor 3
        const [updateSql, updateParams] = fakePool.query.mock.calls[1];
        expect(updateSql).toContain("UPDATE image_analyses SET status = 'processing'");
        expect(updateSql).toContain('WHERE image_hash = ? AND status = \'pending\'');
        expect(updateParams).toEqual([HASH_A]);
    });

    it('claimNext returns an empty list when there are no candidates', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[]]);
        expect(await store.claimNext(1)).toEqual([]);
        expect(fakePool.query).toHaveBeenCalledTimes(1); // kein UPDATE ohne Kandidaten
    });

    it('markPendingRetry sets pending + retries + retry_at (DB datetime)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const retryAt = new Date('2026-12-06T12:00:00.000Z');
        const changed = await store.markPendingRetry(HASH_A, 2, retryAt);
        expect(changed).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'pending'");
        expect(params).toEqual([2, '2026-12-06 12:00:00.000', HASH_A]);
        expect(params[1]).toBe(toDbDatetime(retryAt));
    });

    it('listRetryDue selects pending rows whose retry_at is due', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[makeRow()]]);
        const rows = await store.listRetryDue(10);
        expect(rows).toHaveLength(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("WHERE status = 'pending'");
        expect(sql).toContain('retry_at IS NOT NULL AND retry_at <= NOW(3)');
        expect(params).toEqual([10]);
    });

    it('listPending returns pending rows with LIMIT', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[makeRow()]]);
        const rows = await store.listPending(25);
        expect(rows).toHaveLength(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("WHERE status = 'pending'");
        expect(sql).toContain('LIMIT ?');
        expect(params).toEqual([25]);
    });

    it('listReindexCandidates finds done rows without indexed_at; markIndexed stamps indexed_at', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[makeRow({ status: 'done' })]]) // Kandidaten
            .mockResolvedValueOnce([{ affectedRows: 1 }]);          // markIndexed
        const candidates = await store.listReindexCandidates(5);
        expect(candidates).toHaveLength(1);
        const [selectSql] = fakePool.query.mock.calls[0];
        expect(selectSql).toContain("WHERE status = 'done' AND indexed_at IS NULL");

        const changed = await store.markIndexed(HASH_A);
        expect(changed).toBe(1);
        const [updateSql, updateParams] = fakePool.query.mock.calls[1];
        expect(updateSql).toContain('SET indexed_at = NOW(3)');
        expect(updateParams).toEqual([HASH_A]);
    });

    it('resetProcessingToPending moves processing rows back to pending (startup reset)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 3 }]);
        const changed = await store.resetProcessingToPending();
        expect(changed).toBe(3);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toContain("UPDATE image_analyses SET status = 'pending' WHERE status = 'processing'");
    });

    it('resetForReanalyze resets status/retries/indexed_at/error for the given hashes', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 2 }]);
        const changed = await store.resetForReanalyze([HASH_A, HASH_B]);
        expect(changed).toBe(2);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'pending', retries = 0, retry_at = NULL, indexed_at = NULL, error = NULL");
        expect(sql).not.toContain('analysis_detail');
        expect(sql).toContain('WHERE image_hash IN (?, ?)');
        expect(params).toEqual([HASH_A, HASH_B]);
    });

    it('resetForReanalyze mit detail setzt analysis_detail (Parameter vor den Hashes)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const changed = await store.resetForReanalyze([HASH_A], 'exhaustive');
        expect(changed).toBe(1);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('analysis_detail = ?');
        expect(params).toEqual(['exhaustive', HASH_A]);
    });

    it('resetForReanalyze is a no-op for an empty list (no query)', async () => {
        const { store } = makeStore();
        expect(await store.resetForReanalyze([])).toBe(0);
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('findByHash maps the row (snake_case → camelCase, JSON parsed) or returns null', async () => {
        const { store } = makeStore();
        const row = makeRow({
            status: 'done',
            is_table: 1,
            description: 'Beschreibung',
            table_json: { title: 'T', headers: ['a'], rows: [] },
            linked_text_ids: '["uuid-1"]', // String-Fallback: Treiber liefert evtl. unparsed
            indexed_at: new Date('2026-12-06T10:00:00.000Z'),
            model: 'llama3.2-vision',
            updated_at: new Date('2026-12-06T10:00:00.000Z')
        });
        fakePool.query.mockResolvedValueOnce([[row]]);
        const analysis = await store.findByHash(HASH_A);
        expect(analysis).toEqual({
            hash: HASH_A,
            fileId: 42,
            status: 'done',
            retries: 0,
            retryAt: null,
            description: 'Beschreibung',
            isTable: true,
            tableJson: { title: 'T', headers: ['a'], rows: [] },
            linkedTextIds: ['uuid-1'],
            analysisDetail: null,
            indexedAt: '2026-12-06T10:00:00.000Z',
            model: 'llama3.2-vision',
            error: null,
            createdAt: '2026-12-06T09:00:00.000Z',
            updatedAt: '2026-12-06T10:00:00.000Z'
        });

        fakePool.query.mockResolvedValueOnce([[]]);
        expect(await store.findByHash('unknown')).toBeNull();
    });

    it('listForFile returns mapped rows for a file', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[makeRow(), makeRow({ image_hash: HASH_B })]]);
        const rows = await store.listForFile(42);
        expect(rows.map((r) => r.hash)).toEqual([HASH_A, HASH_B]);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('WHERE file_id = ?');
        expect(sql).toContain('ORDER BY created_at ASC, image_hash ASC');
        expect(params).toEqual([42]);
    });

    it('stats counts per status + tables + images (unknown statuses ignored)', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[
                { status: 'pending', n: 2 },
                { status: 'done', n: 5 },
                { status: 'weird', n: 9 }
            ]])
            .mockResolvedValueOnce([[{ n: 3 }]])  // tables (is_table = 1)
            .mockResolvedValueOnce([[{ n: 10 }]]); // images (file_images)
        const stats = await store.stats();
        expect(stats).toEqual({
            pending: 2, processing: 0, done: 5, error: 0, skipped: 0,
            tables: 3, images: 10
        });
    });

    it('listActive returns active rows with joined file context (processing first)', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[
            {
                image_hash: HASH_A, status: 'processing', retries: 1, error: null,
                created_at: new Date('2026-12-06T09:00:00.000Z'), updated_at: new Date('2026-12-06T09:01:00.000Z'),
                path: 'docs/a.pdf', image_name: 'image_1.png', page: 3
            },
            {
                image_hash: HASH_B, status: 'pending', retries: 0, error: 'boom',
                created_at: new Date('2026-12-06T09:02:00.000Z'), updated_at: new Date('2026-12-06T09:02:00.000Z'),
                path: 'docs/b.pdf', image_name: 'image_2.png', page: null
            }
        ]]);
        const active = await store.listActive(50);
        expect(active).toEqual([
            {
                hash: HASH_A, path: 'docs/a.pdf', imageName: 'image_1.png', page: 3,
                status: 'processing', retries: 1, error: null,
                createdAt: '2026-12-06T09:00:00.000Z', updatedAt: '2026-12-06T09:01:00.000Z'
            },
            {
                hash: HASH_B, path: 'docs/b.pdf', imageName: 'image_2.png', page: null,
                status: 'pending', retries: 0, error: 'boom',
                createdAt: '2026-12-06T09:02:00.000Z', updatedAt: '2026-12-06T09:02:00.000Z'
            }
        ]);
        const sql = fakePool.query.mock.calls[0][0];
        expect(sql).toContain('JOIN file_images fi ON fi.hash = ia.image_hash');
        expect(sql).toContain('JOIN files f ON f.id = ia.file_id');
        expect(sql).toContain("ia.status IN ('pending', 'processing', 'error')");
        expect(sql).toContain('FIELD(ia.status');
        expect(fakePool.query.mock.calls[0][1]).toEqual([50]);
    });

    it('listContext returns a hash→context map from one JOIN query', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[
            { image_hash: HASH_A, path: 'docs/a.pdf', page: 3, caption: 'Cap' },
            { image_hash: HASH_B, path: 'docs/b.pdf', page: null, caption: null }
        ]]);
        const map = await store.listContext([HASH_A, HASH_B]);
        expect(map.get(HASH_A)).toEqual({ path: 'docs/a.pdf', page: 3, caption: 'Cap' });
        expect(map.get(HASH_B)).toEqual({ path: 'docs/b.pdf', page: null, caption: null });
        expect(fakePool.query.mock.calls[0][1]).toEqual([HASH_A, HASH_B]);
    });

    it('listContext returns an empty map without a query for an empty list', async () => {
        const { store } = makeStore();
        const map = await store.listContext([]);
        expect(map.size).toBe(0);
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('listPage returns a mapped page with JOIN context (default sort updatedAt desc, no filter)', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 7 }]])
            .mockResolvedValueOnce([[{
                ...makeRow({ status: 'done', is_table: 1, description: 'Eine Tabelle.' }),
                path: 'docs/a.pdf', image_name: 'image_1.png', page: 3
            }]]);
        const page = await store.listPage({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc' });
        expect(page.total).toBe(7);
        expect(page.pageSize).toBe(20);
        expect(page.sort).toBe('updatedAt');
        expect(page.dir).toBe('desc');
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({
            hash: HASH_A,
            status: 'done',
            isTable: true,
            description: 'Eine Tabelle.',
            path: 'docs/a.pdf',
            imageName: 'image_1.png',
            page: 3
        });
        const [countSql] = fakePool.query.mock.calls[0];
        expect(countSql).toContain('JOIN file_images fi ON fi.hash = ia.image_hash');
        expect(countSql).toContain('JOIN files f ON f.id = ia.file_id');
        expect(countSql).not.toContain('WHERE');
        const [listSql, listParams] = fakePool.query.mock.calls[1];
        expect(listSql).toContain('SELECT ia.*, f.path, fi.image_name, fi.page');
        expect(listSql).toContain('ORDER BY ia.updated_at IS NULL ASC, ia.updated_at DESC, ia.image_hash ASC');
        expect(listSql).toContain('LIMIT ? OFFSET ?');
        expect(listParams).toEqual([20, 0]);
    });

    it('listPage applies LIMIT/OFFSET for pageSize > 0', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 42 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 3, pageSize: 20, sort: 'path', dir: 'asc' });
        const [listSql, listParams] = fakePool.query.mock.calls[1];
        expect(listSql).toContain('ORDER BY f.path IS NULL ASC, f.path ASC, ia.image_hash ASC');
        expect(listSql).toContain('LIMIT ? OFFSET ?');
        expect(listParams).toEqual([20, 40]);
    });

    it('listPage omits LIMIT for pageSize = 0 (all entries)', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 5 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 0, sort: 'updatedAt', dir: 'desc' });
        const [listSql, listParams] = fakePool.query.mock.calls[1];
        expect(listSql).not.toContain('LIMIT');
        expect(listParams).toEqual([]);
    });

    it('listPage builds the q filter as LIKE on path OR image_name OR description', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc', filter: { q: 'report' } });
        const [countSql, countParams] = fakePool.query.mock.calls[0];
        expect(countSql).toContain('WHERE (f.path LIKE ? OR fi.image_name LIKE ? OR ia.description LIKE ?)');
        expect(countParams).toEqual(['%report%', '%report%', '%report%']);
    });

    it('listPage builds the status filter as IN list', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 2 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc', filter: { status: ['done', 'error'] } });
        const [countSql, countParams] = fakePool.query.mock.calls[0];
        expect(countSql).toContain('WHERE ia.status IN (?, ?)');
        expect(countParams).toEqual(['done', 'error']);
    });

    it('listPage builds the isTable filter (true → 1, false → 0)', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 0 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc', filter: { isTable: true } });
        expect(fakePool.query.mock.calls[0][0]).toContain('WHERE ia.is_table = ?');
        expect(fakePool.query.mock.calls[0][1]).toEqual([1]);

        fakePool.query
            .mockResolvedValueOnce([[{ n: 0 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'updatedAt', dir: 'desc', filter: { isTable: false } });
        expect(fakePool.query.mock.calls[2][0]).toContain('WHERE ia.is_table = ?');
        expect(fakePool.query.mock.calls[2][1]).toEqual([0]);
    });

    it('listPage sorts by FIELD() selection order for status + status filter', async () => {
        const { store } = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 2 }]])
            .mockResolvedValueOnce([[]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'status', dir: 'asc', filter: { status: ['error', 'done'] } });
        const [listSql, listParams] = fakePool.query.mock.calls[1];
        expect(listSql).toContain('ORDER BY FIELD(ia.status, ?, ?) ASC, ia.image_hash ASC');
        // WHERE-Filter-Params + FIELD-Params + LIMIT/OFFSET
        expect(listParams).toEqual(['error', 'done', 'error', 'done', 20, 0]);
    });

    it('listPage throws invalid_sort for an unknown sort key', async () => {
        const { store } = makeStore();
        await expect(store.listPage({ page: 1, pageSize: 20, sort: 'mtime', dir: 'desc' }))
            .rejects.toThrow('invalid sort: mtime');
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('listStatuses returns a hash→status map from one query', async () => {
        const { store } = makeStore();
        fakePool.query.mockResolvedValueOnce([[
            { image_hash: HASH_A, status: 'done' },
            { image_hash: HASH_B, status: 'error' }
        ]]);
        const map = await store.listStatuses([HASH_A, HASH_B]);
        expect(map.get(HASH_A)).toBe('done');
        expect(map.get(HASH_B)).toBe('error');
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('SELECT image_hash, status FROM image_analyses WHERE image_hash IN (?, ?)');
        expect(params).toEqual([HASH_A, HASH_B]);
    });

    it('listStatuses returns an empty map without a query for an empty list', async () => {
        const { store } = makeStore();
        const map = await store.listStatuses([]);
        expect(map.size).toBe(0);
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('migration 009 defines image_analyses with PK, FK cascades and indexes', () => {
        const sql = readFileSync(
            new URL('../src/db/migrations/009_image_analyses.sql', import.meta.url),
            'utf8'
        );
        expect(sql).toContain('CREATE TABLE IF NOT EXISTS image_analyses');
        expect(sql).toContain('PRIMARY KEY (image_hash)');
        expect(sql).toContain('CONSTRAINT fk_image_analyses_image FOREIGN KEY (image_hash)');
        expect(sql).toContain('REFERENCES file_images (hash) ON DELETE CASCADE');
        expect(sql).toContain('CONSTRAINT fk_image_analyses_file FOREIGN KEY (file_id)');
        expect(sql).toContain('REFERENCES files (id) ON DELETE CASCADE');
        expect(sql).toContain('KEY idx_image_analyses_status (status)');
        expect(sql).toContain('KEY idx_image_analyses_file_id (file_id)');
        // migrate.js `splitStatements` strippt nur KOMPLETTE Zeilen mit `--` —
        // Mid-Line-Kommentare würden als Teil des Statements an MariaDB gehen.
        const strayCommentLines = sql.split('\n').filter((l) => l.includes('--') && !/^\s*--/.test(l));
        expect(strayCommentLines).toEqual([]);
    });

    it('findByHash logs and rethrows DB errors', async () => {
        const { store, logger } = makeStore();
        fakePool.query.mockRejectedValueOnce(new Error('db down'));
        await expect(store.findByHash(HASH_A)).rejects.toThrow('db down');
        expect(logger.error).toHaveBeenCalled();
    });
});