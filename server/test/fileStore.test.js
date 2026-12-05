import { describe, it, expect, vi, beforeEach } from 'vitest';

// Fake-Pool + Fake-Connection für `mysql2/promise` (via vi.hoisted, damit sie
// vor dem Mock-Factory-Call existieren).
const { fakePool, fakeConn } = vi.hoisted(() => {
    const fakeConn = {
        beginTransaction: vi.fn(),
        query: vi.fn(),
        commit: vi.fn(),
        rollback: vi.fn(),
        release: vi.fn()
    };
    const fakePool = {
        query: vi.fn(),
        getConnection: vi.fn(() => fakeConn),
        end: vi.fn()
    };
    return { fakePool, fakeConn };
});

vi.mock('mysql2/promise', () => ({
    default: {
        createPool: vi.fn(() => fakePool)
    }
}));

import { Database } from '../src/Database.js';
import { FileStore, buildFileFilterSql, buildListFilterSql } from '../src/Models/FileStore.js';
import { globToRegex } from '../src/Utils/glob.js';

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

function makeStore() {
    const logger = { log: vi.fn(), error: vi.fn() };
    const database = new Database({ db: dbConfig, logger });
    return new FileStore({ db: database, logger });
}

describe('FileStore', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('upsert passes the correct parameters (INSERT ... ON DUPLICATE KEY UPDATE)', async () => {
        const store = makeStore();
        fakeConn.query
            .mockResolvedValueOnce([[]]) // SELECT ... FOR UPDATE (keine existing-Zeile)
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // INSERT
        await store.upsert('docs/report.pdf', {
            size: 102400,
            mtime: '2026-11-15T22:00:00.000Z',
            ctime: '2026-11-15T21:59:00.000Z',
            status: 'done',
            lastEvent: 'create',
            processedAt: '2026-11-15T22:00:05.000Z',
            startedAt: '2026-11-15T22:00:00.000Z',
            finishedAt: '2026-11-15T22:00:05.000Z'
        });

        // SELECT ... FOR UPDATE zuerst
        expect(fakeConn.query.mock.calls[0][0]).toContain('SELECT * FROM files WHERE path = ? FOR UPDATE');
        expect(fakeConn.query.mock.calls[0][1]).toEqual(['docs/report.pdf']);

        // INSERT mit korrekten Parametern
        // (DATETIME-Spalten: MariaDB-Format `YYYY-MM-DD HH:MM:SS.sss` UTC, keine ISO-8601)
        const [sql, params] = fakeConn.query.mock.calls[1];
        expect(sql).toContain('INSERT INTO files');
        expect(sql).toContain('ON DUPLICATE KEY UPDATE');
        expect(sql).toContain('VALUES(size)');
        expect(sql).toContain('image_count');
        expect(params).toEqual([
            'docs/report.pdf',
            102400,
            '2026-11-15 22:00:00.000',
            '2026-11-15 21:59:00.000',
            'done',
            'create',
            '2026-11-15 22:00:05.000', // processedAt
            '2026-11-15 22:00:00.000', // startedAt
            '2026-11-15 22:00:05.000', // finishedAt
            null, // deletedAt
            null, // chunkCount
            null, // processingDurationMs
            null  // imageCount
        ]);

        // Transaktion: begin + commit
        expect(fakeConn.beginTransaction).toHaveBeenCalledTimes(1);
        expect(fakeConn.commit).toHaveBeenCalledTimes(1);
        expect(fakeConn.release).toHaveBeenCalledTimes(1);
    });

    it('upsert returns the entry with ISO datetimes (Snapshot-Shape bleibt stabil)', async () => {
        const store = makeStore();
        fakeConn.query
            .mockResolvedValueOnce([[]]) // SELECT ... FOR UPDATE (keine existing-Zeile)
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // INSERT
        const entry = await store.upsert('a.txt', {
            mtime: '2026-11-15T22:00:00.000Z',
            ctime: '2026-11-15T21:59:00.000Z',
            processedAt: '2026-11-15T22:00:05.000Z'
        });

        // Entry (API/Snapshot) behält ISO-Strings — nur die SQL-Parameter sind im DB-Format.
        expect(entry.mtime).toBe('2026-11-15T22:00:00.000Z');
        expect(entry.ctime).toBe('2026-11-15T21:59:00.000Z');
        expect(entry.processedAt).toBe('2026-11-15T22:00:05.000Z');
    });

    it('upsert merges into an existing entry (keeps untouched fields, latest-wins)', async () => {
        const store = makeStore();
        const existingRow = {
            id: 1,
            path: 'docs/report.pdf',
            size: 100,
            mtime: new Date('2026-11-15T20:00:00.000Z'),
            ctime: new Date('2026-11-15T19:00:00.000Z'),
            status: 'done',
            last_event: 'create',
            processed_at: new Date('2026-11-15T20:00:05.000Z'),
            deleted_at: null,
            chunk_count: 5,
            processing_duration_ms: 1234,
            created_at: new Date('2026-11-15T19:00:00.000Z'),
            updated_at: new Date('2026-11-15T20:00:05.000Z')
        };
        fakeConn.query
            .mockResolvedValueOnce([[existingRow]]) // SELECT ... FOR UPDATE
            .mockResolvedValueOnce([{ affectedRows: 2 }]); // INSERT (update)
        const entry = await store.upsert('docs/report.pdf', { size: 200, lastEvent: 'modify' });

        // latest-wins: size + lastEvent aus meta
        expect(entry.size).toBe(200);
        expect(entry.lastEvent).toBe('modify');
        // unangetastete Felder bleiben (aus existing)
        expect(entry.status).toBe('done');
        expect(entry.mtime).toBe('2026-11-15T20:00:00.000Z');
        expect(entry.ctime).toBe('2026-11-15T19:00:00.000Z');
        expect(entry.processedAt).toBe('2026-11-15T20:00:05.000Z');
        // updatedAt wird neu gesetzt
        expect(entry.updatedAt).toBeTruthy();
    });

    it('maps a row to an entry (DATETIME→ISO, chunk_count/processing_duration_ms, kein id/created_at)', async () => {
        const store = makeStore();
        const row = {
            id: 42,
            path: 'docs/report.pdf',
            hash: 'c'.repeat(64),
            size: 102400,
            mtime: new Date('2026-11-15T22:00:00.000Z'),
            ctime: new Date('2026-11-15T21:59:00.000Z'),
            status: 'done',
            last_event: 'create',
            processed_at: new Date('2026-11-15T22:00:05.000Z'),
            started_at: new Date('2026-11-15T22:00:00.000Z'),
            finished_at: new Date('2026-11-15T22:00:05.000Z'),
            deleted_at: null,
            chunk_count: 5,
            processing_duration_ms: 1234,
            image_count: 3,
            created_at: new Date('2026-11-15T21:00:00.000Z'),
            updated_at: new Date('2026-11-15T22:00:05.000Z')
        };
        fakePool.query.mockResolvedValueOnce([[row]]);
        const entry = await store.get('docs/report.pdf');

        // DATETIME → ISO-String (UTC)
        expect(entry.mtime).toBe('2026-11-15T22:00:00.000Z');
        expect(entry.ctime).toBe('2026-11-15T21:59:00.000Z');
        expect(entry.processedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(entry.startedAt).toBe('2026-11-15T22:00:00.000Z');
        expect(entry.finishedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(entry.updatedAt).toBe('2026-11-15T22:00:05.000Z');
        // chunk_count / processing_duration_ms / image_count → Entry-Felder
        expect(entry.chunkCount).toBe(5);
        expect(entry.processingDurationMs).toBe(1234);
        expect(entry.imageCount).toBe(3);
        // hash (Generated Column) → Entry-Feld
        expect(entry.hash).toBe('c'.repeat(64));
        // id / created_at werden NICHT übernommen
        expect(entry.id).toBeUndefined();
        expect(entry.created_at).toBeUndefined();
        expect(entry.createdAt).toBeUndefined();
    });

    it('list() returns all rows (SQL hat ORDER BY path)', async () => {
        const store = makeStore();
        const rows = [
            { id: 1, path: 'a.txt', size: 1, mtime: null, ctime: null, status: 'done', last_event: null, processed_at: null, deleted_at: null, chunk_count: null, processing_duration_ms: null, created_at: null, updated_at: null },
            { id: 2, path: 'b.txt', size: 2, mtime: null, ctime: null, status: 'done', last_event: null, processed_at: null, deleted_at: null, chunk_count: null, processing_duration_ms: null, created_at: null, updated_at: null }
        ];
        fakePool.query.mockResolvedValueOnce([[rows[0], rows[1]]]);
        const entries = await store.list();

        expect(entries).toHaveLength(2);
        expect(entries[0].path).toBe('a.txt');
        expect(entries[1].path).toBe('b.txt');
        expect(fakePool.query.mock.calls[0][0]).toContain('ORDER BY path');
    });

    it('get() returns null when no row exists', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[]]);
        const entry = await store.get('nonexistent.txt');
        expect(entry).toBeNull();
    });

    it('getDetail() returns the entry + createdAt (Snapshot-Shape + created_at)', async () => {
        const store = makeStore();
        const row = {
            id: 42,
            path: 'docs/report.pdf',
            hash: 'c'.repeat(64),
            size: 102400,
            mtime: new Date('2026-11-15T22:00:00.000Z'),
            ctime: new Date('2026-11-15T21:59:00.000Z'),
            status: 'done',
            last_event: 'create',
            processed_at: new Date('2026-11-15T22:00:05.000Z'),
            started_at: new Date('2026-11-15T22:00:00.000Z'),
            finished_at: new Date('2026-11-15T22:00:05.000Z'),
            deleted_at: null,
            chunk_count: 5,
            processing_duration_ms: 1234,
            image_count: 3,
            created_at: new Date('2026-11-15T21:00:00.000Z'),
            updated_at: new Date('2026-11-15T22:00:05.000Z')
        };
        fakePool.query.mockResolvedValueOnce([[row]]);
        const detail = await store.getDetail('docs/report.pdf');

        // Snapshot-Shape-Felder (wie get())
        expect(detail.path).toBe('docs/report.pdf');
        expect(detail.chunkCount).toBe(5);
        expect(detail.imageCount).toBe(3);
        expect(detail.mtime).toBe('2026-11-15T22:00:00.000Z');
        expect(detail.ctime).toBe('2026-11-15T21:59:00.000Z');
        expect(detail.processedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(detail.startedAt).toBe('2026-11-15T22:00:00.000Z');
        expect(detail.finishedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(detail.updatedAt).toBe('2026-11-15T22:00:05.000Z');
        // createdAt wird zusätzlich mitgeführt (nur im Detail, nicht im Snapshot)
        expect(detail.createdAt).toBe('2026-11-15T21:00:00.000Z');
    });

    it('getDetail() returns null when no row exists', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[]]);
        const detail = await store.getDetail('nonexistent.txt');
        expect(detail).toBeNull();
    });

    it('ensureIds creates missing rows (INSERT IGNORE) + returns path→id map', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE
            .mockResolvedValueOnce([[{ path: 'a.txt', id: 1 }, { path: 'b.txt', id: 2 }]]); // SELECT
        const map = await store.ensureIds(['a.txt', 'b.txt']);

        expect(map).toEqual({ 'a.txt': 1, 'b.txt': 2 });
        // INSERT IGNORE mit Multi-Row VALUES
        const [insertSql, insertParams] = fakePool.query.mock.calls[0];
        expect(insertSql).toContain('INSERT IGNORE INTO files (path, status)');
        expect(insertSql).toContain('(?, ?), (?, ?)');
        expect(insertParams).toEqual(['a.txt', 'pending', 'b.txt', 'pending']);
        // SELECT path, id WHERE path IN (...)
        const [selectSql, selectParams] = fakePool.query.mock.calls[1];
        expect(selectSql).toContain('SELECT path, id FROM files WHERE path IN');
        expect(selectParams).toEqual(['a.txt', 'b.txt']);
    });

    it('ensureIds with empty list returns {} (keine Queries)', async () => {
        const store = makeStore();
        const map = await store.ensureIds([]);
        expect(map).toEqual({});
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('ensureIds dedupes paths', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE
            .mockResolvedValueOnce([[{ path: 'a.txt', id: 1 }]]); // SELECT
        const map = await store.ensureIds(['a.txt', 'a.txt', 'a.txt']);

        expect(map).toEqual({ 'a.txt': 1 });
        const [insertSql, insertParams] = fakePool.query.mock.calls[0];
        expect(insertSql).toContain('(?, ?)');
        expect(insertSql).not.toContain('(?, ?), (?, ?)');
        expect(insertParams).toEqual(['a.txt', 'pending']);
    });
});

describe('buildFileFilterSql', () => {
    it('leere/fehlende Whitelist → kein WHERE (alle Dateien)', () => {
        expect(buildFileFilterSql(undefined)).toEqual({ where: '', params: [] });
        expect(buildFileFilterSql(null)).toEqual({ where: '', params: [] });
        expect(buildFileFilterSql([])).toEqual({ where: '', params: [] });
    });

    it('1 Pattern → 1 REGEXP-Klausel mit COLLATE utf8mb4_bin', () => {
        const { where, params } = buildFileFilterSql(['*.md']);
        expect(where).toBe('WHERE (path COLLATE utf8mb4_bin REGEXP ?)');
        expect(params).toEqual([globToRegex('*.md').source]);
    });

    it('mehrere Patterns → OR-verknüpfte Klauseln', () => {
        const { where, params } = buildFileFilterSql(['*.md', 'docs/**']);
        expect(where).toBe('WHERE (path COLLATE utf8mb4_bin REGEXP ? OR path COLLATE utf8mb4_bin REGEXP ?)');
        expect(params).toEqual([globToRegex('*.md').source, globToRegex('docs/**').source]);
    });

    it('nicht-String / leer / nur-Whitespace-Patterns werden übersprungen', () => {
        const { where, params } = buildFileFilterSql([42, null, '', '   ', '*.md']);
        expect(where).toBe('WHERE (path COLLATE utf8mb4_bin REGEXP ?)');
        expect(params).toEqual([globToRegex('*.md').source]);
    });

    it('alle Patterns ungültig → WHERE 1=0 (keine Datei)', () => {
        expect(buildFileFilterSql([42, null, '', '   '])).toEqual({ where: 'WHERE 1=0', params: [] });
    });
});

describe('FileStore.countFiltered', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('zählt alle Dateien ohne Whitelist (kein WHERE)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[{ n: 42 }]]);
        const n = await store.countFiltered(undefined);

        expect(n).toBe(42);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('SELECT COUNT(*) AS n FROM files');
        expect(sql).not.toContain('WHERE');
        expect(params).toEqual([]);
    });

    it('zählt gefilterte Dateien mit Whitelist (REGEXP-Klausel + Params)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[{ n: 7 }]]);
        const n = await store.countFiltered(['*.md', 'docs/**']);

        expect(n).toBe(7);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('WHERE (path COLLATE utf8mb4_bin REGEXP ? OR path COLLATE utf8mb4_bin REGEXP ?)');
        expect(params).toEqual([globToRegex('*.md').source, globToRegex('docs/**').source]);
    });
});

describe('FileStore.listFiltered', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('liefert die gefilterte Liste (ORDER BY path, rowToEntry-Shape)', async () => {
        const store = makeStore();
        const rows = [
            { id: 1, path: 'a.txt', size: 1, mtime: null, ctime: null, status: 'done', last_event: null, processed_at: null, deleted_at: null, chunk_count: null, processing_duration_ms: null, created_at: null, updated_at: null },
            { id: 2, path: 'b.txt', size: 2, mtime: null, ctime: null, status: 'done', last_event: null, processed_at: null, deleted_at: null, chunk_count: null, processing_duration_ms: null, created_at: null, updated_at: null }
        ];
        fakePool.query.mockResolvedValueOnce([[rows[0], rows[1]]]);
        const entries = await store.listFiltered(['*.txt']);

        expect(entries).toHaveLength(2);
        expect(entries[0].path).toBe('a.txt');
        expect(entries[1].path).toBe('b.txt');
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('ORDER BY path');
        expect(sql).toContain('WHERE (path COLLATE utf8mb4_bin REGEXP ?)');
        expect(params).toEqual([globToRegex('*.txt').source]);
    });
});

describe('FileStore.listPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    const row = {
        id: 1,
        path: 'docs/report.pdf',
        hash: 'c'.repeat(64),
        size: 102400,
        mtime: new Date('2026-11-15T22:00:00.000Z'),
        ctime: new Date('2026-11-15T21:59:00.000Z'),
        status: 'done',
        last_event: 'create',
        processed_at: new Date('2026-11-15T22:00:05.000Z'),
        started_at: new Date('2026-11-15T22:00:00.000Z'),
        finished_at: new Date('2026-11-15T22:00:05.000Z'),
        deleted_at: null,
        chunk_count: 5,
        processing_duration_ms: 1234,
        image_count: 3,
        created_at: new Date('2026-11-15T21:00:00.000Z'),
        updated_at: new Date('2026-11-15T22:00:05.000Z')
    };

    it('sortiert mit NULLs-last + path-Tie-Breaker (dir=desc)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 3 }]]) // COUNT(*)
            .mockResolvedValueOnce([[row]]);     // SELECT (Seite)
        await store.listPage({ page: 1, pageSize: 10, sort: 'mtime', dir: 'desc' });

        const [sql] = fakePool.query.mock.calls[1];
        expect(sql).toContain('ORDER BY mtime IS NULL ASC, mtime DESC, path ASC');
    });

    it('sortiert aufsteigend (dir=asc)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 20, sort: 'size', dir: 'asc' });

        const [sql] = fakePool.query.mock.calls[1];
        expect(sql).toContain('ORDER BY size IS NULL ASC, size ASC, path ASC');
    });

    it('mappt duration → processing_duration_ms', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'duration', dir: 'desc' });

        const [sql] = fakePool.query.mock.calls[1];
        expect(sql).toContain('ORDER BY processing_duration_ms IS NULL ASC, processing_duration_ms DESC, path ASC');
    });

    it('mappt lastEvent → last_event', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'lastEvent', dir: 'asc' });

        const [sql] = fakePool.query.mock.calls[1];
        expect(sql).toContain('ORDER BY last_event IS NULL ASC, last_event ASC, path ASC');
    });

    it('setzt LIMIT/OFFSET bei pageSize > 0 (page ist 1-basiert)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 42 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 3, pageSize: 20, sort: 'mtime', dir: 'desc' });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('LIMIT ? OFFSET ?');
        expect(params).toEqual([20, 40]);
    });

    it('setzt KEIN LIMIT bei pageSize = 0 (alle)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 7 }]])
            .mockResolvedValueOnce([[row, row]]);
        const res = await store.listPage({ page: 1, pageSize: 0, sort: 'mtime', dir: 'desc' });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).not.toContain('LIMIT');
        expect(params).toEqual([]);
        expect(res.items).toHaveLength(2);
    });

    it('liefert total aus COUNT(*) + echo von page/pageSize/sort/dir', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 128 }]])
            .mockResolvedValueOnce([[row]]);
        const res = await store.listPage({ page: 2, pageSize: 50, sort: 'status', dir: 'asc' });

        expect(res.total).toBe(128);
        expect(res.page).toBe(2);
        expect(res.pageSize).toBe(50);
        expect(res.sort).toBe('status');
        expect(res.dir).toBe('asc');
        expect(res.items).toHaveLength(1);
    });

    it('mappt Zeilen via rowToEntry (ISO-Datetimes, camelCase, kein id/created_at)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        const res = await store.listPage({ page: 1, pageSize: 10, sort: 'mtime', dir: 'desc' });

        const item = res.items[0];
        expect(item.path).toBe('docs/report.pdf');
        expect(item.hash).toBe('c'.repeat(64));
        expect(item.size).toBe(102400);
        expect(item.mtime).toBe('2026-11-15T22:00:00.000Z');
        expect(item.ctime).toBe('2026-11-15T21:59:00.000Z');
        expect(item.status).toBe('done');
        expect(item.lastEvent).toBe('create');
        expect(item.processedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(item.chunkCount).toBe(5);
        expect(item.processingDurationMs).toBe(1234);
        expect(item.imageCount).toBe(3);
        expect(item.updatedAt).toBe('2026-11-15T22:00:05.000Z');
        expect(item.id).toBeUndefined();
        expect(item.created_at).toBeUndefined();
    });

    it('wendet die Whitelist auf COUNT und SELECT an', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'mtime', dir: 'desc', whitelist: ['*.md'] });

        const [countSql, countParams] = fakePool.query.mock.calls[0];
        expect(countSql).toContain('WHERE (path COLLATE utf8mb4_bin REGEXP ?)');
        expect(countParams).toEqual([globToRegex('*.md').source]);

        const [selectSql, selectParams] = fakePool.query.mock.calls[1];
        expect(selectSql).toContain('WHERE (path COLLATE utf8mb4_bin REGEXP ?)');
        expect(selectParams).toEqual([globToRegex('*.md').source, 10, 0]);
    });

    it('wirft code invalid_sort für unbekannte Sort-Schlüssel (keine Query)', async () => {
        const store = makeStore();
        await expect(store.listPage({ page: 1, pageSize: 10, sort: 'bogus', dir: 'asc' }))
            .rejects.toMatchObject({ code: 'invalid_sort' });
        expect(fakePool.query).not.toHaveBeenCalled();
    });

    it('Filter q: case-insensitive LIKE auf path (COUNT + SELECT)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'path', dir: 'asc', filter: { q: 'report' } });

        const [countSql, countParams] = fakePool.query.mock.calls[0];
        expect(countSql).toContain('WHERE path LIKE ?');
        expect(countParams).toEqual(['%report%']);

        const [selectSql, selectParams] = fakePool.query.mock.calls[1];
        expect(selectSql).toContain('WHERE path LIKE ?');
        expect(selectParams).toEqual(['%report%', 10, 0]);
    });

    it('Filter size/duration: Bereichsklauseln (>= / <=)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({
            page: 1, pageSize: 10, sort: 'size', dir: 'desc',
            filter: { sizeMin: 1000, sizeMax: 999999, durationMin: 500, durationMax: 5000 }
        });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('size >= ?');
        expect(sql).toContain('size <= ?');
        expect(sql).toContain('processing_duration_ms >= ?');
        expect(sql).toContain('processing_duration_ms <= ?');
        expect(params).toEqual([1000, 999999, 500, 5000, 10, 0]);
    });

    it('Filter status: IN-Klausel + Auswahlreihenfolge als Sortierung (FIELD)', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({
            page: 1, pageSize: 10, sort: 'status', dir: 'asc',
            filter: { status: ['error', 'done', 'pending'] }
        });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('status IN (?, ?, ?)');
        expect(sql).toContain('ORDER BY FIELD(status, ?, ?, ?) ASC, path ASC');
        // WHERE-Parameter (status) + Sort-Parameter (status) + LIMIT/OFFSET
        expect(params).toEqual(['error', 'done', 'pending', 'error', 'done', 'pending', 10, 0]);
    });

    it('Filter status: ohne sort=status bleibt die normale Spalten-Sortierung', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({
            page: 1, pageSize: 10, sort: 'path', dir: 'asc',
            filter: { status: ['done', 'error'] }
        });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('status IN (?, ?)');
        expect(sql).toContain('ORDER BY path IS NULL ASC, path ASC, path ASC');
        expect(params).toEqual(['done', 'error', 10, 0]);
    });

    it('Filter lastEvent: exakte Übereinstimmung; Sonderwert "null" → IS NULL', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'path', dir: 'asc', filter: { lastEvent: 'create' } });
        let [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('last_event = ?');
        expect(params).toEqual(['create', 10, 0]);

        vi.clearAllMocks();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'path', dir: 'asc', filter: { lastEvent: 'null' } });
        [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('last_event IS NULL');
        expect(params).toEqual([10, 0]);
    });

    it('Filter + Whitelist: beide WHERE-Klauseln AND-verknüpft', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({
            page: 1, pageSize: 10, sort: 'path', dir: 'asc',
            whitelist: ['*.pdf'], filter: { q: 'report', status: ['done'] }
        });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).toContain('WHERE (path COLLATE utf8mb4_bin REGEXP ?) AND path LIKE ? AND status IN (?)');
        expect(params).toEqual([globToRegex('*.pdf').source, '%report%', 'done', 10, 0]);
    });

    it('leerer Filter (undefined) → keine zusätzlichen Klauseln', async () => {
        const store = makeStore();
        fakePool.query
            .mockResolvedValueOnce([[{ n: 1 }]])
            .mockResolvedValueOnce([[row]]);
        await store.listPage({ page: 1, pageSize: 10, sort: 'path', dir: 'asc' });

        const [sql, params] = fakePool.query.mock.calls[1];
        expect(sql).not.toContain('WHERE');
        expect(params).toEqual([10, 0]);
    });
});

describe('FileStore.tombstones', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('countTombstones: zählt nur status=deleted (ohne Whitelist)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[{ n: 3 }]]);

        const n = await store.countTombstones();

        expect(n).toBe(3);
        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toBe("SELECT COUNT(*) AS n FROM files WHERE status = 'deleted'");
        expect(params).toEqual([]);
    });

    it('countTombstones: Whitelist wird mit AND verknüpft', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[{ n: 1 }]]);

        await store.countTombstones(['*.pdf']);

        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain("WHERE (path COLLATE utf8mb4_bin REGEXP ?) AND status = 'deleted'");
        expect(params).toEqual([globToRegex('*.pdf').source]);
    });

    it('listTombstonePaths: liefert die Pfade der deleted-Zeilen', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[{ path: 'a.pdf' }, { path: 'b.pdf' }]]);

        const paths = await store.listTombstonePaths();

        expect(paths).toEqual(['a.pdf', 'b.pdf']);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toBe("SELECT path FROM files WHERE status = 'deleted'");
    });

    it('deleteTombstones: löscht nur status=deleted und liefert affectedRows', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 2 }]);

        const count = await store.deleteTombstones();

        expect(count).toBe(2);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toBe("DELETE FROM files WHERE status = 'deleted'");
    });
});

describe('buildListFilterSql', () => {
    it('leer/undefined → keine Klauseln', () => {
        expect(buildListFilterSql(undefined)).toEqual({ where: '', params: [] });
        expect(buildListFilterSql({})).toEqual({ where: '', params: [] });
    });

    it('baut AND-Klauseln nur für gesetzte Werte', () => {
        const { where, params } = buildListFilterSql({
            q: 'abc', sizeMin: 1, sizeMax: 2, durationMin: 3, durationMax: 4,
            status: ['a', 'b'], lastEvent: 'create'
        });
        expect(where).toBe(
            'WHERE path LIKE ? AND size >= ? AND size <= ? AND processing_duration_ms >= ? AND processing_duration_ms <= ? AND status IN (?, ?) AND last_event = ?'
        );
        expect(params).toEqual(['%abc%', 1, 2, 3, 4, 'a', 'b', 'create']);
    });

    it('lastEvent "null" → IS NULL (kein Parameter)', () => {
        const { where, params } = buildListFilterSql({ lastEvent: 'null' });
        expect(where).toBe('WHERE last_event IS NULL');
        expect(params).toEqual([]);
    });
});
