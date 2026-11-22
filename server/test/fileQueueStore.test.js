import { describe, it, expect, vi, beforeEach } from 'vitest';

// Fake-Pool + Fake-Connection für `mysql2/promise` (via vi.hoisted).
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
import { FileQueueStore } from '../src/Models/FileQueueStore.js';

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
    return new FileQueueStore({ db: database, logger });
}

describe('FileQueueStore', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('upsert passes the correct parameters (INSERT ... ON DUPLICATE KEY UPDATE)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        await store.upsert({
            id: 'job-123',
            fileId: 42,
            event: 'create',
            status: 'pending',
            position: 1,
            retries: 0,
            error: null,
            enqueuedAt: '2026-11-20T10:00:00.000Z',
            startedAt: null,
            finishedAt: null
        });

        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('INSERT INTO file_queue');
        expect(sql).toContain('file_id');
        expect(sql).toContain('ON DUPLICATE KEY UPDATE');
        expect(params).toEqual([
            'job-123',
            42, // fileId
            'create',
            'pending',
            1,
            0,
            null,
            '2026-11-20 10:00:00.000', // enqueuedAt (DB-Format)
            null, // startedAt
            null  // finishedAt
        ]);
    });

    it('remove deletes the job by id', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        await store.remove('job-123');

        const [sql, params] = fakePool.query.mock.calls[0];
        expect(sql).toContain('DELETE FROM file_queue WHERE id = ?');
        expect(params).toEqual(['job-123']);
    });

    it('list returns all rows (JOIN files für path, ORDER BY position ASC)', async () => {
        const store = makeStore();
        const rows = [
            { id: 'job-1', file_id: 1, path: 'a.txt', event: 'create', status: 'pending', position: 1, retries: 0, error: null, enqueued_at: new Date('2026-11-20T10:00:00.000Z'), started_at: null, finished_at: null, created_at: null, updated_at: null },
            { id: 'job-2', file_id: 2, path: 'b.txt', event: 'modify', status: 'processing', position: 2, retries: 1, error: null, enqueued_at: new Date('2026-11-20T10:01:00.000Z'), started_at: new Date('2026-11-20T10:02:00.000Z'), finished_at: null, created_at: null, updated_at: null }
        ];
        fakePool.query.mockResolvedValueOnce([[rows[0], rows[1]]]);
        const entries = await store.list();

        expect(entries).toHaveLength(2);
        expect(entries[0].id).toBe('job-1');
        expect(entries[0].fileId).toBe(1);
        expect(entries[0].path).toBe('a.txt');
        expect(entries[0].status).toBe('pending');
        expect(entries[0].position).toBe(1);
        expect(entries[0].enqueuedAt).toBe('2026-11-20T10:00:00.000Z');
        expect(entries[1].id).toBe('job-2');
        expect(entries[1].fileId).toBe(2);
        expect(entries[1].path).toBe('b.txt');
        expect(entries[1].status).toBe('processing');
        expect(entries[1].position).toBe(2);
        expect(entries[1].startedAt).toBe('2026-11-20T10:02:00.000Z');
        const sql = fakePool.query.mock.calls[0][0];
        expect(sql).toContain('LEFT JOIN files f ON f.id = fq.file_id');
        expect(sql).toContain('ORDER BY fq.position ASC');
    });

    it('setPendingToPaused updates pending → paused', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 3 }]);
        const count = await store.setPendingToPaused();

        expect(count).toBe(3);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'paused' WHERE status = 'pending'");
    });

    it('setPausedToPending updates paused → pending', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 2 }]);
        const count = await store.setPausedToPending();

        expect(count).toBe(2);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'pending' WHERE status = 'paused'");
    });

    it('setAllToAborted updates pending + paused → aborted', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 4 }]);
        const count = await store.setAllToAborted();

        expect(count).toBe(4);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'aborted'");
        expect(sql).toContain("WHERE status IN ('pending', 'paused')");
    });

    it('setErrorToPending updates error → pending (retries=0, error=NULL)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]);
        const count = await store.setErrorToPending();

        expect(count).toBe(1);
        const [sql] = fakePool.query.mock.calls[0];
        expect(sql).toContain("SET status = 'pending'");
        expect(sql).toContain('retries = 0');
        expect(sql).toContain('error = NULL');
        expect(sql).toContain("WHERE status = 'error'");
    });

    it('sync upserts all active jobs + removes inactive ones (in a transaction)', async () => {
        const store = makeStore();
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // upsert job-1
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // upsert job-2
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // DELETE inactive

        await store.sync([
            { id: 'job-1', fileId: 1, event: 'create', status: 'pending', position: 1, retries: 0, error: null, enqueuedAt: '2026-11-20T10:00:00.000Z', startedAt: null, finishedAt: null },
            { id: 'job-2', fileId: 2, event: 'modify', status: 'processing', position: 2, retries: 1, error: null, enqueuedAt: '2026-11-20T10:01:00.000Z', startedAt: '2026-11-20T10:02:00.000Z', finishedAt: null }
        ]);

        // Transaktion: begin + commit
        expect(fakeConn.beginTransaction).toHaveBeenCalledTimes(1);
        expect(fakeConn.commit).toHaveBeenCalledTimes(1);
        expect(fakeConn.release).toHaveBeenCalledTimes(1);

        // 2 Upserts + 1 DELETE
        expect(fakeConn.query).toHaveBeenCalledTimes(3);
        expect(fakeConn.query.mock.calls[0][0]).toContain('INSERT INTO file_queue');
        expect(fakeConn.query.mock.calls[1][0]).toContain('INSERT INTO file_queue');
        expect(fakeConn.query.mock.calls[2][0]).toContain('DELETE FROM file_queue WHERE id NOT IN');
        expect(fakeConn.query.mock.calls[2][1]).toEqual(['job-1', 'job-2']);
    });

    it('sync with empty list deletes all rows', async () => {
        const store = makeStore();
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 0 }]); // DELETE all

        await store.sync([]);

        expect(fakeConn.beginTransaction).toHaveBeenCalledTimes(1);
        expect(fakeConn.commit).toHaveBeenCalledTimes(1);
        expect(fakeConn.query).toHaveBeenCalledTimes(1);
        expect(fakeConn.query.mock.calls[0][0]).toContain('DELETE FROM file_queue');
        expect(fakeConn.query.mock.calls[0][0]).not.toContain('NOT IN');
    });
});
