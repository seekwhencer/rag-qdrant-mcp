import express from 'express';

/**
 * Settings router that exposes the /api/settings endpoint (GET + PUT)
 * and the /api/mcp/preview endpoint (MCP-Client-Vorschau).
 */
class SettingsRouter {
    /**
     * @param {Config} config - Configuration object
     * @param {Logger} [logger] - Logger instance
     * @param {McpService} [mcpService] - MCP service (für /api/mcp/preview)
     */
    constructor(config, logger, mcpService) {
        this.config = config;
        this.mcpService = mcpService || null;
        this.label = '[SettingsRouter]';
        this.logger = logger || { log: () => {}, error: () => {} };

        this.router = express.Router();

        this.define();
    }

    /**
     * Defines the /api/settings routes.
     * @returns {void}
     */
    define() {
        this.router.get('/api/settings', (req, res) => {
            res.status(200).json(this.config.getSettings());
        });

        this.router.put('/api/settings', (req, res) => {
            try {
                const result = this.config.updateSettings(req.body || {});
                this.logger.log(this.label, 'Settings updated', result);
                res.status(200).json(result);
            } catch (err) {
                const status = err.status || 500;
                this.logger.error(this.label, 'Settings update failed:', err.message);
                res.status(status).json({ error: err.message, code: err.code || 'settings_error' });
            }
        });

        // Preview: welcher tools/list-Payload würde aktuell an die MCP-Clients
        // gehen? Body: { "tools": { [name]: { enabled, description } } } (Draft).
        // Ohne `tools` wird die aktuell konfigurierte Sicht gebaut.
        this.router.post('/api/mcp/preview', (req, res) => {
            if (!this.mcpService) {
                return res.status(503).json({ error: 'MCP service unavailable', code: 'preview_unavailable' });
            }
            try {
                const body = req.body || {};
                const tools = body.tools ?? null;
                if (tools !== null && (typeof tools !== 'object' || Array.isArray(tools))) {
                    return res.status(400).json({ error: 'tools must be an object', code: 'invalid_preview_body' });
                }
                res.status(200).json(this.mcpService.buildToolsPreview(tools));
            } catch (err) {
                this.logger.error(this.label, 'MCP preview failed:', err.message);
                res.status(500).json({ error: err.message, code: 'preview_error' });
            }
        });
    }
}

export { SettingsRouter };
