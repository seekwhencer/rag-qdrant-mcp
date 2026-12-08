import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { Router } from './Router/index.js';
import { McpService } from './Services/McpService.js';
import { LogService } from './LogService.js';
import { ImageStore } from './Models/ImageStore.js';

/**
 * Main server class for the rag-qdrant-mcp service.
 * Starts the HTTP server, initializes MCP, and sets up error handlers.
 */
export class Server {
    /**
     * @param {object} config - Configuration object
     * @param {SearchService} search - Search service
     * @param {Database} database - zentrale Database-Instanz (Pool-Eigentümer)
     * @param {Logger} [logger] - Logger instance
     * @param {DoclingService} [docling] - Docling service
     * @param {{chat?: LlmStatusService, vision?: LlmStatusService}} [llmStatus] - Chat/Vision Status-Polling
     * @param {ImageAnalysisService} [imageAnalysisService] - Bild-Analyse-Queue (start/stop + Durchreichen an Router/FileService)
     * @param {FileStore} [fileStore] - FileStore (geteilt mit ImageAnalysisService; an Router/FileService durchgereicht)
     * @param {ImageStore} [imageStore] - ImageStore (von index.js erzeugt und geteilt; sonst hier erzeugt)
     * @param {ImageAnalysisStore} [imageAnalysisStore] - ImageAnalysisStore (von index.js erzeugt und geteilt; an McpService/Router durchgereicht)
     */
    constructor(config, search, database, logger, docling, llmStatus, imageAnalysisService = null, fileStore = null, imageStore = null, imageAnalysisStore = null) {
        this.config = config;
        this.search = search;
        this.database = database;
        this.docling = docling;
        this.llmStatus = llmStatus;
        this.label = '[Server]';
        this.logger = logger || { log: () => {}, error: () => {} };
        this.imageStore = imageStore || new ImageStore({ db: this.database, config: this.config, logger: this.logger });
        this.imageAnalysisService = imageAnalysisService;
        this.fileStore = fileStore;
        this.imageAnalysisStore = imageAnalysisStore;

        // Log-Buffer + Live-Stream: Logger pusht jede Zeile hier rein.
        this.logService = new LogService(this.logger);
        if (this.logger.setSink) this.logger.setSink(this.logService);

        // create
        this.app = express();
        this.httpServer = createHttpServer(this.app);

        // security headers on every response (covers all routes, 404 and 500 handlers)
        this.app.use((req, res, next) => {
            res.setHeader('X-Frame-Options', 'DENY');

            if (process.env.NODE_ENV === 'production') {
                res.setHeader("Content-Security-Policy", "default-src 'self'");
            }
            res.setHeader('X-Content-Type-Options', 'nosniff');
            next();
        });

        // MCP service
        this.mcpService = new McpService({ search: this.search, images: this.imageStore, imageAnalysisStore: this.imageAnalysisStore, logger: this.logger, config: this.config });
    }

    /**
     * Starts the HTTP server and initializes the MCP service.
     * Registers signal handlers for clean shutdown.
     * @returns {Promise<void>}
     */
    async start() {
        try {
            await this.mcpService.init();
            this.logger.log(this.label, '[MCP] Server initialized');
        } catch (error) {
            this.logger.error(this.label, '[MCP] Initialization failed, continuing without MCP:', error.message);
        }

        // append the routes
        this.router = new Router(this.config, this.search, this.httpServer, this.mcpService, this.logService, this.database, this.docling, this.llmStatus, this.imageStore, this.logger, this.imageAnalysisService, this.fileStore, this.imageAnalysisStore);
        await this.router.define();
        this.app.use(this.router.router);

        // 404
        this.app.use((req, res) => {
            res.status(404).json({ error: 'Not found', code: 'not_found' });
        });

        // 500
        this.app.use((error, req, res, next) => {
            this.logger.error(this.label, 'Unhandled error', { error: error.message });
            res.status(500).json({ error: 'Internal server error', code: 'internal_error' });
        });

        this.httpServer.listen(this.config.serverPort, () => {
            this.logger.log(this.label, `rag-qdrant-mcp running on port ${this.config.serverPort}`);
        });

        const shutdown = async () => {
            this.logger.log(this.label, 'Shutting down...');
            try {
                await this.mcpService.shutdown();
            } catch (e) {
                this.logger.error(this.label, '[MCP] Shutdown error:', e.message);
            }
            this.router?.logsWs?.close(); // WS-Clients terminate (sonst hängt httpServer.close())
            this.router?.dashboardWs?.close();
            this.router?.dashboardService?.stop();
            this.docling?.stop(); // Poll-Timer stoppen
            this.llmStatus?.chat?.stop(); // Chat-Status-Poll stoppen
            this.llmStatus?.vision?.stop(); // Vision-Status-Poll stoppen
            this.search?.qdrant?.stop(); // Reconnect-Loop stoppen
            this.router?.filesWs?.close();
            await this.imageAnalysisService?.stop(); // Worker abbrechen + Timer räumen (VOR DB-Close)
            await this.router?.fileService?.stop();
            this.router?.mcpSessions?.stop();
            this.logService.stop();      // Listener entfernen
            this.httpServer.close(() => process.exit(0));
            // Offene Verbindungen aktiv beenden, sonst wartet close() ewig:
            // - HTTP Keep-Alive → closeAllConnections()
            // - WebSocket (Vite HMR, /logs) → upgraded Sockets explizit destroyen
            this.httpServer.closeAllConnections();
            this.router?.closeUpgradedSockets?.();
        };
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);

        // something goes wrong ;)
        process.on('unhandledRejection', (reason) => {
            this.logger.error(this.label, 'Unhandled Rejection', { reason: reason?.message, ...reason });
        });
    }

}
