import express from 'express';
import { createReadStream } from 'node:fs';

/**
 * Files router: /api/files (Snapshot) + /api/files/list (paginiert + sortiert) + Queue-Steuerung (pause/resume/abort/remove/clear) + Tombstones löschen.
 */
class FilesRouter {
    /**
     * @param {FileService} fileService
     * @param {Logger} [logger] - Logger instance
     */
    constructor(fileService, logger) {
        this.fileService = fileService;
        this.label = '[FilesRouter]';
        this.logger = logger || { log: () => {}, error: () => {} };

        this.router = express.Router();

        this.define();
    }

    /**
     * Defines the /api/files routes.
     * Handler sind async: Express 5 leitet abgelehnte Promises an den Error-Handler weiter.
     * @returns {void}
     */
    define() {
        // Liste der Bilder einer Datei.
        this.router.get('/api/files/images', async (req, res) => {
            const path = String(req.query.path || '');
            if (!path) return res.status(400).json({ error: 'query param "path" required', code: 'missing_path' });
            res.status(200).json({ path, images: await this.fileService.listImages(path) });
        });

        // Binär-Download eines Bildes (per Hash).
        this.router.get('/api/files/images/data', async (req, res) => {
            const hash = String(req.query.hash || '');
            if (!hash) return res.status(400).json({ error: 'query param "hash" required', code: 'missing_hash' });
            const img = await this.fileService.resolveImageByHash(hash);
            if (!img) return res.status(404).json({ error: 'Image not found', code: 'image_not_found' });
            res.setHeader('Content-Type', img.mimeType);
            res.setHeader('Content-Length', img.size);
            res.setHeader('Content-Disposition', `inline; filename="${img.name}"`);
            createReadStream(img.absPath).pipe(res);
        });

        // Snapshot (Files + Queue + Stats).
        this.router.get('/api/files', async (req, res) => {
            res.status(200).json(await this.fileService.getSnapshot());
        });

        // Paginierte + sortierte File-Liste (nur eine Seite) + optional UI-Filter.
        // Filter-Query-Parameter (alle optional):
        //   q             Stichwort (case-insensitive LIKE auf path)
        //   sizeMin/Max   Byte-Bereich
        //   durationMin/Max  Millisekunden-Bereich
        //   status        kommagetrennte, geordnete Status-Liste (Reihenfolge = Sortierung)
        //   lastEvent     exakter Wert; 'null' = last_event IS NULL
        this.router.get('/api/files/list', async (req, res) => {
            const page = Number(req.query.page ?? 1);
            const pageSize = Number(req.query.pageSize ?? 20);
            const sort = String(req.query.sort ?? 'mtime');
            const dir = String(req.query.dir ?? 'desc');

            if (!Number.isInteger(page) || page < 1)
                return res.status(400).json({ error: 'page must be an integer >= 1', code: 'invalid_page' });
            if (![10, 20, 50, 100, 0].includes(pageSize))
                return res.status(400).json({ error: 'pageSize must be one of 10,20,50,100,0', code: 'invalid_page_size' });
            if (!['path', 'size', 'chunkCount', 'duration', 'mtime', 'finishedAt', 'status', 'lastEvent'].includes(sort))
                return res.status(400).json({ error: 'invalid sort key', code: 'invalid_sort' });
            if (!['asc', 'desc'].includes(dir))
                return res.status(400).json({ error: 'dir must be asc or desc', code: 'invalid_dir' });

            // UI-Filter parsen (nur gesetzte Werte → leeres Objekt, wenn kein Filter).
            const filter = {};
            if (typeof req.query.q === 'string' && req.query.q.trim() !== '') filter.q = req.query.q.trim();
            for (const key of ['sizeMin', 'sizeMax', 'durationMin', 'durationMax']) {
                if (req.query[key] !== undefined && req.query[key] !== '') {
                    const n = Number(req.query[key]);
                    if (!Number.isFinite(n) || n < 0)
                        return res.status(400).json({ error: `${key} must be a number >= 0`, code: 'invalid_filter' });
                    filter[key] = n;
                }
            }
            if (typeof req.query.status === 'string' && req.query.status.trim() !== '') {
                const statuses = req.query.status.split(',').map((s) => s.trim()).filter((s) => s !== '');
                if (statuses.length === 0)
                    return res.status(400).json({ error: 'status must not be empty', code: 'invalid_filter' });
                filter.status = statuses;
            }
            if (typeof req.query.lastEvent === 'string' && req.query.lastEvent !== '') {
                filter.lastEvent = req.query.lastEvent;
            }

            const params = { page, pageSize, sort, dir };
            if (Object.keys(filter).length > 0) params.filter = filter;

            try {
                res.status(200).json(await this.fileService.listPage(params));
            } catch (err) {
                if (err.code === 'invalid_sort') {
                    res.status(400).json({ error: 'invalid sort key', code: 'invalid_sort' });
                    return;
                }
                throw err;
            }
        });

        // Detail einer Datei (On-Demand): Snapshot-Shape + createdAt.
        this.router.get('/api/files/detail', async (req, res) => {
            const path = String(req.query.path || '');
            if (!path) return res.status(400).json({ error: 'query param "path" required', code: 'missing_path' });
            try {
                res.status(200).json(await this.fileService.getFileDetail(path));
            } catch (err) {
                if (err.code === 'file_not_found') {
                    res.status(404).json({ error: err.message, code: 'file_not_found' });
                    return;
                }
                throw err;
            }
        });

        // Pause: Dispatcher stoppt, aktive Jobs laufen zu Ende (graceful).
        this.router.post('/api/files/queue/pause', async (req, res) => {
            await this.fileService.pause();
            res.status(200).json(await this.fileService.getSnapshot());
        });

        // Resume: Dispatcher läuft weiter.
        this.router.post('/api/files/queue/resume', async (req, res) => {
            await this.fileService.resume();
            res.status(200).json(await this.fileService.getSnapshot());
        });

        // Abort: alle pending → cancelled, aktive Jobs via AbortSignal.
        this.router.post('/api/files/queue/abort', async (req, res) => {
            await this.fileService.abort();
            res.status(200).json(await this.fileService.getSnapshot());
        });

        // Retry: alle error-Jobs zurück auf pending.
        this.router.post('/api/files/queue/retry-errored', async (req, res) => {
            const count = await this.fileService.retryErrored();
            res.status(200).json({ count, snapshot: await this.fileService.getSnapshot() });
        });

        // Queue leeren: alle Jobs außer den laufenden verwerfen.
        this.router.post('/api/files/queue/clear', async (req, res) => {
            const count = await this.fileService.clearQueue();
            res.status(200).json({ count, snapshot: await this.fileService.getSnapshot() });
        });

        // Requeue: Datei erneut in die Queue (force → neu verarbeiten, Qdrant-Daten vorher löschen).
        this.router.post('/api/files/requeue', async (req, res) => {
            const path = String(req.body?.path || '');
            if (!path) {
                res.status(400).json({ error: 'body param "path" required', code: 'missing_path' });
                return;
            }
            try {
                const job = await this.fileService.requeueFile(path);
                res.status(200).json({ job, snapshot: await this.fileService.getSnapshot() });
            } catch (err) {
                if (err.code === 'job_processing') {
                    res.status(409).json({ error: err.message, code: 'job_processing' });
                    return;
                }
                throw err;
            }
        });

        // Pending-Job entfernen (nur pending löschbar).
        this.router.delete('/api/files/queue/:jobId', async (req, res) => {
            const job = await this.fileService.removeJob(req.params.jobId);
            if (!job) {
                res.status(404).json({ error: 'Job not found or not pending', code: 'job_not_found' });
                return;
            }
            res.status(200).json({ job, snapshot: await this.fileService.getSnapshot() });
        });

        // Tombstones entfernen: files-Zeilen mit status 'deleted' löschen.
        this.router.delete('/api/files/tombstones', async (req, res) => {
            const count = await this.fileService.deleteTombstones();
            res.status(200).json({ count, snapshot: await this.fileService.getSnapshot() });
        });
    }
}

export { FilesRouter };
