import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageAnalysisService } from '../src/Services/Image/ImageAnalysisService.js';
import { ImagesWebSocket } from '../src/WebSocket/ImagesWebSocket.js';

const HASH_A = 'a'.repeat(64);

const SILENT_LOGGER = { log: () => {}, error: () => {} };

function makeConfig() {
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
            analysisMultipleTables: false
        }
    };
}

/** In-Memory-Fake von ImageAnalysisStore (nur die Methoden, die der WS-Flow braucht). */
function makeAnalysisStore() {
    const rows = new Map();
    const iso = () => new Date().toISOString();
    return {
        rows,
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
}

function seedRow(store, hash, overrides = {}) {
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
        indexedAt: null,
        model: null,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...overrides
    });
}

function makeVision() {
    return {
        async describeStructured() {
            return JSON.stringify({ description: 'Ein Diagramm mit Daten', is_table: false });
        }
    };
}

/** Minimaler Mock eines WS-Clients (send/on/close/terminate wie `ws`). */
function makeMockWs() {
    const handlers = new Map();
    const client = {
        OPEN: 1,
        readyState: 1,
        messages: [],
        terminated: false,
        send(data) { client.messages.push(JSON.parse(data)); },
        on(event, cb) { handlers.set(event, cb); },
        emit(event) { handlers.get(event)?.(); },
        terminate() { client.readyState = 3; client.terminated = true; }
    };
    return client;
}

async function waitFor(predicate, timeoutMs = 2000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Bedingung nicht innerhalb des Timeouts erfüllt');
}

describe('ImagesWebSocket', () => {
    let imgDir;

    beforeEach(() => {
        imgDir = mkdtempSync(join(tmpdir(), 'images-ws-'));
    });

    afterEach(() => {
        rmSync(imgDir, { recursive: true, force: true });
    });

    function makeService(store) {
        return new ImageAnalysisService({
            config: makeConfig(),
            imageAnalysisStore: store,
            imageStore: {
                async resolveByHash(hash) {
                    return { absPath: join(imgDir, `${hash}.png`), mimeType: 'image/png', page: 1, caption: null };
                }
            },
            visionService: makeVision(),
            logger: SILENT_LOGGER,
            broadcastDebounceMs: 20
        });
    }

    function seedImage(hash) {
        writeFileSync(join(imgDir, `${hash}.png`), Buffer.alloc(16, 1));
    }

    it('send snapshot auf Connect (stats + queue)', async () => {
        const store = makeAnalysisStore();
        seedRow(store, HASH_A);
        const service = makeService(store);
        const ws = new ImagesWebSocket(service, SILENT_LOGGER);
        const client = makeMockWs();

        await ws.onConnection(client);

        expect(client.messages).toHaveLength(1);
        const msg = client.messages[0];
        expect(msg.type).toBe('snapshot');
        expect(msg.data).toMatchObject({
            enabled: true,
            paused: false,
            concurrency: 1,
            store: { connected: true },
            stats: { pending: 1, processing: 0, done: 0, error: 0 }
        });
        expect(msg.data.ts).toBeTruthy();
        expect(msg.data.queue).toHaveLength(1);
        expect(msg.data.queue[0]).toMatchObject({ hash: HASH_A, status: 'pending' });
    });

    it('Statuswechsel → analysis-Events + debounced update', async () => {
        const store = makeAnalysisStore();
        seedRow(store, HASH_A);
        seedImage(HASH_A);
        const service = makeService(store);
        const ws = new ImagesWebSocket(service, SILENT_LOGGER);
        const client = makeMockWs();
        await ws.onConnection(client);

        await service.dispatch();
        await waitFor(() => client.messages.some((m) => m.type === 'analysis' && m.data.status === 'done'));
        await waitFor(() => client.messages.some((m) => m.type === 'update' && m.data.stats.done === 1));

        const analysisMsgs = client.messages.filter((m) => m.type === 'analysis');
        expect(analysisMsgs.length).toBeGreaterThanOrEqual(2);
        expect(analysisMsgs[0].data).toMatchObject({ hash: HASH_A, status: 'processing' });
        expect(analysisMsgs[analysisMsgs.length - 1].data).toMatchObject({
            hash: HASH_A,
            status: 'done',
            description: 'Ein Diagramm mit Daten'
        });

        const updates = client.messages.filter((m) => m.type === 'update');
        const last = updates[updates.length - 1];
        expect(last.data.stats).toMatchObject({ pending: 0, processing: 0, done: 1 });
        expect(last.data.queue).toEqual([]);
    });

    it('Stale-Claim → analysis:removed', async () => {
        const store = makeAnalysisStore();
        seedRow(store, HASH_A);
        seedImage(HASH_A);
        // Simuliert FK-CASCADE: Zeile wird zwischen Claim und markDone gelöscht.
        store.markDone = async (hash) => {
            store.rows.delete(hash);
            return 0;
        };
        const service = makeService(store);
        const ws = new ImagesWebSocket(service, SILENT_LOGGER);
        const client = makeMockWs();
        await ws.onConnection(client);

        await service.dispatch();
        await waitFor(() => client.messages.some((m) => m.type === 'analysis:removed'));

        expect(client.messages.find((m) => m.type === 'analysis:removed').hash).toBe(HASH_A);
        expect(client.messages.filter((m) => m.type === 'analysis' && m.data.status === 'done')).toHaveLength(0);
    });

    it('unsubscribe auf close — keine Messages nach Trennung', async () => {
        const store = makeAnalysisStore();
        seedRow(store, HASH_A);
        const service = makeService(store);
        const ws = new ImagesWebSocket(service, SILENT_LOGGER);
        const client = makeMockWs();
        await ws.onConnection(client);
        expect(client.messages).toHaveLength(1);

        client.emit('close');
        service.pause();
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect(client.messages).toHaveLength(1);
    });

    it('Snapshot-Fehler → Verbindung wird beendet', async () => {
        const store = makeAnalysisStore();
        const service = makeService(store);
        service.getFreshSnapshot = async () => { throw new Error('db down'); };
        const ws = new ImagesWebSocket(service, SILENT_LOGGER);
        const client = makeMockWs();

        await ws.onConnection(client);

        expect(client.terminated).toBe(true);
        expect(client.messages).toHaveLength(0);
    });
});