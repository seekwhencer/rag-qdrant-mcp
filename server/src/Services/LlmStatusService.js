import axios from 'axios';
import { EventEmitter } from 'node:events';
import { normalizeUrl } from '../Utils/url.js';
import { noopLogger } from '../Utils/logger.js';

/** Timeout pro Status-Request (ms). */
const REQUEST_TIMEOUT_MS = 5000;

/**
 * Status-Endpunkt des jeweiligen Backends:
 *   - openai: {base}/models  (OpenAI-kompatibel, z. B. Unsloth oder llama.cpp)
 *   - ollama: {base}/api/tags (Ollama-nativ, modelliert wie /v1/models)
 */
function modelsPath(api) {
    return api === 'openai' ? '/models' : '/api/tags';
}

/** Extrahiert die Modell-Namen aus der /models-Response. */
function extractModels(api, data) {
    if (!data) return [];
    if (api === 'openai') {
        return Array.isArray(data.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
    }
    if (Array.isArray(data.models)) return data.models.map((m) => m?.name || m?.model).filter(Boolean);
    return [];
}

/** Slack-Toleranter Match: Modell "llama3.1" trifft "llama3.1:latest". */
function modelMatches(loaded, model) {
    if (!model) return false;
    const norm = (s) => String(s || '').split(':')[0];
    return loaded === model || norm(loaded) === norm(model);
}

/**
 * Status-Polling für LLM-Endpunkte (Chat / Vision).
 *
 * Pollt periodisch den /models-Endpunkt des konfigurierten Backends, aggregiert
 * das Ergebnis in `this.status` und feuert ein `status`-Event, damit das
 * Dashboard (DashboardService) live per WebSocket aktualisiert wird.
 *
 * Konfiguration (env > config.json > Default, siehe Config.js):
 *   - {GROUP_UPPER}_URL                        — Basis-URL (leer = Polling deaktiviert)
 *   - {GROUP_UPPER}_API                        — openai | ollama
 *   - {GROUP_UPPER}_MODEL                      — Modellname (für modelFound-Check)
 *   - {GROUP_UPPER}_KEY                        — Bearer-Key (optional)
 *   - {GROUP_UPPER}_STATUS_POLL_INTERVAL_SEC   — Poll-Intervall in Sekunden
 *
 * Erbt von EventEmitter: `status`-Event mit dem aggregierten Status-Objekt.
 */
class LlmStatusService extends EventEmitter {
    /**
     * @param {object} [params] - Configuration parameters
     * @param {Config} [params.config] - Config-Instanz (chat/vision-Gruppe + change-Events)
     * @param {string} [params.group='chat'] - 'chat' | 'vision'
     * @param {Logger} [params.logger] - Logger instance
     */
    constructor({ config, group = 'chat', logger } = {}) {
        super();
        this.group = group === 'vision' ? 'vision' : 'chat';
        this.label = `[${this.group === 'vision' ? 'Vision' : 'Chat'}Status]`;
        this.logger = logger || noopLogger();
        this.config = config || null;
        this.timer = null;
        this._polling = false;
        this._onConfigChange = null;
        this.status = this.emptyStatus();
    }

    /** Status-Objekt ohne Konfiguration (keine URL → kein Polling). */
    emptyStatus() {
        return {
            configured: false,
            url: '',
            api: '',
            model: '',
            reachable: false,
            modelFound: null,
            checkedAt: null,
            pollIntervalSec: null,
            endpoints: {}
        };
    }

    /** Aktuelle Konfiguration der Gruppe (leeres Objekt, wenn keine Config injiziert ist). */
    get llmConfig() {
        return this.config?.[this.group] || {};
    }

    /**
     * Startet das Polling:
     *   1) Config-Changes abonnieren (Gruppe → Polling neu starten)
     *   2) sofort ersten Poll + Intervall-Timer
     */
    start() {
        if (this.config && typeof this.config.on === 'function' && !this._onConfigChange) {
            this._onConfigChange = ({ changed }) => {
                if (Array.isArray(changed) && changed.includes(this.group)) {
                    this.logger.log(this.label, `${this.group}-Config geändert → Polling neu starten`);
                    this.restart();
                }
            };
            this.config.on('change', this._onConfigChange);
        }
        this.restart();
    }

    /** Stoppt Timer + Config-Listener. */
    stop() {
        this.stopTimer();
        if (this.config && typeof this.config.off === 'function' && this._onConfigChange) {
            this.config.off('change', this._onConfigChange);
            this._onConfigChange = null;
        }
    }

    /** Timer stoppen (idempotent). */
    stopTimer() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Polling (neu) starten: Timer zurücksetzen, ersten Poll ausführen.
     * Ohne konfigurierte URL wird kein Polling gefahren (Status = not configured).
     */
    restart() {
        this.stopTimer();
        const { url, api, model, statusPollIntervalSec } = this.llmConfig;

        if (!url || String(url).trim() === '') {
            this.status = this.emptyStatus();
            this.emit('status', this.status);
            return;
        }

        const intervalSec = Math.max(1, Number(statusPollIntervalSec) || 30);
        this.status = {
            ...this.status,
            configured: true,
            url: normalizeUrl(url),
            api: api === 'openai' ? 'openai' : 'ollama',
            model: model || '',
            pollIntervalSec: intervalSec
        };

        this.poll().catch((err) => this.logger.error(this.label, `poll failed: ${err.message}`));
        this.timer = setInterval(() => {
            this.poll().catch((err) => this.logger.error(this.label, `poll failed: ${err.message}`));
        }, intervalSec * 1000);
        if (this.timer.unref) this.timer.unref();
    }

    /**
     * Fragt den Status-Endpunkt ab und aggregiert das Ergebnis.
     * Einzelne Fehler schlagen NICHT den ganzen Poll fehl (pro Endpunkt ok/error).
     * @returns {Promise<object>} aggregierter Status
     */
    async poll() {
        if (this._polling) return this.status;
        this._polling = true;
        try {
            const cfg = this.llmConfig;
            const api = cfg.api === 'openai' ? 'openai' : 'ollama';
            const base = normalizeUrl(cfg.url || '');
            const model = cfg.model || '';
            const headers = cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {};

            const response = await axios
                .get(`${base}${modelsPath(api)}`, { headers, timeout: REQUEST_TIMEOUT_MS })
                .then((res) => ({ ok: true, httpStatus: res.status, data: res.data }))
                .catch((err) => ({
                    ok: false,
                    httpStatus: err.response?.status ?? null,
                    error: err.response?.data?.detail || err.message,
                    data: err.response?.data ?? null
                }));

            const endpoints = { models: response };

            const loadedModels = response.ok ? extractModels(api, response.data) : [];
            const modelFound = !response.ok ? null : (model ? loadedModels.some((m) => modelMatches(m, model)) : loadedModels.length > 0);

            this.status = {
                configured: true,
                url: base,
                api,
                model,
                reachable: response.ok === true,
                modelFound,
                checkedAt: new Date().toISOString(),
                pollIntervalSec: this.status.pollIntervalSec || Math.max(1, Number(cfg.statusPollIntervalSec) || 30),
                endpoints
            };
            this.emit('status', this.status);
            return this.status;
        } finally {
            this._polling = false;
        }
    }

    /** Letzter aggregierter Status (für Dashboard-Snapshot). */
    getStatus() {
        return this.status;
    }
}

export { LlmStatusService };
