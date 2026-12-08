import axios from 'axios';
import * as z from 'zod/v4';
import { normalizeUrl } from '../Utils/url.js';
import { noopLogger } from '../Utils/logger.js';

/**
 * Default-Prompt für die strukturierte Bild-Analyse (Plan §6.2).
 * Die Platzhalter {path}/{page}/{caption} werden aus dem Bild-Kontext gefüllt;
 * bei analysisIncludeContext=false wird die Kontext-Zeile entfernt.
 */
const ANALYSIS_PROMPT_DEFAULT = `Du analysierst ein Bild aus einem Dokument.
Kontext: Datei "{path}", Seite {page}, Caption "{caption}".

Antworte AUSSCHLIESSLICH mit JSON in diesem Schema:
{
  "description": "Präzise, vollständige Beschreibung des Bildinhalts (2-4 Sätze)",
  "is_table": true|false,
  "table": null | {
    "title": "Tabellentitel oder null",
    "headers": ["Spalte1", "Spalte2", ...],
    "rows": [["Zelle1", "Zelle2", ...], ...]
  }
}

Regeln:
- "description" ist immer ausgefüllt — auch wenn es eine Tabelle ist.
- Nur eine Tabelle pro Bild; wenn mehrere, die dominanteste.
- Zellenwerte als Strings, exakt wie im Bild (keine Umrechnung, keine Korrektur).
- Kein Markdown, keine Kommentare außerhalb des JSON.`;

/**
 * Prompt-Variante für analysisMultipleTables=true (Plan §6.2):
 * alle erkannten Tabellen als tables[]-Array statt nur der dominanten.
 */
const ANALYSIS_PROMPT_DEFAULT_MULTIPLE_TABLES = `Du analysierst ein Bild aus einem Dokument.
Kontext: Datei "{path}", Seite {page}, Caption "{caption}".

Antworte AUSSCHLIESSLICH mit JSON in diesem Schema:
{
  "description": "Präzise, vollständige Beschreibung des Bildinhalts (2-4 Sätze)",
  "is_table": true|false,
  "tables": [
    {
      "title": "Tabellentitel oder null",
      "headers": ["Spalte1", "Spalte2", ...],
      "rows": [["Zelle1", "Zelle2", ...], ...]
    }
  ]
}

Regeln:
- "description" ist immer ausgefüllt — auch wenn es eine Tabelle ist.
- "tables" enthält alle erkannten Tabellen (leeres Array, wenn keine Tabelle erkennbar ist).
- Zellenwerte als Strings, exakt wie im Bild (keine Umrechnung, keine Korrektur).
- Kein Markdown, keine Kommentare außerhalb des JSON.`;

/**
 * Detailgrad für die Bild-Analyse (Re-Analyse: POST /api/images/reanalyze
 * `{ detail }`, Persistenz in `image_analyses.analysis_detail`):
 *   - 'standard'  → Default-Prompt + `analysisMaxTokens`
 *   - 'detailed'  → Prompt-Zusatz (ausführlicher) + `analysisMaxTokensDetailed`
 *   - 'exhaustive'→ Prompt-Zusatz (maximal ausführlich) + `analysisMaxTokensExhaustive`
 * Unbekannte/fehlende Werte fallen auf 'standard' zurück.
 * @type {string[]}
 */
const ANALYSIS_DETAIL_LEVELS = ['standard', 'detailed', 'exhaustive'];

/** Prompt-Zusätze pro Detailgrad (werden an den Analyse-Prompt angehängt). */
const DETAIL_PROMPT_SUFFIXES = {
    detailed: '\n\nDetailgrad: AUSFÜHRLICH. Beschreibe das Bild deutlich genauer und ausführlicher als üblich: alle sichtbaren Elemente, ihre Anordnung und Beziehungen, Farben, Formen, erkennbaren Texte und jede Tabellenstruktur. 5–8 präzise Sätze; Genauigkeit vor Kürze.',
    exhaustive: '\n\nDetailgrad: SEHR AUSFÜHRLICH (maximal). Erstelle eine vollständige, erschöpfende Beschreibung: jedes sichtbare Detail, jeden lesbaren Text möglichst wortwörtlich, Tabellen spalten- und zeilenweise, Layout, Hintergründe sowie Beziehungen und Auffälligkeiten zwischen den Elementen. Keine Zusammenfassung, keine Kürzung — so ausführlich, wie der Bildinhalt es hergibt.'
};

/**
 * Detailgrad normalisieren: gültige Werte bleiben erhalten, alles andere
 * (inkl. null/undefined/unbekannt) wird auf 'standard' gemappt.
 * @param {*} detail
 * @returns {'standard'|'detailed'|'exhaustive'}
 */
function normalizeDetailLevel(detail) {
    return ANALYSIS_DETAIL_LEVELS.includes(detail) ? detail : 'standard';
}

const CONTEXT_PLACEHOLDERS = ['{path}', '{page}', '{caption}'];

const TableSchema = z.object({
    title: z.string().nullable().optional(),
    headers: z.array(z.string()),
    rows: z.array(z.array(z.string()))
});

const AnalysisSchema = z.object({
    description: z.string().min(1),
    is_table: z.boolean(),
    table: TableSchema.nullable().optional()
});

const MultipleTablesAnalysisSchema = z.object({
    description: z.string().min(1),
    is_table: z.boolean(),
    tables: z.array(TableSchema)
});

/**
 * Baut den Analyse-Prompt aus einem Template (Default oder Override).
 * - includeContext=false: Kontext-Zeile/Platzhalter werden entfernt (nur Schema + Regeln).
 * - multipleTables=true ohne Custom-Prompt: tables[]-Variante.
 * @param {object} [options]
 * @param {string} [options.prompt] - Prompt-Template (Override, z. B. aus vision.analysisPrompt)
 * @param {object} [options.context] - { path, page, caption }
 * @param {boolean} [options.includeContext=true]
 * @param {boolean} [options.multipleTables=false]
 * @returns {string}
 */
function buildAnalysisPrompt({ prompt, context = {}, includeContext = true, multipleTables = false } = {}) {
    let template = (typeof prompt === 'string' && prompt.trim() !== '')
        ? prompt
        : ANALYSIS_PROMPT_DEFAULT;
    if (multipleTables && template.trim() === ANALYSIS_PROMPT_DEFAULT.trim()) {
        template = ANALYSIS_PROMPT_DEFAULT_MULTIPLE_TABLES;
    }
    if (!includeContext) {
        return template
            .split('\n')
            .filter((line) => !CONTEXT_PLACEHOLDERS.some((p) => line.includes(p)))
            .join('\n');
    }
    return template
        .replaceAll('{path}', String(context.path ?? ''))
        .replaceAll('{page}', String(context.page ?? ''))
        .replaceAll('{caption}', String(context.caption ?? ''));
}

/**
 * Tolerante Normalisierung (Plan §6.3): liefert das Modell `table` als
 * Array-of-Arrays ohne headers, wird die erste Zeile zu headers.
 * @param {unknown} value
 * @returns {unknown}
 */
function normalizeTable(value) {
    if (!Array.isArray(value) || value.length === 0 || !Array.isArray(value[0])) return value;
    return { title: null, headers: value[0], rows: value.slice(1) };
}

/**
 * Validiert die Modell-Antwort gegen das Analyse-Schema (zod).
 * Ungültiges JSON oder Schema-Verstöße werfen (SyntaxError / ZodError);
 * Retry-Logik und Fallback liegen beim Aufrufer (ImageAnalysisService).
 * @param {string|object} raw - Modell-Antwort (JSON-String oder bereits geparstes Objekt)
 * @param {object} [options]
 * @param {boolean} [options.multipleTables=false] - erwartet tables[] statt table
 * @returns {object} Validierte Analyse ({ description, is_table, table | tables })
 */
function parseAnalysis(raw, { multipleTables = false } = {}) {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Analyse-Ergebnis ist kein Objekt');
    }
    const value = { ...parsed };
    if (multipleTables) {
        if (Array.isArray(value.tables)) value.tables = value.tables.map(normalizeTable);
        return MultipleTablesAnalysisSchema.parse(value);
    }
    if (value.table !== undefined) value.table = normalizeTable(value.table);
    return AnalysisSchema.parse(value);
}

/**
 * Rendert eine Tabelle ({ title, headers, rows }) als Markdown (Plan §6.4)
 * — z. B. als text des Qdrant-Punkts (kind: image_table).
 * @param {object} [table]
 * @returns {string} Markdown-Tabelle (leerer String ohne headers)
 */
function tableToMarkdown(table) {
    if (!table || !Array.isArray(table.headers) || table.headers.length === 0) return '';
    const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    const lines = [
        `| ${table.headers.map(cell).join(' | ')} |`,
        `|${table.headers.map(() => '---').join('|')}|`
    ];
    for (const row of Array.isArray(table.rows) ? table.rows : []) {
        lines.push(`| ${(Array.isArray(row) ? row : []).map(cell).join(' | ')} |`);
    }
    return lines.join('\n');
}

/**
 * Vision service for describing images via a vision-capable model
 * (OpenAI-compatible API or Ollama).
 *
 * Wird wie das Chat-Modell konfiguriert (gleicher Endpunkt, anderes Modell).
 */
class VisionService {
    /**
     * @param {object} [params] - Configuration parameters
     * @param {string} [params.api='ollama'] - Vision API backend (openai/ollama)
     * @param {string} [params.url=''] - Vision server base URL
     * @param {string} [params.model=''] - Vision model name
     * @param {string} [params.key=''] - Bearer token for authenticated endpoints
     * @param {string} [params.analysisPrompt] - Prompt-Template für describeStructured (Plan §6.2)
     * @param {boolean} [params.analysisIncludeContext=true] - Datei/Seite/Caption in den Prompt
     * @param {boolean} [params.analysisMultipleTables=false] - tables[]-Variante (Plan §6.2/15)
     * @param {number} [params.analysisTemperature=0] - Sampling-Temp pro Vision-Call
     * @param {number} [params.analysisMaxTokens=1024] - Cap gegen Runaway-Generierungen
     *   (Detailgrad 'standard')
     * @param {number} [params.analysisMaxTokensDetailed=2048] - Cap pro Vision-Call
     *   beim Detailgrad 'detailed'
     * @param {number} [params.analysisMaxTokensExhaustive=4096] - Cap pro Vision-Call
     *   beim Detailgrad 'exhaustive'
     * @param {number} [params.analysisTimeoutSec=120] - Timeout pro Vision-Call
     * @param {Logger} [params.logger] - Logger instance
     */
    constructor({
        api = 'ollama',
        url = '',
        model = '',
        key = '',
        analysisPrompt = ANALYSIS_PROMPT_DEFAULT,
        analysisIncludeContext = true,
        analysisMultipleTables = false,
        analysisTemperature = 0,
        analysisMaxTokens = 1024,
        analysisMaxTokensDetailed = 2048,
        analysisMaxTokensExhaustive = 4096,
        analysisTimeoutSec = 120,
        logger
    } = {}) {
        this.config = {
            api: (api === 'openai') ? 'openai' : 'ollama',
            baseUrl: normalizeUrl(url),
            modelName: model,
            key: key || '',
            analysisPrompt,
            analysisIncludeContext,
            analysisMultipleTables,
            analysisTemperature,
            analysisMaxTokens,
            analysisMaxTokensDetailed,
            analysisMaxTokensExhaustive,
            analysisTimeoutSec
        };
        this.label = '[Vision]';
        this.logger = logger || noopLogger();
    }

    /**
     * Aktualisiert die Runtime-Konfiguration (z. B. nach einer Settings-Änderung).
     * Nicht übergebene Analyse-Keys behalten ihren bisherigen Wert.
     * @param {object} cfg - { api, url, model, key, analysis* }
     */
    updateConfig(cfg = {}) {
        this.config = {
            api: (cfg.api === 'openai') ? 'openai' : 'ollama',
            baseUrl: normalizeUrl(cfg.url || ''),
            modelName: cfg.model || '',
            key: cfg.key || '',
            analysisPrompt: cfg.analysisPrompt ?? this.config.analysisPrompt,
            analysisIncludeContext: cfg.analysisIncludeContext ?? this.config.analysisIncludeContext,
            analysisMultipleTables: cfg.analysisMultipleTables ?? this.config.analysisMultipleTables,
            analysisTemperature: cfg.analysisTemperature ?? this.config.analysisTemperature,
            analysisMaxTokens: cfg.analysisMaxTokens ?? this.config.analysisMaxTokens,
            analysisMaxTokensDetailed: cfg.analysisMaxTokensDetailed ?? this.config.analysisMaxTokensDetailed,
            analysisMaxTokensExhaustive: cfg.analysisMaxTokensExhaustive ?? this.config.analysisMaxTokensExhaustive,
            analysisTimeoutSec: cfg.analysisTimeoutSec ?? this.config.analysisTimeoutSec
        };
    }

    /**
     * Max-Tokens-Limit pro Detailgrad ('standard' → analysisMaxTokens,
     * 'detailed' → analysisMaxTokensDetailed, 'exhaustive' →
     * analysisMaxTokensExhaustive). Ungültige/negative Werte → 1.
     * @param {*} level - Detailgrad (wird intern normalisiert)
     * @returns {number}
     */
    _maxTokensForLevel(level) {
        const cfg = this.config;
        const value = {
            standard: cfg.analysisMaxTokens,
            detailed: cfg.analysisMaxTokensDetailed,
            exhaustive: cfg.analysisMaxTokensExhaustive
        }[normalizeDetailLevel(level)];
        const n = Number(value);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
    }

    /**
     * Bearer-Auth-Header, wenn ein Key konfiguriert ist (z. B. Unsloth).
     * @returns {Record<string, string>}
     */
    _authHeaders() {
        return this.config.key ? { Authorization: `Bearer ${this.config.key}` } : {};
    }

    /**
     * Extrahiert die Base64-Payload aus einem Data-URL (sonst unverändert).
     * @param {string} image
     * @returns {string}
     */
    static toBase64(image) {
        if (typeof image !== 'string') return image;
        const m = image.match(/^data:[^,]*,(.*)$/s);
        return m ? m[1] : image;
    }

    /**
     * Sendet Bild + Prompt an das Vision-Modell und liefert den Text zurück.
     * @param {string} image - Bild-URL oder Base64 / Data-URL
     * @param {string} [prompt='Describe this image.'] - Prompt für das Modell
     * @param {object} [options={}] - Zusätzliche Optionen (z. B. model, temperature)
     * @returns {Promise<string>} Text-Antwort des Modells
     */
    async describe(image, prompt = 'Describe this image.', options = {}) {
        const cfg = this.config;
        const base = normalizeUrl(cfg.baseUrl);
        const model = options.model || cfg.modelName;
        const extra = {};
        if (options.temperature !== undefined) extra.temperature = options.temperature;

        try {
            if (cfg.api === 'openai') {
                const res = await axios.post(`${base}/chat/completions`, {
                    model,
                    messages: [
                        {
                            role: 'user',
                            content: [
                                { type: 'text', text: prompt },
                                { type: 'image_url', image_url: { url: image } }
                            ]
                        }
                    ],
                    ...extra
                }, { headers: { ...this._authHeaders() } });
                return res.data.choices?.[0]?.message?.content ?? '';
            }

            const res = await axios.post(`${base}/api/chat`, {
                model,
                messages: [
                    { role: 'user', content: prompt, images: [VisionService.toBase64(image)] }
                ],
                stream: false,
                ...extra
            }, { headers: { ...this._authHeaders() } });
            return res.data.message?.content ?? '';
        } catch (error) {
            this.logger.error(this.label, 'Failed to describe image:', error);
            throw error;
        }
    }

    /**
     * Sendet Bild + Analyse-Prompt an das Vision-Modell und erzwingt strukturierten
     * JSON-Output (OpenAI: response_format json_object; Ollama: format json).
     * Liefert den Rohtext zurück — Validierung (parseAnalysis), Retry und Fallback
     * liegen beim Aufrufer (ImageAnalysisService).
     * @param {string} image - Bild-URL oder Base64 / Data-URL
     * @param {object} [options]
     * @param {string} [options.prompt] - Prompt-Override (sonst vision.analysisPrompt)
     * @param {object} [options.context] - { path, page, caption } für den Prompt-Kontext
     * @param {AbortSignal} [options.signal] - Abbruch-Signal (z. B. für Shutdown)
     * @param {string} [options.detail] - Detailgrad ('standard'|'detailed'|'exhaustive';
     *   Unbekannt → 'standard'): bei anderen Stufen wird der Prompt-Zusatz angehängt
     *   und das konfigurierte Max-Tokens-Limit des Detailgrads verwendet.
     * @returns {Promise<string>} Rohtext-Antwort des Modells (JSON)
     */
    async describeStructured(image, { prompt, context = {}, signal, detail } = {}) {
        const cfg = this.config;
        const base = normalizeUrl(cfg.baseUrl);
        const model = cfg.modelName;
        const level = normalizeDetailLevel(detail);
        let text = buildAnalysisPrompt({
            prompt: prompt || cfg.analysisPrompt,
            context,
            includeContext: cfg.analysisIncludeContext,
            multipleTables: cfg.analysisMultipleTables
        });
        if (level !== 'standard') text += DETAIL_PROMPT_SUFFIXES[level];
        const maxTokens = this._maxTokensForLevel(level);
        const requestOptions = {
            headers: { ...this._authHeaders() },
            timeout: cfg.analysisTimeoutSec * 1000,
            signal
        };

        try {
            if (cfg.api === 'openai') {
                const res = await axios.post(`${base}/chat/completions`, {
                    model,
                    messages: [
                        {
                            role: 'user',
                            content: [
                                { type: 'text', text },
                                { type: 'image_url', image_url: { url: image } }
                            ]
                        }
                    ],
                    temperature: cfg.analysisTemperature,
                    max_tokens: maxTokens,
                    response_format: { type: 'json_object' }
                }, requestOptions);
                return res.data.choices?.[0]?.message?.content ?? '';
            }

            const res = await axios.post(`${base}/api/chat`, {
                model,
                messages: [
                    { role: 'user', content: text, images: [VisionService.toBase64(image)] }
                ],
                stream: false,
                format: 'json',
                options: { temperature: cfg.analysisTemperature, num_predict: maxTokens }
            }, requestOptions);
            return res.data.message?.content ?? '';
        } catch (error) {
            this.logger.error(this.label, 'Failed to analyze image (structured):', error);
            throw error;
        }
    }
}

export {
    VisionService,
    buildAnalysisPrompt,
    parseAnalysis,
    tableToMarkdown,
    normalizeDetailLevel,
    ANALYSIS_DETAIL_LEVELS,
    DETAIL_PROMPT_SUFFIXES,
    ANALYSIS_PROMPT_DEFAULT,
    ANALYSIS_PROMPT_DEFAULT_MULTIPLE_TABLES
};
