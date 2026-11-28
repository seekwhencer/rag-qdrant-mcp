import { normalizeUrl } from '../Utils/url.js';
import { noopLogger } from '../Utils/logger.js';

/**
 * Base class for LLM-backed services (embeddings, chat).
 * Normalizes the shared endpoint config (api, url, model, host, key) and provides logging.
 */
class LlmService {
    /**
     * @param {object} [params] - Configuration parameters
     * @param {string} [params.api='ollama'] - API backend (ollama/openai)
     * @param {string} [params.url=''] - Server base URL
     * @param {string} [params.model=''] - Model name
     * @param {string} [params.host=''] - Host header override
     * @param {string} [params.key=''] - Bearer token for authenticated endpoints
     * @param {string} [params.label='[Llm]'] - Log label
     * @param {Logger} [params.logger] - Logger instance
     */
    constructor({ api = 'ollama', url = '', model = '', host = '', key = '', label = '[Llm]', logger } = {}) {
        this.config = {
            api: (api === 'openai') ? 'openai' : 'ollama',
            baseUrl: normalizeUrl(url),
            modelName: model,
            hostHeader: host,
            key: key || ''
        };
        this.label = label;
        this.logger = logger || noopLogger();
    }

    /**
     * Bearer-Auth-Header, wenn ein Key konfiguriert ist (z. B. Unsloth).
     * @returns {Record<string, string>}
     */
    _authHeaders() {
        return this.config.key ? { Authorization: `Bearer ${this.config.key}` } : {};
    }

    /**
     * Runtime-Konfiguration aktualisieren (z. B. nach einer Settings-Änderung).
     * @param {object} cfg - { api, url, model, host, key }
     */
    updateConfig(cfg = {}) {
        this.config = {
            api: (cfg.api === 'openai') ? 'openai' : 'ollama',
            baseUrl: normalizeUrl(cfg.url || ''),
            modelName: cfg.model || '',
            hostHeader: cfg.host || '',
            key: cfg.key || ''
        };
    }
}

export { LlmService };
