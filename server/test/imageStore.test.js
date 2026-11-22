import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
import { ImageStore } from '../src/Models/ImageStore.js';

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

let dataDir;

function makeStore() {
    const logger = { log: vi.fn(), error: vi.fn() };
    const database = new Database({ db: dbConfig, logger });
    return new ImageStore({ db: database, config: { dataDir }, logger });
}

describe('ImageStore', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        dataDir = mkdtempSync(join(tmpdir(), 'imagestore-test-'));
    });

    afterEach(() => {
        rmSync(dataDir, { recursive: true, force: true });
    });

    it('save writes images to disk + upserts DB rows; list returns mapped rows', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        const b64a = Buffer.from('PNG-A').toString('base64');
        const b64b = Buffer.from('JPG-B').toString('base64');
        const images = [
            { name: 'image_1.png', mimeType: 'image/png', data: b64a, page: 1, caption: 'Erste', width: 100, height: 50 },
            { name: 'image_2.jpg', mimeType: 'image/jpeg', data: b64b, page: 2, caption: null, width: 200, height: 100 }
        ];

        fakePool.query.mockResolvedValueOnce([{ affectedRows: 0 }]); // DELETE (Orphan-Schutz)
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE files
            .mockResolvedValueOnce([[{ id: 42 }]])       // SELECT id FROM files
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // Upsert Bild 1
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // Upsert Bild 2

        await store.save(filePath, images);

        // Disk: Dateien existieren mit korrektem (Base64-dekodiertem) Inhalt.
        // Ordner = `files.hash` (SHA-256 des Pfads), nicht der Dateipfad.
        const imgDir = ImageStore.fileHashOf(filePath);
        const p1 = join(dataDir, 'images', imgDir, 'image_1.png');
        const p2 = join(dataDir, 'images', imgDir, 'image_2.jpg');
        expect(existsSync(p1)).toBe(true);
        expect(readFileSync(p1).toString()).toBe('PNG-A');
        expect(readFileSync(p2).toString()).toBe('JPG-B');

        // DB: DELETE zuerst (Orphan-Schutz, per JOIN mit files)
        expect(fakePool.query.mock.calls[0][0]).toContain('DELETE fi');
        expect(fakePool.query.mock.calls[0][0]).toContain('JOIN files f ON f.id = fi.file_id');
        expect(fakePool.query.mock.calls[0][0]).toContain('WHERE f.path = ?');
        expect(fakePool.query.mock.calls[0][1]).toEqual([filePath]);

        // file_id-Auflösung: INSERT IGNORE files + SELECT id (vor den Upserts)
        const [sqlEnsure, paramsEnsure] = fakeConn.query.mock.calls[0];
        expect(sqlEnsure).toContain('INSERT IGNORE INTO files (path, status)');
        expect(paramsEnsure).toEqual([filePath, 'pending']);
        expect(fakeConn.query.mock.calls[1][0]).toContain('SELECT id FROM files WHERE path = ?');

        // Upsert-Parameter: hash, file_id, image_name, mime, size, width, height, page, caption
        const [sql1, params1] = fakeConn.query.mock.calls[2];
        expect(sql1).toContain('INSERT INTO file_images');
        expect(sql1).toContain('ON DUPLICATE KEY UPDATE');
        expect(params1).toEqual([
            ImageStore.hashOf(filePath, 'image_1.png'),
            42, 'image_1.png', 'image/png',
            Buffer.from(b64a, 'base64').length,
            100, 50, 1, 'Erste'
        ]);
        const [, params2] = fakeConn.query.mock.calls[3];
        expect(params2).toEqual([
            ImageStore.hashOf(filePath, 'image_2.jpg'),
            42, 'image_2.jpg', 'image/jpeg',
            Buffer.from(b64b, 'base64').length,
            200, 100, 2, null
        ]);

        // Transaktion: begin + commit + release
        expect(fakeConn.beginTransaction).toHaveBeenCalledTimes(1);
        expect(fakeConn.commit).toHaveBeenCalledTimes(1);
        expect(fakeConn.release).toHaveBeenCalledTimes(1);

        // list() → gemappte Zeilen (snake_case → camelCase), Pfad per JOIN aus files
        const row1 = { hash: ImageStore.hashOf(filePath, 'image_1.png'), file_id: 42, image_name: 'image_1.png', mime_type: 'image/png', size_bytes: 5, width: 100, height: 50, page: 1, caption: 'Erste' };
        const row2 = { hash: ImageStore.hashOf(filePath, 'image_2.jpg'), file_id: 42, image_name: 'image_2.jpg', mime_type: 'image/jpeg', size_bytes: 5, width: 200, height: 100, page: 2, caption: null };
        fakePool.query.mockResolvedValueOnce([[row1, row2]]);
        const rows = await store.list(filePath);
        expect(rows).toEqual([
            { hash: row1.hash, name: 'image_1.png', mimeType: 'image/png', sizeBytes: 5, width: 100, height: 50, page: 1, caption: 'Erste' },
            { hash: row2.hash, name: 'image_2.jpg', mimeType: 'image/jpeg', sizeBytes: 5, width: 200, height: 100, page: 2, caption: null }
        ]);
        expect(fakePool.query.mock.calls[1][0]).toContain('JOIN files f ON f.id = fi.file_id');
        expect(fakePool.query.mock.calls[1][0]).toContain('WHERE f.path = ?');
    });

    it('save is idempotent (delete-first + upsert per save, no error path)', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        const images = [
            { name: 'image_1.png', mimeType: 'image/png', data: Buffer.from('X').toString('base64'), page: 1, caption: null, width: 10, height: 10 }
        ];

        for (let i = 0; i < 2; i++) {
            fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]); // DELETE
            fakeConn.query
                .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE files
                .mockResolvedValueOnce([[{ id: 42 }]])       // SELECT id FROM files
                .mockResolvedValueOnce([{ affectedRows: 1 }]); // Upsert
            await store.save(filePath, images);
        }

        // Pro Save: genau 1 DELETE + 1 INSERT (Upsert) — keine Duplikate
        const deleteCalls = fakePool.query.mock.calls.filter(([sql]) => sql.includes('DELETE fi'));
        expect(deleteCalls).toHaveLength(2);
        const insertCalls = fakeConn.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO file_images'));
        expect(insertCalls).toHaveLength(2);
        expect(fakeConn.rollback).not.toHaveBeenCalled();
        expect(fakeConn.commit).toHaveBeenCalledTimes(2);
    });

    it('save removes orphaned images (old file gone from disk, DELETE issued)', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        const dir = join(dataDir, 'images', ImageStore.fileHashOf(filePath));

        // Run 1: 2 Bilder
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 0 }]);
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE files
            .mockResolvedValueOnce([[{ id: 42 }]])       // SELECT id FROM files
            .mockResolvedValueOnce([{ affectedRows: 1 }])
            .mockResolvedValueOnce([{ affectedRows: 1 }]);
        await store.save(filePath, [
            { name: 'image_1.png', mimeType: 'image/png', data: Buffer.from('A').toString('base64'), page: 1, caption: null, width: 10, height: 10 },
            { name: 'image_2.png', mimeType: 'image/png', data: Buffer.from('B').toString('base64'), page: 1, caption: null, width: 10, height: 10 }
        ]);
        expect(existsSync(join(dir, 'image_2.png'))).toBe(true);

        // Run 2: nur 1 Bild → image_2 ist Orphan
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 1 }]); // DELETE (Orphan-Schutz)
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE files
            .mockResolvedValueOnce([[{ id: 42 }]])       // SELECT id FROM files
            .mockResolvedValueOnce([{ affectedRows: 1 }]);
        await store.save(filePath, [
            { name: 'image_1.png', mimeType: 'image/png', data: Buffer.from('A2').toString('base64'), page: 1, caption: null, width: 10, height: 10 }
        ]);

        // Orphan von der Disk weg, neues Bild vorhanden
        expect(existsSync(join(dir, 'image_2.png'))).toBe(false);
        expect(existsSync(join(dir, 'image_1.png'))).toBe(true);
        // DELETE wurde für den Dateipfad ausgegeben
        const deleteCall = fakePool.query.mock.calls.find(([sql]) => sql.includes('DELETE fi'));
        expect(deleteCall[1]).toEqual([filePath]);
    });

    it('getByHash/resolveByHash return mapped row / resolved path for a known hash', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        const name = 'image_1.png';
        const hash = ImageStore.hashOf(filePath, name);
        const row = {
            hash, file_id: 42, image_name: name, mime_type: 'image/png',
            size_bytes: 1234, width: 100, height: 50, page: 3, caption: 'Test'
        };

        fakePool.query.mockResolvedValueOnce([[row]]);
        const img = await store.getByHash(hash);
        expect(img).toEqual({
            hash, name, mimeType: 'image/png', sizeBytes: 1234, width: 100, height: 50, page: 3, caption: 'Test'
        });

        // resolveByHash: JOIN mit files liefert den Hash (Alias `file_hash`)
        fakePool.query.mockResolvedValueOnce([[{ ...row, file_hash: ImageStore.fileHashOf(filePath) }]]);
        const resolved = await store.resolveByHash(hash);
        expect(resolved).toEqual({
            absPath: join(dataDir, 'images', ImageStore.fileHashOf(filePath), name),
            name, mimeType: 'image/png', size: 1234, width: 100, height: 50, page: 3, caption: 'Test'
        });
        expect(fakePool.query.mock.calls[1][0]).toContain('JOIN files f ON f.id = fi.file_id');
        expect(fakePool.query.mock.calls[1][0]).toContain('f.hash AS file_hash');
    });

    it('getByHash/resolveByHash return null for an unknown hash (empty SELECT)', async () => {
        const store = makeStore();
        fakePool.query.mockResolvedValueOnce([[]]);
        expect(await store.getByHash('unknown-hash')).toBeNull();
        fakePool.query.mockResolvedValueOnce([[]]);
        expect(await store.resolveByHash('unknown-hash')).toBeNull();
    });

    it('hashOf is deterministic and separator-sensitive (64 hex chars)', () => {
        const h1 = ImageStore.hashOf('a', 'bc');
        const h2 = ImageStore.hashOf('a', 'bc');
        expect(h1).toBe(h2);
        expect(h1).not.toBe(ImageStore.hashOf('ab', 'c'));
        expect(h1).toMatch(/^[0-9a-f]{64}$/);
    });

    it('fileHashOf is deterministic SHA-256 of the path (64 hex chars, ≠ hashOf)', () => {
        const h1 = ImageStore.fileHashOf('docs/report.pdf');
        const h2 = ImageStore.fileHashOf('docs/report.pdf');
        expect(h1).toBe(h2);
        expect(h1).toMatch(/^[0-9a-f]{64}$/);
        // fileHashOf = SHA-256(path) — NICHT SHA-256(path + '/' + name)
        expect(h1).not.toBe(ImageStore.hashOf('docs/report.pdf', 'image_1.png'));
        expect(h1).not.toBe(ImageStore.fileHashOf('docs/report2.pdf'));
    });

    it('resolveByHash rejects a forged file_hash (path traversal guard)', async () => {
        const store = makeStore();
        const row = {
            hash: 'f'.repeat(64),
            file_hash: '../../etc',
            image_name: 'passwd',
            mime_type: 'text/plain',
            size_bytes: 1, width: null, height: null, page: null, caption: null
        };
        fakePool.query.mockResolvedValueOnce([[row]]);
        expect(await store.resolveByHash(row.hash)).toBeNull();
    });

    it('deleteByFile removes DB rows + disk directory', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        const dir = join(dataDir, 'images', ImageStore.fileHashOf(filePath));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'image_1.png'), 'x');
        expect(existsSync(dir)).toBe(true);

        fakePool.query.mockResolvedValueOnce([{ affectedRows: 2 }]);
        await store.deleteByFile(filePath);

        expect(fakePool.query.mock.calls[0][0]).toContain('DELETE fi');
        expect(fakePool.query.mock.calls[0][0]).toContain('FROM file_images fi');
        expect(fakePool.query.mock.calls[0][0]).toContain('JOIN files f ON f.id = fi.file_id');
        expect(fakePool.query.mock.calls[0][0]).toContain('WHERE f.path = ?');
        expect(fakePool.query.mock.calls[0][1]).toEqual([filePath]);
        expect(existsSync(dir)).toBe(false);
    });

    it('save rejects when the DB commit fails (rollback + rethrow)', async () => {
        const store = makeStore();
        const filePath = 'docs/report.pdf';
        fakePool.query.mockResolvedValueOnce([{ affectedRows: 0 }]); // DELETE ok
        fakeConn.query
            .mockResolvedValueOnce([{ affectedRows: 1 }]) // INSERT IGNORE files ok
            .mockResolvedValueOnce([[{ id: 42 }]])       // SELECT id ok
            .mockResolvedValueOnce([{ affectedRows: 1 }]); // Upsert ok
        fakeConn.commit.mockRejectedValueOnce(new Error('db down'));

        await expect(store.save(filePath, [
            { name: 'image_1.png', mimeType: 'image/png', data: Buffer.from('A').toString('base64'), page: 1, caption: null, width: 10, height: 10 }
        ])).rejects.toThrow('db down');

        expect(fakeConn.rollback).toHaveBeenCalledTimes(1);
        expect(fakeConn.release).toHaveBeenCalledTimes(1);
    });
});
