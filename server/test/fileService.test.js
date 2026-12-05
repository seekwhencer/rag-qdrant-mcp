import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileService } from '../src/Services/FileService.js';
import { FileQueue } from '../src/Services/File/FileQueue.js';
import { DoclingProcessor } from '../src/Services/File/DoclingProcessor.js';
import { DummyProcessor } from '../src/Services/File/FileProcessor.js';
import { Config } from '../src/Config.js';

function makeRealConfig() {
    const dir = mkdtempSync(join(tmpdir(), 'fileservice-cfg-'));
    return new Config({ CONFIG_PATH: join(dir, 'config.json') });
}

function makeConfig(overrides = {}) {
    return {
        dataDir: '/tmp/data',
        storage: {
            enabled: true,
            root: '/tmp/storage',
            concurrency: 1,
            dummyDelaySec: 0,
            retryDelaySec: 5,
            maxRetries: 3,
            maxFileSizeMb: 1024,
            ignore: [],
            ...overrides
        }
    };
}

function makeMockDatabase() {
    const pool = {
        query: () => Promise.resolve([{ affectedRows: 0 }]),
        getConnection: () => Promise.resolve({
            beginTransaction: () => Promise.resolve(),
            query: () => Promise.resolve([{ affectedRows: 0 }]),
            commit: () => Promise.resolve(),
            rollback: () => Promise.resolve(),
            release: () => {}
        }),
        end: () => Promise.resolve()
    };
    return {
        pool,
        connect: () => Promise.resolve(),
        close: () => Promise.resolve()
    };
}

function makeMockStore(files = []) {
    return {
        list: () => Promise.resolve(files),
        countFiltered: () => Promise.resolve(files.length),
        listFiltered: () => Promise.resolve(files),
        upsert: () => Promise.resolve({}),
        ensureIds: (paths) => Promise.resolve(Object.fromEntries(paths.map((p, i) => [p, i + 1]))),
        countTombstones: () => Promise.resolve(0),
        listTombstonePaths: () => Promise.resolve([]),
        deleteTombstones: () => Promise.resolve(0)
    };
}

function makeMockQueueStore(jobs = []) {
    return {
        list: () => Promise.resolve(jobs),
        upsert: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        sync: () => Promise.resolve(),
        setPendingToPaused: () => Promise.resolve(0),
        setPausedToPending: () => Promise.resolve(0),
        setAllToAborted: () => Promise.resolve(0),
        setErrorToPending: () => Promise.resolve(0)
    };
}

function makeMockProcessor() {
    return { process: async () => ({ ok: true }) };
}

function makeMockWatcher() {
    return { start: () => {}, stop: () => Promise.resolve() };
}

function makeSpyWatcher() {
    const w = {
        started: 0,
        stopped: 0,
        start: () => { w.started++; },
        stop: () => { w.stopped++; return Promise.resolve(); }
    };
    return w;
}

/** Vollständige rowToEntry-Shape (für Diff-Tests). */
function makeEntry(path, overrides = {}) {
    return {
        path,
        hash: `hash-${path}`,
        size: 100,
        mtime: '2026-11-20T10:00:00.000Z',
        ctime: '2026-11-20T09:00:00.000Z',
        status: 'done',
        lastEvent: 'create',
        processedAt: '2026-11-20T10:00:05.000Z',
        startedAt: '2026-11-20T10:00:01.000Z',
        finishedAt: '2026-11-20T10:00:05.000Z',
        deletedAt: null,
        chunkCount: 3,
        processingDurationMs: 4000,
        imageCount: 1,
        updatedAt: '2026-11-20T10:00:05.000Z',
        ...overrides
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('FileService', () => {
    it('validiert die Config (storage-Gruppe erforderlich)', () => {
        expect(() => new FileService({})).toThrow(/config/);
        expect(() => new FileService({ config: {} })).toThrow(/config/);
    });

    it('buildet den Snapshot mit allen Feldern (slim: KEIN files[], stats.files via countFiltered)', async () => {
        const config = makeConfig();
        const store = makeMockStore([{ path: 'a.txt', status: 'done' }]);
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });
        service._storeConnected = true; // countFiltered wird nur bei verbundener DB aufgerufen

        const snap = await service.getSnapshot();
        expect(snap).toHaveProperty('ts');
        expect(snap.root).toBe('/tmp/storage');
        expect(snap.enabled).toBe(true);
        expect(snap.concurrency).toBe(1);
        expect(snap.dummyDelaySec).toBe(0);
        expect(snap.paused).toBe(false);
        expect(snap.stats).toEqual({
            pending: 0,
            processing: 0,
            done: 0,
            error: 0,
            cancelled: 0,
            files: 1,
            chunks: 0,
            images: 0,
            tombstones: 0
        });
        expect(Array.isArray(snap.queue)).toBe(true);
        // Slim-Snapshot: keine File-Liste mehr (Liste kommt per GET /api/files/list)
        expect(snap).not.toHaveProperty('files');
    });

    it('getFreshSnapshot: baut Snapshot immer neu aus der DB (nicht aus lastSnapshot)', async () => {
        const config = makeConfig();
        const store = {
            countFiltered: vi.fn().mockResolvedValue(1),
            listFiltered: vi.fn().mockResolvedValue([]),
            upsert: () => Promise.resolve({}),
            ensureIds: (paths) => Promise.resolve(Object.fromEntries(paths.map((p, i) => [p, i + 1])))
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });
        service._storeConnected = true;

        // Erster Snapshot (lastSnapshot noch null → buildSnapshot).
        const first = await service.getSnapshot();
        expect(first.stats.files).toBe(1);
        expect(store.countFiltered).toHaveBeenCalledTimes(1);

        // DB hat sich geändert (neue Datei) → getFreshSnapshot muss neu laden.
        store.countFiltered.mockResolvedValue(2);

        const snap = await service.getFreshSnapshot();
        expect(store.countFiltered).toHaveBeenCalledTimes(2);
        expect(snap.stats.files).toBe(2);
        expect(service.lastSnapshot.stats.files).toBe(2);
    });

    it('Snapshot: Whitelist wird an countFiltered durchgereicht (Filter ist SQL-seitig)', async () => {
        const config = makeConfig({ whitelist: ['**/*.md'] });
        const store = {
            countFiltered: vi.fn().mockResolvedValue(2),
            listFiltered: vi.fn().mockResolvedValue([]),
            upsert: () => Promise.resolve({})
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });
        service._storeConnected = true;

        const snap = await service.getSnapshot();
        expect(snap).not.toHaveProperty('files');
        expect(snap.stats.files).toBe(2);
        expect(store.countFiltered).toHaveBeenCalledTimes(1);
        expect(store.countFiltered).toHaveBeenCalledWith(['**/*.md']);
    });

    it('Snapshot: leere Whitelist → countFiltered mit leerem Array (kein Filter)', async () => {
        const config = makeConfig({ whitelist: [] });
        const store = {
            countFiltered: vi.fn().mockResolvedValue(2),
            listFiltered: vi.fn().mockResolvedValue([]),
            upsert: () => Promise.resolve({})
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });
        service._storeConnected = true;

        const snap = await service.getSnapshot();
        expect(snap.stats.files).toBe(2);
        expect(store.countFiltered).toHaveBeenCalledWith([]);
    });

    it('queue im Snapshot: aus der DB-Tabelle file_queue', async () => {
        const config = makeConfig();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        queue.pause();

        for (let i = 0; i < 250; i++) {
            queue.enqueue(`f${i}.txt`, 'create');
        }

        const store = makeMockStore();
        const queueJobs = Array.from({ length: 200 }, (_, i) => ({
            id: `id-${i}`,
            path: `f${249 - i}.txt`,
            event: 'create',
            status: 'pending',
            position: i + 1,
            retries: 0,
            error: null,
            enqueuedAt: new Date().toISOString(),
            startedAt: null,
            finishedAt: null
        }));
        const queueStore = makeMockQueueStore(queueJobs);
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, queueStore, processor, queue, watcher });
        service._storeConnected = true;

        const snap = await service.getSnapshot();
        expect(snap.queue).toHaveLength(200);
        // Position 1 zuerst
        expect(snap.queue[0].path).toBe('f249.txt');
        expect(snap.queue[199].path).toBe('f50.txt');
    });

    it('pause/resume/abort/removeJob delegiert an Queue + refresh', async () => {
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });

        const calls = [];
        const origPause = queue.pause.bind(queue);
        queue.pause = () => { calls.push('pause'); origPause(); };
        const origResume = queue.resume.bind(queue);
        queue.resume = () => { calls.push('resume'); origResume(); };
        const origAbort = queue.abort.bind(queue);
        queue.abort = () => { calls.push('abort'); origAbort(); };
        const origRemove = queue.remove.bind(queue);
        queue.remove = (id) => { calls.push(['remove', id]); return origRemove(id); };

        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.pause();
        await service.resume();
        await service.abort();
        await service.removeJob('job123');

        expect(calls).toEqual(['pause', 'resume', 'abort', ['remove', 'job123']]);
    });

    it('clearQueue: leert die Queue (pending-Jobs werden verworfen)', async () => {
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        queue.pause();
        queue.enqueue('a.txt', 'create');
        queue.enqueue('b.txt', 'create');

        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        const count = await service.clearQueue();
        expect(count).toBe(2);
        expect(queue.list()).toHaveLength(0);
    });

    it('deleteTombstones: räumt Bilder auf + löscht die files-Zeilen', async () => {
        const config = makeConfig();
        const deletedImages = [];
        const store = {
            ...makeMockStore(),
            listTombstonePaths: () => Promise.resolve(['a.txt', 'b.txt']),
            deleteTombstones: () => Promise.resolve(2)
        };
        const images = {
            deleteByFile: (p) => {
                deletedImages.push(p);
                return Promise.resolve();
            }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher, images });

        const count = await service.deleteTombstones();
        expect(count).toBe(2);
        expect(deletedImages).toEqual(['a.txt', 'b.txt']);
    });

    it('requeueFile: enqueue mit force=true + refresh', async () => {
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        queue.pause(); // Job bleibt pending (Mock-Processor würde sofort fertig werden)

        const enqueues = [];
        const origEnqueue = queue.enqueue.bind(queue);
        queue.enqueue = (path, event, options) => { enqueues.push([path, event, options]); return origEnqueue(path, event, options); };

        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        const job = await service.requeueFile('docs/a.pdf');
        expect(enqueues).toEqual([['docs/a.pdf', 'modify', { force: true }]]);
        expect(job).toBeTruthy();
        expect(job.path).toBe('docs/a.pdf');
        expect(job.force).toBe(true);
        expect(job.status).toBe('pending');
    });

    it('requeueFile: leerer Pfad → missing_path', async () => {
        const config = makeConfig();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            processor: makeMockProcessor(),
            queue: new FileQueue({ config, processor: makeMockProcessor() }),
            watcher: makeMockWatcher()
        });
        await expect(service.requeueFile('')).rejects.toMatchObject({ code: 'missing_path' });
        await expect(service.requeueFile('   ')).rejects.toMatchObject({ code: 'missing_path' });
    });

    it('requeueFile: Job läuft bereits → job_processing', async () => {
        const config = makeConfig();
        const processor = { process: () => new Promise(() => {}) }; // läuft ewig
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store: makeMockStore(), processor, queue, watcher });

        queue.enqueue('a.txt', 'create'); // startet sofort (concurrency=1)
        await expect(service.requeueFile('a.txt')).rejects.toMatchObject({ code: 'job_processing' });
    });

    it('Config-Change auf root → Watcher neu starten', async () => {
        const config = makeConfig({ root: '/tmp/storage1' });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });

        const watchers = [];
        const watcherFactory = (cfg) => {
            const w = makeSpyWatcher();
            w.root = cfg.storage.root;
            watchers.push(w);
            return w;
        };
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcherFactory });

        await service.start();
        expect(watchers).toHaveLength(1);
        expect(watchers[0].started).toBe(1);
        expect(service._watcherRoot).toBe('/tmp/storage1');

        // Root ändern.
        config.storage.root = '/tmp/storage2';
        await service.onConfigChange();

        // Neuer Watcher erstellt + gestartet, alter gestoppt.
        expect(watchers).toHaveLength(2);
        expect(watchers[0].stopped).toBe(1);
        expect(watchers[1].started).toBe(1);
        expect(watchers[1].root).toBe('/tmp/storage2');
        expect(service._watcherRoot).toBe('/tmp/storage2');
    });

    it('Config-Change auf dataDir → Store.setPath mit neuem Pfad', async () => {
        const config = makeConfig();
        const setPathCalls = [];
        const store = {
            list: () => Promise.resolve([]),
            upsert: () => Promise.resolve({}),
            setPath: (p) => { setPathCalls.push(p); }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });
        await service.start();

        config.dataDir = '/tmp/data2';
        await service.onConfigChange({ changed: ['dataDir'] });

        expect(setPathCalls).toEqual([join('/tmp/data2', 'files.json')]);
    });

    it('enabled=false → Watcher + Queue stoppen; enabled=true → starten', async () => {
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        let queueStopped = 0;
        const origStop = queue.stop.bind(queue);
        queue.stop = () => { queueStopped++; origStop(); };

        const watchers = [];
        const watcherFactory = (cfg) => {
            const w = makeSpyWatcher();
            watchers.push(w);
            return w;
        };
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcherFactory });

        await service.start();
        expect(watchers[0].started).toBe(1);

        // Deaktivieren.
        config.storage.enabled = false;
        await service.onConfigChange();
        expect(watchers[0].stopped).toBe(1);
        expect(queueStopped).toBe(1);

        // Aktivieren → Watcher läuft wieder (gleiche Instanz, Root unverändert).
        config.storage.enabled = true;
        await service.onConfigChange();
        expect(watchers[0].started).toBe(2);
        expect(watchers).toHaveLength(1);
    });

    it('Config-Event (updateSettings, root-Change) → Watcher neu starten', async () => {
        const config = makeRealConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });

        const watchers = [];
        const watcherFactory = (cfg) => {
            const w = makeSpyWatcher();
            w.root = cfg.storage.root;
            watchers.push(w);
            return w;
        };
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcherFactory });

        await service.start();
        expect(watchers).toHaveLength(1);
        expect(watchers[0].started).toBe(1);

        // Config-Change über updateSettings() → 'change'-Event → onConfigChange.
        const newRoot = join(tmpdir(), 'new-storage-root');
        const result = config.updateSettings({ storage: { root: newRoot } });
        expect(result.applied).toContain('storage');

        // Neuer Watcher erstellt + gestartet, alter gestoppt.
        expect(watchers).toHaveLength(2);
        expect(watchers[0].stopped).toBe(1);
        expect(watchers[1].started).toBe(1);
        expect(watchers[1].root).toBe(newRoot);
        expect(service._watcherRoot).toBe(newRoot);

        await service.stop();
    });

    it('Config-Event (updateSettings, enabled=false) → Watcher gestoppt', async () => {
        const config = makeRealConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        let queueStopped = 0;
        const origStop = queue.stop.bind(queue);
        queue.stop = () => { queueStopped++; origStop(); };

        const watchers = [];
        const watcherFactory = (cfg) => {
            const w = makeSpyWatcher();
            watchers.push(w);
            return w;
        };
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcherFactory });

        await service.start();
        expect(watchers[0].started).toBe(1);

        // Deaktivieren über updateSettings() → 'change'-Event → onConfigChange.
        config.updateSettings({ storage: { enabled: false } });

        expect(watchers[0].stopped).toBe(1);
        expect(service._watcherActive).toBe(false);
        expect(queueStopped).toBe(1);

        await service.stop();
    });

    it('stop() abonniert Config-Event nicht mehr', async () => {
        const config = makeRealConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeSpyWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        expect(service._configHandler).not.toBeNull();

        await service.stop();
        expect(service._configHandler).toBeNull();
        expect(config.listenerCount('change')).toBe(0);

        // Nach stop() reagiert der Service nicht mehr auf Config-Events.
        const startedBefore = watcher.started;
        const stoppedBefore = watcher.stopped;
        config.updateSettings({ storage: { root: '/tmp/irgendwo' } });
        expect(watcher.started).toBe(startedBefore);
        expect(watcher.stopped).toBe(stoppedBefore);
    });

    it('debounced Broadcast: mehrere Changes → ein Broadcast', async () => {
        vi.useFakeTimers();
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher, broadcastDebounceMs: 100 });

        const broadcasts = [];
        service.addListener((payload) => broadcasts.push(payload));

        // Mehrere refresh() innerhalb des Debounce-Fensters.
        await service.refresh();
        await service.refresh();
        await service.refresh();

        // Noch kein Broadcast (debounced).
        expect(broadcasts).toHaveLength(0);

        // Debounce-Fenster ablaufen lassen.
        await vi.advanceTimersByTimeAsync(100);

        // Genau ein Broadcast.
        expect(broadcasts).toHaveLength(1);
        const parsed = JSON.parse(broadcasts[0]);
        expect(parsed.type).toBe('update');
        expect(parsed.data).toHaveProperty('ts');
    });

    it('Processing-Events (start/done) in das Log-System', async () => {
        // startOnServerStart=true → Queue NICHT pausiert → Dispatcher startet den Job.
        const config = makeConfig({ startOnServerStart: true });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();

        const logs = [];
        const logger = {
            log: (label, ...args) => logs.push([label, ...args]),
            error: (label, ...args) => logs.push([label, ...args])
        };
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher, logger });

        await service.start();

        // Ein Job enqueue → start + done.
        queue.enqueue('a.txt', 'create');
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));

        const messages = logs.map((l) => l.slice(1).join(' '));
        expect(messages.some((m) => m.includes('Job start'))).toBe(true);
        expect(messages.some((m) => m.includes('Job done'))).toBe(true);
    });

    it('Job-Fehler → files-Zeile auf status error gesetzt (store.upsert)', async () => {
        // startOnServerStart=true → Queue NICHT pausiert → Dispatcher startet den Job.
        const config = makeConfig({ maxRetries: 0, retryDelaySec: 0, startOnServerStart: true });
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        const processor = { process: async () => { throw new Error('boom'); } };
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();

        queue.enqueue('a.txt', 'create');
        // maxRetries=0 → Job schlägt sofort fehl (kein Retry). Warten bis der
        // fire-and-forget store.upsert (status error) abgearbeitet ist.
        for (let i = 0; i < 5 && !upserts.some((u) => u.meta.status === 'error'); i++) {
            await new Promise((r) => setImmediate(r));
        }

        const errorUpsert = upserts.find((u) => u.meta.status === 'error');
        expect(errorUpsert).toBeDefined();
        expect(errorUpsert.path).toBe('a.txt');
    });

    it('onQueueChange(cancel) → files-Zeile auf pending (await, kein Poll)', async () => {
        const config = makeConfig();
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, queueStore: makeMockQueueStore(), processor, queue, watcher });
        service._storeConnected = true;

        const job = { id: 'job-1', path: 'a.txt', event: 'create', status: 'cancelled' };
        await service.onQueueChange('cancel', job);

        expect(upserts).toHaveLength(1);
        expect(upserts[0].path).toBe('a.txt');
        expect(upserts[0].meta.status).toBe('pending');
        expect(upserts[0].meta.lastEvent).toBe(job.event);
    });

    it('onQueueChange(cancelled) → files-Zeile auf pending (await, kein Poll)', async () => {
        const config = makeConfig();
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, queueStore: makeMockQueueStore(), processor, queue, watcher });
        service._storeConnected = true;

        const job = { id: 'job-1', path: 'a.txt', event: 'create', status: 'cancelled' };
        await service.onQueueChange('cancelled', job);

        expect(upserts).toHaveLength(1);
        expect(upserts[0].path).toBe('a.txt');
        expect(upserts[0].meta.status).toBe('pending');
        expect(upserts[0].meta.lastEvent).toBe(job.event);
    });

    it('onQueueChange(cancel) mit delete-Event → kein Upsert (Skip-Delete)', async () => {
        const config = makeConfig();
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, queueStore: makeMockQueueStore(), processor, queue, watcher });
        service._storeConnected = true;

        const job = { id: 'job-1', path: 'a.txt', event: 'delete', status: 'cancelled' };
        await service.onQueueChange('cancel', job);

        expect(upserts).toHaveLength(0);
    });

    it('onQueueChange(error) → files-Zeile auf error (await, kein Poll)', async () => {
        const config = makeConfig();
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, queueStore: makeMockQueueStore(), processor, queue, watcher });
        service._storeConnected = true;

        const job = { id: 'job-err-1', path: 'b.txt', event: 'create', status: 'error', finishedAt: '2026-12-01T10:00:00.000Z' };
        await service.onQueueChange('error', job);

        expect(upserts).toHaveLength(1);
        expect(upserts[0].path).toBe('b.txt');
        expect(upserts[0].meta.status).toBe('error');
        expect(upserts[0].meta.finishedAt).toBe('2026-12-01T10:00:00.000Z');
    });

    it('Job enqueue/start → files-Zeile auf status pending/processing gesetzt (store.upsert)', async () => {
        // startOnServerStart=true → Queue NICHT pausiert → Dispatcher startet den Job.
        const config = makeConfig({ maxRetries: 0, retryDelaySec: 0, startOnServerStart: true });
        const upserts = [];
        const store = {
            ...makeMockStore(),
            upsert: (path, meta) => { upserts.push({ path, meta }); return Promise.resolve({}); }
        };
        // Processor blockiert, bis wir ihn freigeben → Job bleibt in 'processing'.
        let releaseProcess;
        const processPromise = new Promise((resolve) => { releaseProcess = resolve; });
        const processor = { process: async () => { await processPromise; return { ok: true }; } };
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();

        queue.enqueue('a.txt', 'create');
        // Warten bis der fire-and-forget store.upsert (status processing) abgearbeitet ist.
        for (let i = 0; i < 10 && !upserts.some((u) => u.meta.status === 'processing'); i++) {
            await new Promise((r) => setImmediate(r));
        }

        const pendingUpsert = upserts.find((u) => u.meta.status === 'pending');
        expect(pendingUpsert).toBeDefined();
        expect(pendingUpsert.path).toBe('a.txt');
        expect(pendingUpsert.meta.lastEvent).toBe('create');
        expect(pendingUpsert.meta.startedAt).toBeNull();
        expect(pendingUpsert.meta.finishedAt).toBeNull();

        const processingUpsert = upserts.find((u) => u.meta.status === 'processing');
        expect(processingUpsert).toBeDefined();
        expect(processingUpsert.path).toBe('a.txt');
        expect(processingUpsert.meta.lastEvent).toBe('create');
        expect(processingUpsert.meta.startedAt).toBeTruthy();
        expect(processingUpsert.meta.finishedAt).toBeNull();

        // Processor freigeben (Test-Hang vermeiden).
        releaseProcess();
    });

    it('stop() räumt Timer + Listener auf', async () => {
        const config = makeConfig();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        await service.refresh();

        service.addListener(() => {});
        expect(service.listeners.size).toBe(1);

        await service.stop();
        expect(service.listeners.size).toBe(0);
        expect(service._broadcastTimer).toBeNull();
        expect(service._queueHandler).toBeNull();
    });

    it('start() startet den Watcher nur wenn enabled', async () => {
        const config = makeConfig({ enabled: false });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeSpyWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        expect(watcher.started).toBe(0);

        // enabled=true → Watcher startet.
        config.storage.enabled = true;
        await service.onConfigChange();
        expect(watcher.started).toBe(1);
    });

    it('start() pausiert die Queue, wenn startOnServerStart=false (Default)', async () => {
        const config = makeConfig({ startOnServerStart: false });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeSpyWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        // Queue ist pausiert (Dispatcher verarbeitet nichts).
        expect(queue.paused).toBe(true);
        // Watcher läuft trotzdem (Initial-Scan + neue Files landen in der Queue).
        expect(watcher.started).toBe(1);
    });

    it('start() lässt die Queue laufen, wenn startOnServerStart=true', async () => {
        const config = makeConfig({ startOnServerStart: true });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeSpyWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        // Queue ist NICHT pausiert (Dispatcher verarbeitet sofort).
        expect(queue.paused).toBe(false);
        // Watcher läuft.
        expect(watcher.started).toBe(1);
    });

    it('start() pausiert die Queue nicht, wenn enabled=false', async () => {
        const config = makeConfig({ enabled: false, startOnServerStart: false });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeSpyWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher });

        await service.start();
        // enabled=false → Watcher startet nicht, Queue bleibt unpausiert (kein Auto-Start).
        expect(watcher.started).toBe(0);
        expect(queue.paused).toBe(false);
    });
});

describe('FileService Processor-Auswahl (Schritt 4)', () => {
    function makeDoclingConfig(overrides = {}) {
        return {
            dataDir: '/tmp/data',
            storage: {
                enabled: true,
                root: '/tmp/storage',
                concurrency: 1,
                dummyDelaySec: 0,
                retryDelaySec: 5,
                maxRetries: 3,
                maxFileSizeMb: 1024,
                ignore: [],
                processor: 'docling',
                ...overrides
            },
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
    }

    function makeMockEmbeddings() {
        return { embed: async () => [0.1, 0.2] };
    }

    function makeMockQdrant() {
        return { upsertBatch: async () => {}, deleteBySource: async () => {} };
    }

    function makeLogger(logs) {
        return {
            log: (label, ...args) => logs.push([label, ...args]),
            error: (label, ...args) => logs.push([label, ...args])
        };
    }

    it('docling + URL → DoclingProcessor wird erzeugt', () => {
        const config = makeDoclingConfig();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            embeddings: makeMockEmbeddings(),
            qdrant: makeMockQdrant(),
            watcher: makeMockWatcher()
        });
        expect(service.processor).toBeInstanceOf(DoclingProcessor);
    });

    it('docling ohne URL → DummyProcessor-Fallback + Error-Log', () => {
        const config = makeDoclingConfig();
        config.docling.url = '';
        const logs = [];
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            embeddings: makeMockEmbeddings(),
            qdrant: makeMockQdrant(),
            watcher: makeMockWatcher(),
            logger: makeLogger(logs)
        });
        expect(service.processor).toBeInstanceOf(DummyProcessor);
        expect(logs.some((l) => l.slice(1).join(' ').includes('Fallback auf DummyProcessor'))).toBe(true);
    });

    it('docling + URL, aber embeddings/qdrant fehlen → DummyProcessor-Fallback + Error-Log', () => {
        const config = makeDoclingConfig();
        const logs = [];
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            watcher: makeMockWatcher(),
            logger: makeLogger(logs)
        });
        expect(service.processor).toBeInstanceOf(DummyProcessor);
        expect(logs.some((l) => l.slice(1).join(' ').includes('Fallback auf DummyProcessor'))).toBe(true);
    });

    it('dummy → DummyProcessor', () => {
        const config = makeDoclingConfig({ processor: 'dummy' });
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            embeddings: makeMockEmbeddings(),
            qdrant: makeMockQdrant(),
            watcher: makeMockWatcher()
        });
        expect(service.processor).toBeInstanceOf(DummyProcessor);
    });

    it('Config-Change docling → queue.processor wird neu erzeugt', async () => {
        const config = makeDoclingConfig();
        const queue = new FileQueue({ config, processor: makeMockProcessor() });
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            embeddings: makeMockEmbeddings(),
            qdrant: makeMockQdrant(),
            queue,
            watcher: makeMockWatcher()
        });

        const before = service.processor;
        expect(before).toBeInstanceOf(DoclingProcessor);

        config.docling.url = 'http://docling:5002';
        await service.onConfigChange({ changed: ['docling'] });

        expect(service.processor).not.toBe(before);
        expect(service.processor).toBeInstanceOf(DoclingProcessor);
        expect(queue.processor).toBe(service.processor);
    });
});

describe('FileService Bild-Delegation (Schritt 4)', () => {
    function makeImagesFake() {
        return {
            save: vi.fn(() => Promise.resolve()),
            list: vi.fn(() => Promise.resolve([{ hash: 'abc123', name: 'image_1.png' }])),
            resolveByHash: vi.fn(() => Promise.resolve({ absPath: '/tmp/data/images/a.pdf/image_1.png', mimeType: 'image/png' }))
        };
    }

    it('listImages() delegiert an images.list(path)', async () => {
        const config = makeConfig();
        const images = makeImagesFake();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            processor: makeMockProcessor(),
            watcher: makeMockWatcher(),
            images
        });

        const rows = await service.listImages('docs/a.pdf');
        expect(images.list).toHaveBeenCalledTimes(1);
        expect(images.list).toHaveBeenCalledWith('docs/a.pdf');
        expect(rows).toEqual([{ hash: 'abc123', name: 'image_1.png' }]);
    });

    it('resolveImageByHash() delegiert an images.resolveByHash(hash)', async () => {
        const config = makeConfig();
        const images = makeImagesFake();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            processor: makeMockProcessor(),
            watcher: makeMockWatcher(),
            images
        });

        const img = await service.resolveImageByHash('abc123');
        expect(images.resolveByHash).toHaveBeenCalledTimes(1);
        expect(images.resolveByHash).toHaveBeenCalledWith('abc123');
        expect(img).toEqual({ absPath: '/tmp/data/images/a.pdf/image_1.png', mimeType: 'image/png' });
    });

    it('ohne images: listImages() → [] und resolveImageByHash() → null (kein Throw)', async () => {
        const config = makeConfig();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            processor: makeMockProcessor(),
            watcher: makeMockWatcher()
        });

        await expect(service.listImages('docs/a.pdf')).resolves.toEqual([]);
        await expect(service.resolveImageByHash('abc123')).resolves.toBeNull();
    });

    it('createProcessor() reicht images an DoclingProcessor durch', () => {
        const config = {
            dataDir: '/tmp/data',
            storage: {
                enabled: true,
                root: '/tmp/storage',
                concurrency: 1,
                dummyDelaySec: 0,
                retryDelaySec: 5,
                maxRetries: 3,
                maxFileSizeMb: 1024,
                ignore: [],
                processor: 'docling'
            },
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
        const images = makeImagesFake();
        const service = new FileService({
            config,
            database: makeMockDatabase(),
            store: makeMockStore(),
            embeddings: { embed: async () => [0.1, 0.2] },
            qdrant: { upsertBatch: async () => {}, deleteBySource: async () => {} },
            watcher: makeMockWatcher(),
            images
        });

        expect(service.processor).toBeInstanceOf(DoclingProcessor);
        expect(service.processor.images).toBe(images);
    });
});

describe('FileService DB-Reconnect (Schritt 5)', () => {
    function makeReconnectConfig(dbOverrides = {}) {
        return {
            dataDir: '/tmp/data',
            storage: {
                enabled: false, // Watcher aus — Fokus auf Reconnect-Loop
                root: '/tmp/storage',
                concurrency: 1,
                dummyDelaySec: 0,
                retryDelaySec: 5,
                maxRetries: 3,
                maxFileSizeMb: 1024,
                ignore: []
            },
            db: {
                retryDelaySec: 10,
                maxRetries: 0,
                ...dbOverrides
            }
        };
    }

    function makeFailingDatabase({ failTimes = Infinity } = {}) {
        let connectCalls = 0;
        const pool = {
            query: () => Promise.resolve([{ affectedRows: 0 }]),
            getConnection: () => Promise.resolve({
                beginTransaction: () => Promise.resolve(),
                query: () => Promise.resolve([{ affectedRows: 0 }]),
                commit: () => Promise.resolve(),
                rollback: () => Promise.resolve(),
                release: () => {}
            }),
            end: () => Promise.resolve()
        };
        const database = {
            pool,
            connect: async () => {
                connectCalls += 1;
                if (connectCalls <= failTimes) throw new Error('ECONNREFUSED');
            },
            close: () => Promise.resolve()
        };
        return { database, calls: () => connectCalls };
    }

    it('connect() schlägt fehl → Retry nach db.retryDelaySec → Erfolg + refresh()', async () => {
        vi.useFakeTimers();
        const config = makeReconnectConfig();
        const files = [{ path: 'a.txt', status: 'done' }];
        const { database, calls } = makeFailingDatabase({ failTimes: 1 });
        const store = makeMockStore(files);
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database, store, processor, queue, watcher });

        // start() darf bei DB-Down NICHT werfen.
        await service.start();
        expect(calls()).toBe(1);
        expect(service._storeConnected).toBe(false);

        // Snapshot meldet store.connected = false (DB down).
        let snap = await service.getSnapshot();
        expect(snap.store.connected).toBe(false);

        // Retry nach db.retryDelaySec (10 s) → Erfolg.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(calls()).toBe(2);
        expect(service._storeConnected).toBe(true);
        expect(service._storeConsecutiveFailures).toBe(0);

        // refresh() nach erfolgreichem Reconnect → aktueller Stand im Snapshot.
        snap = await service.getSnapshot();
        expect(snap.store.connected).toBe(true);
        expect(snap).not.toHaveProperty('files');
        expect(snap.stats.files).toBe(files.length);

        await service.stop();
    });

    it('maxRetries erreicht → Reconnect gestoppt (gaveUp, kein weiterer Versuch)', async () => {
        vi.useFakeTimers();
        const config = makeReconnectConfig({ maxRetries: 2 });
        const { database, calls } = makeFailingDatabase();
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database, store, processor, queue, watcher });

        await service.start();
        expect(calls()).toBe(1);
        expect(service._storeGaveUp).toBe(false);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(calls()).toBe(2);
        expect(service._storeGaveUp).toBe(true);
        expect(service._storeNextAttemptAt).toBeNull();

        // Kein weiterer Versuch mehr.
        await vi.advanceTimersByTimeAsync(120_000);
        expect(calls()).toBe(2);

        await service.stop();
    });

    it('stop() beendet den Reconnect-Loop (kein hängender Timer, Pool geschlossen)', async () => {
        vi.useFakeTimers();
        const config = makeReconnectConfig();
        const { database, calls } = makeFailingDatabase();
        let closeCalls = 0;
        database.close = async () => { closeCalls += 1; };
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database, store, processor, queue, watcher });

        await service.start();
        expect(calls()).toBe(1);
        expect(service._storeReconnectTimer).not.toBeNull();

        await service.stop();
        expect(service._storeReconnectTimer).toBeNull();
        expect(service._storeNextAttemptAt).toBeNull();
        expect(closeCalls).toBe(1);

        // Kein Connect-Versuch mehr nach stop().
        await vi.advanceTimersByTimeAsync(120_000);
        expect(calls()).toBe(1);
    });

    it('stop() → start() → Reconnect-Loop läuft wieder (State-Reset)', async () => {
        vi.useFakeTimers();
        const config = makeReconnectConfig();
        const { database, calls } = makeFailingDatabase({ failTimes: 2 });
        const store = makeMockStore();
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database, store, processor, queue, watcher });

        await service.start();
        expect(calls()).toBe(1);
        await service.stop();

        // Neustart: Loop muss wieder laufen (nicht dauerhaft gestoppt).
        await service.start();
        expect(calls()).toBe(2);
        expect(service._storeConnected).toBe(false);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(calls()).toBe(3);
        expect(service._storeConnected).toBe(true);

        await service.stop();
    });

    it('Snapshot bleibt bei DB-Down verfügbar (connected=false, stats.files=0, kein files[])', async () => {
        const config = makeReconnectConfig();
        const pool = {
            query: () => Promise.resolve([{ affectedRows: 0 }]),
            getConnection: () => Promise.resolve({
                beginTransaction: () => Promise.resolve(),
                query: () => Promise.resolve([{ affectedRows: 0 }]),
                commit: () => Promise.resolve(),
                rollback: () => Promise.resolve(),
                release: () => {}
            }),
            end: () => Promise.resolve()
        };
        const database = {
            pool,
            connect: async () => { throw new Error('ECONNREFUSED'); },
            close: () => Promise.resolve()
        };
        const store = {
            countFiltered: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
            listFiltered: () => Promise.resolve([]),
            upsert: () => Promise.resolve({})
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database, store, processor, queue, watcher });

        await service.start();
        const snap = await service.getSnapshot();
        expect(snap.store.connected).toBe(false);
        expect(snap).not.toHaveProperty('files');
        expect(snap.stats.files).toBe(0);
        // DB nicht verbunden → kein Count-Versuch (Guard)
        expect(store.countFiltered).not.toHaveBeenCalled();

        await service.stop();
    });
});

describe('FileService Diff-Broadcast (Phase 2)', () => {
    function makeService({ config, store, extra = {} }) {
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        return new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher, ...extra });
    }

    it('_collectFileChanges: added/changed/removed korrekt (2 aufeinanderfolgende Listen)', async () => {
        const config = makeConfig();
        const a1 = makeEntry('a.txt');
        const b1 = makeEntry('b.txt');
        const a2 = makeEntry('a.txt', { size: 200, updatedAt: '2026-11-20T11:00:00.000Z' });
        const c2 = makeEntry('c.txt');
        const rounds = [[a1, b1], [a2, c2]];
        let i = 0;
        const store = {
            listFiltered: () => Promise.resolve(rounds[i++]),
            countFiltered: () => Promise.resolve(0),
            upsert: () => Promise.resolve({})
        };
        const service = makeService({ config, store });

        const first = await service._collectFileChanges();
        expect(first.added.map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
        expect(first.changed).toEqual([]);
        expect(first.removed).toEqual([]);

        const second = await service._collectFileChanges();
        expect(second.added.map((e) => e.path)).toEqual(['c.txt']);
        expect(second.changed.map((e) => e.path)).toEqual(['a.txt']);
        expect(second.removed).toEqual(['b.txt']);
    });

    it('_collectFileChanges: identische Liste → keine Changes', async () => {
        const config = makeConfig();
        const store = {
            listFiltered: () => Promise.resolve([makeEntry('a.txt')]),
            countFiltered: () => Promise.resolve(1),
            upsert: () => Promise.resolve({})
        };
        const service = makeService({ config, store });

        const first = await service._collectFileChanges();
        expect(first.added).toHaveLength(1);

        const second = await service._collectFileChanges();
        expect(second.added).toEqual([]);
        expect(second.changed).toEqual([]);
        expect(second.removed).toEqual([]);
    });

    it('_collectFileChanges: listFiltered bekommt die Whitelist aus der Config', async () => {
        const config = makeConfig({ whitelist: ['**/*.md'] });
        const store = {
            listFiltered: vi.fn().mockResolvedValue([]),
            countFiltered: () => Promise.resolve(0),
            upsert: () => Promise.resolve({})
        };
        const service = makeService({ config, store });

        await service._collectFileChanges();
        expect(store.listFiltered).toHaveBeenCalledTimes(1);
        expect(store.listFiltered).toHaveBeenCalledWith(['**/*.md']);
    });

    it('scheduleBroadcast: file → file:removed → update (Reihenfolge + Payloads)', async () => {
        vi.useFakeTimers();
        const config = makeConfig();
        const a = makeEntry('a.txt');
        const b = makeEntry('b.txt');
        const aChanged = makeEntry('a.txt', { status: 'error', updatedAt: '2026-11-20T12:00:00.000Z' });
        const c = makeEntry('c.txt');
        const rounds = [[a, b], [aChanged, c]];
        let i = 0;
        const store = {
            listFiltered: () => Promise.resolve(rounds[i++]),
            countFiltered: () => Promise.resolve(2),
            upsert: () => Promise.resolve({})
        };
        const service = makeService({ config, store, extra: { broadcastDebounceMs: 100 } });

        const payloads = [];
        service.addListener((p) => payloads.push(JSON.parse(p)));

        // Runde 1: a + b neu.
        await service.refresh();
        await vi.advanceTimersByTimeAsync(100);
        // Runde 2: a geändert, b entfernt, c neu.
        await service.refresh();
        await vi.advanceTimersByTimeAsync(100);

        expect(payloads.map((p) => p.type)).toEqual([
            'file', 'file', 'update',
            'file', 'file', 'file:removed', 'update'
        ]);
        // Runde 1: beide added als file-Events, dann slim update
        expect(payloads[0].data.path).toBe('a.txt');
        expect(payloads[1].data.path).toBe('b.txt');
        expect(payloads[2].data).toHaveProperty('ts');
        expect(payloads[2].data).not.toHaveProperty('files');
        // Runde 2: added (c) + changed (a) vor removed (b), dann update
        expect(payloads[3].data.path).toBe('c.txt');
        expect(payloads[4].data.path).toBe('a.txt');
        expect(payloads[4].data.status).toBe('error');
        expect(payloads[5].path).toBe('b.txt');
        expect(payloads[6].data).toHaveProperty('ts');
    });

    it('listPage() delegiert an store.listPage mit Whitelist aus der Config', async () => {
        const config = makeConfig({ whitelist: ['**/*.md'] });
        const result = { items: [], total: 0, page: 1, pageSize: 20, sort: 'mtime', dir: 'desc' };
        const store = {
            listPage: vi.fn().mockResolvedValue(result),
            countFiltered: () => Promise.resolve(0),
            listFiltered: () => Promise.resolve([]),
            upsert: () => Promise.resolve({})
        };
        const service = makeService({ config, store });

        const res = await service.listPage({ page: 2, pageSize: 50, sort: 'size', dir: 'asc' });
        expect(store.listPage).toHaveBeenCalledTimes(1);
        expect(store.listPage).toHaveBeenCalledWith({
            page: 2,
            pageSize: 50,
            sort: 'size',
            dir: 'asc',
            whitelist: ['**/*.md']
        });
        expect(res).toBe(result);
    });

    it('countFiltered schlägt fehl (DB verbunden) → stats.files=0, kein Crash, Error-Log', async () => {
        const config = makeConfig();
        const store = {
            countFiltered: async () => { throw new Error('ECONNREFUSED'); },
            listFiltered: () => Promise.resolve([]),
            upsert: () => Promise.resolve({})
        };
        const logs = [];
        const logger = {
            log: () => {},
            error: (label, ...args) => logs.push([label, ...args])
        };
        const processor = makeMockProcessor();
        const queue = new FileQueue({ config, processor });
        const watcher = makeMockWatcher();
        const service = new FileService({ config, database: makeMockDatabase(), store, processor, queue, watcher, logger });
        service._storeConnected = true;

        const snap = await service.buildSnapshot();
        expect(snap.stats.files).toBe(0);
        expect(logs.some((l) => l.slice(1).join(' ').includes('count failed'))).toBe(true);
    });
});
