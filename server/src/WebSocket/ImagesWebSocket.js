import { WebSocketServer } from 'ws';

/**
 * WebSocket-Server für die Bild-Analyse, Endpunkt /images.
 *
 * Läuft im noServer-Modus (wie FilesWebSocket): das upgrade-Event wird
 * zentral im Router geroutet (Router.setupUpgradeRouting). So stört er
 * Vites HMR-WebSocket nicht.
 *
 * Protokoll (JSON):
 *   Server → Client:
 *     { type: 'snapshot', data: snapshot }        — einmalig auf Connect
 *     { type: 'update',   data: snapshot }        — bei jeder Änderung (debounced ~100 ms)
 *     { type: 'analysis', data: row }             — Single-Analyse-Upsert (Status-/Resultat-Wechsel)
 *     { type: 'analysis:removed', hash }          — Analyse-Zeile verschwunden (Stale-Claim / FK-CASCADE)
 *     { type: 'progress', hash, line, ts }        — Progress-Zeile pro Bild (optional; wird
 *                                                   derzeit NICHT emittiert — die Bild-Analyse
 *                                                   hat keine Progress-Zeilen-Quelle)
 *
 *   snapshot/update = slim Snapshot (ts, enabled, paused, concurrency,
 *   store, stats, queue) — KEINE Analyse-Liste (die kommt per REST:
 *   GET /api/images/list, paginiert + sortiert).
 */
class ImagesWebSocket {
    /**
     * @param {ImageAnalysisService} imageAnalysisService
     * @param {Logger} [logger]
     */
    constructor(imageAnalysisService, logger) {
        this.label = '[ImagesWebSocket]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.imageAnalysisService = imageAnalysisService;
        this.wss = new WebSocketServer({ noServer: true });
        this.wss.on('connection', (ws) => this.onConnection(ws));
        this.wss.on('error', (err) => this.logger.error(this.label, `wss error: ${err.message}`));
    }

    async onConnection(ws) {
        this.logger.log(this.label, `Client verbunden (${this.wss.clients.size} aktiv)`);

        // 1) Frischer Snapshot (async: DB-Roundtrip) — getFreshSnapshot() baut
        //    IMMER neu (pause()/resume() des Service sind synchron ohne refresh()).
        let snap;
        try {
            snap = await this.imageAnalysisService.getFreshSnapshot();
        } catch (err) {
            this.logger.error(this.label, `snapshot failed: ${err.message}`);
            ws.terminate();
            return;
        }
        ws.send(JSON.stringify({ type: 'snapshot', data: snap }));

        // 2) Auf Updates subscribe (update/analysis/analysis:removed vom Service).
        const unsubscribe = this.imageAnalysisService.addListener((payload) => {
            if (ws.readyState === ws.OPEN) ws.send(payload);
        });

        const cleanup = () => {
            unsubscribe();
            this.logger.log(this.label, `Client getrennt (${this.wss.clients.size} aktiv)`);
        };
        ws.on('close', cleanup);
        ws.on('error', cleanup);
    }

    /** Beendet alle verbundenen Clients und schließt den WebSocket-Server. */
    close() {
        for (const client of this.wss.clients) {
            client.terminate();
        }
        this.wss.close();
    }
}

export { ImagesWebSocket };