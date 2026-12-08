import express from 'express';
import { ANALYSIS_DETAIL_LEVELS } from '../Services/VisionService.js';

/**
 * Images router: /api/images/* — Analyse-Liste (paginiert + sortiert),
 * Detail, Re-Analyse und Queue-Steuerung.
 *
 * Die Queue ist der DB-Zustand von `image_analyses` (Plan-Abschnitt 4.1):
 * - list/detail lesen über `ImageAnalysisStore` (listPage/findByHash),
 * - pause/resume delegieren an `ImageAnalysisService`,
 * - reanalyze/retry-errored setzen Zeilen über den Store zurück
 *   (`resetForReanalyze`); der Sweep-Timer dispatcht die pending-Zeilen.
 * - reanalyze akzeptiert optional `detail` (Detailgrad für den nächsten
 *   Vision-Call: 'standard'|'detailed'|'exhaustive'); der Wert wird pro Zeile
 *   persistiert und vom Worker beim Vision-Call ausgewertet.
 */
class ImagesRouter {
    /**
     * @param {object} params
     * @param {ImageAnalysisService} params.imageAnalysisService - Queue-Steuerung (pause/resume + Snapshot)
     * @param {ImageAnalysisStore} params.imageAnalysisStore - Analyse-State (listPage/findByHash/resetForReanalyze)
     * @param {ImageStore} params.imageStore - Pfad-Auflösung für reanalyze (`{path}` → Bild-Hashes)
     * @param {Logger} [params.logger] - Logger instance
     */
    constructor({ imageAnalysisService, imageAnalysisStore, imageStore, logger } = {}) {
        this.imageAnalysisService = imageAnalysisService;
        this.imageAnalysisStore = imageAnalysisStore;
        this.imageStore = imageStore;
        this.label = '[ImagesRouter]';
        this.logger = logger || { log: () => {}, error: () => {} };

        this.router = express.Router();

        this.define();
    }

    /**
     * Defines the /api/images routes.
     * Handler sind async: Express 5 leitet abgelehnte Promises an den Error-Handler weiter.
     * @returns {void}
     */
    define() {
        // Paginierte + sortierte Analyse-Liste (nur eine Seite) + optional UI-Filter.
        // Filter-Query-Parameter (alle optional):
        //   q        Stichwort (case-insensitive LIKE auf path/image_name/description)
        //   status   kommagetrennte, geordnete Status-Liste (Reihenfolge = Sortierung)
        //   isTable  'true'|'1' bzw. 'false'|'0'
        this.router.get('/api/images/list', async (req, res) => {
            const page = Number(req.query.page ?? 1);
            const pageSize = Number(req.query.pageSize ?? 20);
            const sort = String(req.query.sort ?? 'updatedAt');
            const dir = String(req.query.dir ?? 'desc');

            if (!Number.isInteger(page) || page < 1)
                return res.status(400).json({ error: 'page must be an integer >= 1', code: 'invalid_page' });
            if (![10, 20, 50, 100, 0].includes(pageSize))
                return res.status(400).json({ error: 'pageSize must be one of 10,20,50,100,0', code: 'invalid_page_size' });
            if (!['updatedAt', 'status', 'path', 'page', 'imageName'].includes(sort))
                return res.status(400).json({ error: 'invalid sort key', code: 'invalid_sort' });
            if (!['asc', 'desc'].includes(dir))
                return res.status(400).json({ error: 'dir must be asc or desc', code: 'invalid_dir' });

            // UI-Filter parsen (nur gesetzte Werte → leeres Objekt, wenn kein Filter).
            const filter = {};
            if (typeof req.query.q === 'string' && req.query.q.trim() !== '') filter.q = req.query.q.trim();
            if (typeof req.query.status === 'string' && req.query.status.trim() !== '') {
                const statuses = req.query.status.split(',').map((s) => s.trim()).filter((s) => s !== '');
                if (statuses.length === 0)
                    return res.status(400).json({ error: 'status must not be empty', code: 'invalid_filter' });
                filter.status = statuses;
            }
            if (req.query.isTable !== undefined && req.query.isTable !== '') {
                const value = String(req.query.isTable).toLowerCase();
                if (['true', '1'].includes(value)) {
                    filter.isTable = true;
                } else if (['false', '0'].includes(value)) {
                    filter.isTable = false;
                } else {
                    return res.status(400).json({ error: 'isTable must be true or false', code: 'invalid_filter' });
                }
            }

            const params = { page, pageSize, sort, dir };
            if (Object.keys(filter).length > 0) params.filter = filter;

            try {
                res.status(200).json(await this.imageAnalysisStore.listPage(params));
            } catch (err) {
                if (err.code === 'invalid_sort') {
                    res.status(400).json({ error: 'invalid sort key', code: 'invalid_sort' });
                    return;
                }
                throw err;
            }
        });

        // Vollständige Analyse (description, table_json, model, error, Zeitstempel).
        this.router.get('/api/images/detail', async (req, res) => {
            const hash = String(req.query.hash || '');
            if (!hash) return res.status(400).json({ error: 'query param "hash" required', code: 'missing_hash' });
            const analysis = await this.imageAnalysisStore.findByHash(hash);
            if (!analysis) return res.status(404).json({ error: 'Analysis not found', code: 'analysis_not_found' });
            res.status(200).json(analysis);
        });

        // Re-Analyse: { hash } einzeln oder { path } alle Bilder einer Datei —
        // Zeilen auf pending (retries=0, indexed_at=NULL, error=NULL).
        // Optional { detail }: Detailgrad für den nächsten Vision-Call
        // ('standard'|'detailed'|'exhaustive'); weggelassen → bisheriger Wert
        // der Zeile bleibt erhalten.
        this.router.post('/api/images/reanalyze', async (req, res) => {
            const hash = String(req.body?.hash || '');
            const path = String(req.body?.path || '');
            if (!hash && !path) {
                res.status(400).json({ error: 'body param "hash" or "path" required', code: 'missing_hash_or_path' });
                return;
            }
            const detail = req.body?.detail;
            if (detail !== undefined && detail !== null && !ANALYSIS_DETAIL_LEVELS.includes(String(detail))) {
                res.status(400).json({
                    error: `detail must be one of: ${ANALYSIS_DETAIL_LEVELS.join(', ')}`,
                    code: 'invalid_detail'
                });
                return;
            }
            let hashes;
            if (hash) {
                hashes = [hash];
            } else {
                const images = await this.imageStore.list(path);
                hashes = images.map((img) => img.hash);
            }
            const count = await this.imageAnalysisStore.resetForReanalyze(hashes, detail === null ? undefined : detail);
            res.status(200).json({ count, snapshot: await this.imageAnalysisService.getFreshSnapshot() });
        });

        // Pause: Dispatcher stoppt, laufende Worker laufen zu Ende (graceful).
        this.router.post('/api/images/queue/pause', async (req, res) => {
            this.imageAnalysisService.pause();
            res.status(200).json(await this.imageAnalysisService.getFreshSnapshot());
        });

        // Resume: Dispatcher läuft weiter.
        this.router.post('/api/images/queue/resume', async (req, res) => {
            this.imageAnalysisService.resume();
            res.status(200).json(await this.imageAnalysisService.getFreshSnapshot());
        });

        // Retry: alle error-Zeilen zurück auf pending.
        this.router.post('/api/images/queue/retry-errored', async (req, res) => {
            const { items } = await this.imageAnalysisStore.listPage({
                page: 1,
                pageSize: 0,
                sort: 'updatedAt',
                dir: 'desc',
                filter: { status: ['error'] }
            });
            const count = await this.imageAnalysisStore.resetForReanalyze(items.map((item) => item.hash));
            res.status(200).json({ count, snapshot: await this.imageAnalysisService.getFreshSnapshot() });
        });
    }
}

export { ImagesRouter };