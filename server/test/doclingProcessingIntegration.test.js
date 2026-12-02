import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenericContainer, Wait } from 'testcontainers';
import { Database } from '../src/Database.js';
import { FileStore } from '../src/Models/FileStore.js';
import { ImageStore } from '../src/Models/ImageStore.js';
import { QdrantService } from '../src/Services/QdrantService.js';
import { DoclingProcessor } from '../src/Services/File/DoclingProcessor.js';
import { sha256Hex } from '../src/Utils/hash.js';

/**
 * Integration-Tests für die Docling-Verarbeitungskette (Plan-Abschnitt 3.1).
 *
 * - `testcontainers` startet einen isolierten `mariadb:11`-Container (eigene Ports,
 *   eigenes Volume) + einen `qdrant/qdrant`-Container — die Dev-Umgebung NICHT berührt.
 * - Fake-docling-Server (lokaler node:http-Server, KEIN echter docling-serve / keine
 *   Modelle): POST `/v1/chunk/hybrid/file` antwortet mit 2 Chunks + 1 Bild (data-URI).
 * - Echte Komponenten: `Database` + `FileStore` + `ImageStore` + `QdrantService` +
 *   `DoclingProcessor` — Embeddings deterministisch (1 fester Vektor, kein Netzwerk).
 *
 * Abdeckung:
 *   1. create → done + Chunks in Qdrant + Bilder in file_images + Disk
 *   2. modify (force) → No-Orphan, nichts doppelt
 *   3. delete → Tombstone + Qdrant leer + Bilder weg
 *   4. skip bei zu großem File → skipped + chunkCount 0 + Cleanup (Qdrant/Bilder leer)
 */

// Docker-Daemon erreichbar? (CLI + Daemon). Synchron, damit describe.skipIf es
// bei der Test-Sammlung auswerten kann.
function dockerAvailable() {
    try {
        execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore', timeout: 10000 });
        return true;
    } catch {
        return false;
    }
}

const DOCKER_OK = dockerAvailable();

const silentLogger = { log: () => {}, error: () => {} };

/** 1x1-Pixel-PNG als Base64 (identisch zu doclingProcessor.test.js). */
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const COLLECTION = 'test-docling-integration';

let dbContainer;
let qdrantContainer;
let database;
let store;
let images;
let qdrant;
let processor;
let fakeServer;
let fakePort;
let storageDir;
let dataDir;
let mappedQdrantPort;

/** Gültiges Picture-Objekt (Data-URI, prov, captions, size). */
const fakePicture = {
    label: 'picture',
    prov: [{ page_no: 1, bbox: { l: 1, t: 1, r: 2, b: 2 } }],
    captions: ['Testbild'],
    image: {
        mimetype: 'image/png',
        size: { width: 200, height: 150 },
        uri: 'data:image/png;base64,' + PNG_B64
    }
};

/** Fake-docling-Handler: 2 Chunks + 1 Bild (data-URI). Kein echter docling-serve. */
function makeFakeDoclingHandler() {
    return (req, res) => {
        if (req.method === 'POST' && req.url?.startsWith('/v1/chunk/hybrid/file')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                chunks: [
                    { text: 'chunk-1', headings: ['H1'], page_numbers: [1], chunk_index: 0, captions: [] },
                    { text: 'chunk-2', headings: ['H2'], page_numbers: [2], chunk_index: 1, captions: [] }
                ],
                documents: [{ content: { json_content: { pictures: [fakePicture] } } }]
            }));
        } else {
            res.writeHead(404);
            res.end();
        }
    };
}

/** Anzahl der Points in der Collection (points_count via Client, sonst HTTP-Fallback). */
async function pointsCount() {
    const cols = await qdrant.listCollections();
    const col = cols.find((c) => c.name === COLLECTION);
    if (col && typeof col.points_count === 'number') return col.points_count;
    const res = await fetch(`http://127.0.0.1:${mappedQdrantPort}/collections/${COLLECTION}`);
    const body = await res.json();
    return body?.result?.points_count;
}

describe.skipIf(!DOCKER_OK)('Docling Processing Integration (echte MariaDB + Qdrant via testcontainers, Fake-docling)', () => {
    beforeAll(async () => {
        storageDir = mkdtempSync(join(tmpdir(), 'docling-int-storage-'));
        dataDir = mkdtempSync(join(tmpdir(), 'docling-int-data-'));

        // Fake-docling-Server (lokal, kein Modell-Download)
        fakeServer = http.createServer(makeFakeDoclingHandler());
        await new Promise((resolve, reject) => {
            fakeServer.once('error', reject);
            fakeServer.listen(0, '127.0.0.1', () => resolve());
        });
        fakePort = fakeServer.address().port;
        const fakeBaseUrl = `http://127.0.0.1:${fakePort}`;

        // MariaDB via testcontainers
        dbContainer = await new GenericContainer('mariadb:11')
            .withExposedPorts(3306)
            .withEnvironment({
                MARIADB_ROOT_PASSWORD: 'testroot',
                MARIADB_DATABASE: 'ragqdrant',
                MARIADB_USER: 'rag',
                MARIADB_PASSWORD: 'ragtest'
            })
            .withWaitStrategy(Wait.forListeningPorts())
            .withStartupTimeout(120000)
            .start();
        const dbPort = dbContainer.getMappedPort(3306);
        database = new Database({
            db: { host: '127.0.0.1', port: dbPort, user: 'rag', password: 'ragtest', database: 'ragqdrant', poolSize: 5, connectTimeoutMs: 5000 },
            logger: silentLogger
        });

        // Retry: Der DB-User kann kurz nach Port-Öffnung noch angelegt werden
        // (mariadb-Entrypoint). connect() ist idempotent (SELECT 1 + migrate).
        let connected = false;
        const t0 = Date.now();
        let lastErr;
        while (Date.now() - t0 < 60000) {
            try {
                await database.connect();
                connected = true;
                break;
            } catch (e) {
                lastErr = e;
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
        if (!connected) throw lastErr || new Error('database.connect() retry timeout');

        store = new FileStore({ db: database, logger: silentLogger });
        images = new ImageStore({ db: database, config: { dataDir }, logger: silentLogger });

        // Qdrant via testcontainers
        qdrantContainer = await new GenericContainer('qdrant/qdrant:latest')
            .withExposedPorts(6333)
            .withWaitStrategy(Wait.forListeningPorts())
            .withStartupTimeout(120000)
            .start();
        mappedQdrantPort = qdrantContainer.getMappedPort(6333);
        qdrant = new QdrantService({
            url: 'http://127.0.0.1',
            port: mappedQdrantPort,
            collection: COLLECTION,
            retryDelaySec: 1,
            maxRetries: 0,
            logger: silentLogger
        });

        // Qdrant-Readiness pollen (Listen-Port-Wait reicht nicht immer für die HTTP-API)
        let qdrantReady = false;
        let qdrantLastErr;
        const rq0 = Date.now();
        while (Date.now() - rq0 < 60000) {
            try {
                await qdrant.listCollections();
                qdrantReady = true;
                break;
            } catch (e) {
                qdrantLastErr = e;
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
        if (!qdrantReady) throw qdrantLastErr || new Error('Qdrant readiness timeout');

        // Echte DoclingProcessor-Kette (Embeddings deterministisch, kein Netzwerk)
        processor = new DoclingProcessor({
            config: {
                dataDir,
                storage: { root: storageDir, maxFileSizeMb: 1024 },
                docling: {
                    url: fakeBaseUrl,
                    timeoutSec: 10,
                    maxTokens: 512,
                    useMarkdownTables: true,
                    useMarkdownImages: false,
                    ocr: true,
                    extractImages: true,
                    imagesScale: 1.0,
                    minImageWidth: 100,
                    minImageHeight: 100,
                    maxImagesPerFile: 50,
                    batchSize: 150,
                    mergePeers: true
                }
            },
            store,
            embeddings: { embed: async () => [0.1, 0.2, 0.3, 0.4] },
            qdrant,
            images,
            logger: silentLogger
        });
    }, 180000);

    afterAll(async () => {
        try {
            if (fakeServer) {
                fakeServer.closeAllConnections?.();
                await new Promise((resolve) => fakeServer.close(() => resolve()));
            }
        } catch { /* ignore */ }
        try {
            if (qdrant) qdrant.stop();
        } catch { /* ignore */ }
        try {
            if (database) await database.close();
        } catch { /* ignore */ }
        try {
            if (qdrantContainer) await qdrantContainer.stop();
        } catch { /* ignore */ }
        try {
            if (dbContainer) await dbContainer.stop();
        } catch { /* ignore */ }
        for (const dir of [storageDir, dataDir]) {
            try {
                if (dir) rmSync(dir, { recursive: true, force: true });
            } catch { /* ignore */ }
        }
    }, 60000);

    it('create: done + Qdrant-Chunks + Bilder in file_images + Disk', { timeout: 120000 }, async () => {
        writeFileSync(join(storageDir, 'sample.pdf'), 'pdf-bytes');
        const result = await processor.process({ id: 'job-create', path: 'sample.pdf', event: 'create', status: 'processing' });
        expect(result.status).toBe('done');

        const entry = await store.get('sample.pdf');
        expect(entry.status).toBe('done');
        expect(entry.chunkCount).toBe(2);
        expect(entry.imageCount).toBe(1);

        const imgs = await images.list('sample.pdf');
        expect(imgs).toHaveLength(1);

        expect(await pointsCount()).toBe(2);

        expect(existsSync(join(dataDir, 'images', sha256Hex('sample.pdf'), 'image_1.png'))).toBe(true);
    });

    it('modify (force): No-Orphan — nichts doppelt', { timeout: 120000 }, async () => {
        const result = await processor.process({ id: 'job-modify', path: 'sample.pdf', event: 'modify', force: true, status: 'processing' });
        expect(result.status).toBe('done');

        const entry = await store.get('sample.pdf');
        expect(entry.status).toBe('done');
        expect(entry.chunkCount).toBe(2);
        expect(entry.imageCount).toBe(1);

        expect(await pointsCount()).toBe(2);
        expect(await images.list('sample.pdf')).toHaveLength(1);
    });

    it('delete: Tombstone + Qdrant leer + Bilder weg', { timeout: 120000 }, async () => {
        const result = await processor.process({ id: 'job-delete', path: 'sample.pdf', event: 'delete', status: 'processing' });
        expect(result.status).toBe('deleted');

        const entry = await store.get('sample.pdf');
        expect(entry.status).toBe('deleted');
        expect(entry.deletedAt).toBeTruthy();
        expect(entry.chunkCount).toBeNull();

        expect(await images.list('sample.pdf')).toHaveLength(0);
        expect(existsSync(join(dataDir, 'images', sha256Hex('sample.pdf')))).toBe(false);

        expect(await pointsCount()).toBe(0);
    });

    it('skip bei zu großem File: Cleanup (Qdrant leer + Bilder weg)', { timeout: 120000 }, async () => {
        // Eigener Processor mit kleinem Limit: die geteilte Config (maxFileSizeMb: 1024)
        // würde eine 1 MiB + 1 Byte große Datei nie skippen.
        const skipProcessor = new DoclingProcessor({
            config: {
                dataDir,
                storage: { root: storageDir, maxFileSizeMb: 1 },
                docling: {
                    url: `http://127.0.0.1:${fakePort}`,
                    timeoutSec: 10,
                    maxTokens: 512,
                    useMarkdownTables: true,
                    useMarkdownImages: false,
                    ocr: true,
                    extractImages: true,
                    imagesScale: 1.0,
                    minImageWidth: 100,
                    minImageHeight: 100,
                    maxImagesPerFile: 50,
                    batchSize: 150,
                    mergePeers: true
                }
            },
            store,
            embeddings: { embed: async () => [0.1, 0.2, 0.3, 0.4] },
            qdrant,
            images,
            logger: silentLogger
        });

        writeFileSync(join(storageDir, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
        const result = await skipProcessor.process({ id: 'job-big', path: 'big.bin', event: 'create', status: 'processing' });
        expect(result.status).toBe('skipped');

        const entry = await store.get('big.bin');
        expect(entry.status).toBe('skipped');
        expect(entry.chunkCount).toBe(0);
        expect(entry.imageCount).toBeNull();

        // big.bin wurde nie upserted — Qdrant unverändert (sample.pdf ist gelöscht)
        expect(await pointsCount()).toBe(0);
        expect(await images.list('big.bin')).toHaveLength(0);
    });
});
