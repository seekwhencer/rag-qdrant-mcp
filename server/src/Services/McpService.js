import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { readFile } from 'node:fs/promises';
import { noopLogger } from '../Utils/logger.js';
import { McpToolCatalog } from './MCP/McpToolCatalog.js';
import { McpPromptCatalog } from './MCP/McpPromptCatalog.js';

/**
 * MCP service that registers tools for asking questions and searching.
 */
class McpService {
    /**
     * @param {object} params - Service dependencies
     * @param {Search} params.search - Search service
     * @param {ImageStore} [params.images] - ImageStore (optional; aktiviert list_images/get_image)
     * @param {ImageAnalysisStore} [params.imageAnalysisStore] - ImageAnalysisStore (optional; aktiviert get_image_analysis + Analyse-Status in list_images)
     * @param {Logger} [params.logger] - Logger instance
     * @param {Config} [params.config] - Config (optional; mcp.tools Steuert enabled/description)
     * @param {McpToolCatalog} [params.catalog] - Katalog (optional; Tests können es injizieren)
     * @param {McpPromptCatalog} [params.promptCatalog] - Prompt-Katalog (optional; Tests können es injizieren)
     */
    constructor({ search, images, imageAnalysisStore, logger, config, catalog, promptCatalog }) {
        this.search = search;
        this.images = images;
        this.imageAnalysisStore = imageAnalysisStore || null;
        this.config = config;
        this.catalog = catalog || new McpToolCatalog();
        this.promptCatalog = promptCatalog || new McpPromptCatalog();
        this.mcpServer = null;
        this.label = '[MCP]';
        this.logger = logger || noopLogger();
    }

    /**
     * Initializes the MCP service.
     * @returns {Promise<void>}
     */
    init() {
        this.logger.log(this.label, 'Service initialized (v2 class pattern)');
        return Promise.resolve();
    }

    /**
     * Shuts down the MCP service.
     * @returns {Promise<void>}
     */
    shutdown() {
        this.mcpServer = null;
        return Promise.resolve();
    }

    /**
     * Builds the per-tool registration specs (inputSchema + handler).
     * Handler-Code bleibt unverändert; nur die Register-Meta kommt aus dem Katalog.
     * @returns {Record<string, { inputSchema: z.ZodObject, handler: Function }>}
     */
    buildToolRegistrations() {
        return {
            ask: {
                inputSchema: z.object({
                    question: z.string().describe('Die Frage, die beantwortet werden soll')
                }),
                handler: async ({ question }) => {
                    const answer = await this.search.searchAndAnswer(question);
                    if (answer === undefined) {
                        return {
                            content: [{ type: 'text', text: 'Keine Antwort gefunden. Vielleicht ist das Thema noch nicht indexiert.' }],
                            isError: false
                        };
                    }
                    return { content: [{ type: 'text', text: answer }] };
                }
            },
            search: {
                inputSchema: z.object({
                    question: z.string().describe('Die Suchanfrage'),
                    source: z.string().optional().describe('Nur Treffer aus dieser Datei (Pfad).'),
                    heading: z.string().optional().describe('Nur Treffer mit dieser Überschrift.'),
                    page: z.number().int().positive().optional().describe('Nur Treffer von dieser Seite.')
                }),
                handler: async ({ question, source, heading, page }) => {
                    const chunks = await this.search.searchAndReturnChunks(question, { source, heading, page });
                    if (chunks.length === 0) {
                        return {
                            content: [{ type: 'text', text: 'Keine Ergebnisse gefunden. Vielleicht ist das Thema noch nicht indexiert.' }],
                            isError: false
                        };
                    }
                    return { content: [{ type: 'text', text: JSON.stringify(chunks, null, 2) }] };
                }
            },
            get_collections: {
                inputSchema: z.object({}),
                handler: async () => {
                    try {
                        const collections = await this.search.qdrant.listCollections();
                        if (collections.length === 0) {
                            return {
                                content: [{ type: 'text', text: 'Keine Collections gefunden. Qdrant ist leer.' }],
                                isError: false
                            };
                        }
                        const rows = collections.map((c) => {
                            const v = c.config?.params?.vectors;
                            let distance;
                            if (v && typeof v === 'object') {
                                distance = v.distance !== undefined
                                    ? v.distance
                                    : Object.values(v)[0]?.distance;
                            }
                            return {
                                name: c.name,
                                points: c.points_count,
                                distance
                            };
                        });
                        return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
                    } catch (err) {
                        return {
                            content: [{ type: 'text', text: `Collections konnten nicht geladen werden: ${err?.message || err}` }],
                            isError: true
                        };
                    }
                }
            },
            list_images: {
                inputSchema: z.object({
                    source: z.string().describe('Datei-Pfad (relativ, wie in den Search-Ergebnissen).')
                }),
                handler: async ({ source }) => {
                    const rows = await this.images.list(source);
                    if (!rows.length) {
                        return { content: [{ type: 'text', text: `Keine Bilder für '${source}'.` }], isError: false };
                    }
                    // Analyse-Status pro Bild (falls ImageAnalysisStore injiziert):
                    // damit der LLM weiß, ob eine Analyse vorhanden ist.
                    let statuses = null;
                    if (this.imageAnalysisStore) {
                        try {
                            statuses = await this.imageAnalysisStore.listStatuses(rows.map((r) => r.hash));
                        } catch (err) {
                            this.logger.error(this.label, 'listStatuses fehlgeschlagen', { error: err?.message });
                        }
                    }
                    const lines = rows.map((r) => {
                        const analysis = statuses ? ` · Analyse: ${statuses.get(r.hash) ?? 'none'}` : '';
                        return `- ${r.hash} · S. ${r.page ?? '?'} · ${r.width}x${r.height} · ${Math.round((r.sizeBytes || 0) / 1024)} KB${r.caption ? ` · ${r.caption}` : ''}${analysis}`;
                    });
                    return {
                        content: [{ type: 'text', text: `Bilder für ${source}:\n${lines.join('\n')}\n\nAufruf: get_image(hash='<hash>')` }]
                    };
                }
            },
            get_image: {
                inputSchema: z.object({
                    hash: z.string().describe('Bild-Hash (64 Zeichen, aus list_images).')
                }),
                handler: async ({ hash }) => {
                    const img = await this.images.resolveByHash(hash);
                    if (!img) {
                        return { content: [{ type: 'text', text: `Bild mit Hash '${hash}' nicht gefunden.` }], isError: true };
                    }
                    let buf;
                    try {
                        buf = await readFile(img.absPath);
                    } catch (err) {
                        return { content: [{ type: 'text', text: `Bild-Datei konnte nicht gelesen werden: ${err.message}` }], isError: true };
                    }
                    return {
                        content: [
                            { type: 'text', text: `Bild (S. ${img.page ?? '?'}, ${img.width}x${img.height}).` },
                            { type: 'image', data: buf.toString('base64'), mimeType: img.mimeType }
                        ]
                    };
                }
            },
            get_image_analysis: {
                inputSchema: z.object({
                    hash: z.string().describe('Bild-Hash (64 Zeichen, aus list_images).')
                }),
                handler: async ({ hash }) => {
                    if (!this.imageAnalysisStore) {
                        return { content: [{ type: 'text', text: 'Bild-Analyse ist nicht verfügbar (kein imageAnalysisStore).' }], isError: true };
                    }
                    let analysis;
                    try {
                        analysis = await this.imageAnalysisStore.findByHash(hash);
                    } catch (err) {
                        return { content: [{ type: 'text', text: `Bild-Analyse konnte nicht geladen werden: ${err.message}` }], isError: true };
                    }
                    if (!analysis) {
                        return { content: [{ type: 'text', text: `Bild-Analyse mit Hash '${hash}' nicht gefunden.` }], isError: true };
                    }
                    if (analysis.status !== 'done') {
                        const detail = analysis.status === 'error' && analysis.error ? ` (Fehler: ${analysis.error})` : '';
                        return {
                            content: [{ type: 'text', text: `Analyse für Hash '${hash}' noch nicht abgeschlossen — Status: ${analysis.status}${detail}.` }],
                            isError: false
                        };
                    }
                    const linkedTextChunks = await this._resolveLinkedTextChunks(analysis.linkedTextIds);
                    const payload = {
                        hash: analysis.hash,
                        description: analysis.description,
                        isTable: analysis.isTable,
                        table: analysis.tableJson,
                        model: analysis.model,
                        linked_text_chunks: linkedTextChunks
                    };
                    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
                }
            }
        };
    }

    /**
     * Löst `linked_text_ids` in Text-Chunks auf (Plan §6b.4): Punkte per
     * Point-ID aus Qdrant holen (Muster `ImageLinker._retrieveByIds`).
     * Verwaiste/fehlende Punkte werden übersprungen; Fehler sind Best-Effort
     * (Log + leere Liste). Ohne IDs oder ohne Qdrant-Client → [].
     * @param {string[]} ids - Qdrant-Point-UUIDs
     * @returns {Promise<Array<{path: string, page: number|null, text: string}>>}
     */
    async _resolveLinkedTextChunks(ids) {
        if (!Array.isArray(ids) || ids.length === 0) return [];
        const qdrant = this.search?.qdrant;
        if (!qdrant?.client) return [];
        try {
            const records = await qdrant.client.retrieve(qdrant.collection, {
                ids,
                with_payload: true,
                with_vector: false
            });
            const points = Array.isArray(records) ? records : [];
            const chunks = [];
            for (const point of points) {
                if (!point) continue;
                const payload = point.payload || {};
                const pageNumbers = Array.isArray(payload.page_numbers) ? payload.page_numbers : [];
                chunks.push({
                    path: payload.path ?? payload.source ?? '',
                    page: pageNumbers.length ? pageNumbers[0] : null,
                    text: payload.text || ''
                });
            }
            return chunks;
        } catch (err) {
            this.logger.error(this.label, 'linked_text_chunks konnten nicht aufgelöst werden', { error: err?.message });
            return [];
        }
    }

    /**
     * Builds the per-prompt registration specs (argsSchema + handler).
     * @returns {Record<string, { argsSchema?: z.ZodObject, handler: Function }>}
     */
    buildPromptRegistrations() {
        return {
            hallo_welt: {
                handler: async () => ({
                    messages: [
                        {
                            role: 'user',
                            content: { type: 'text', text: 'Hallo Welt!' }
                        }
                    ]
                })
            }
        };
    }

    /**
     * Baut den genauen `tools/list`-Payload, den ein MCP-Client empfangen würde.
     * Nutzt denselben Ablauf wie createServer() (Katalog-Reihenfolge,
     * Enabled-/Images-Filter, resolveMeta) und wandelt die Zod-Schemas in die
     * gleiche JSON-Schema-Repräsentation um (draft-2020-12).
     *
     * @param {object|null} [toolsConfig] - Ungespeicherter Draft ({ [name]: { enabled, description } }).
     *   `null` verwendet die aktuell konfigurierten Settings (dieses.config.mcp.tools).
     * @returns {{ tools: Array<{ name: string, description: string, inputSchema: object }> }}
     */
    buildToolsPreview(toolsConfig = null) {
        const mcpTools = toolsConfig === null
            ? (this.config?.mcp?.tools ?? {})
            : toolsConfig;
        const registrations = this.buildToolRegistrations();
        const tools = [];
        for (const entry of this.catalog.getCatalog()) {
            if (entry.requiresImages && !this.images) continue;
            const meta = this.catalog.resolveMeta(entry.name, { tools: mcpTools });
            if (!meta || meta.enabled === false) continue;
            const spec = registrations[entry.name];
            if (!spec) continue;
            tools.push({
                name: entry.name,
                description: meta.description,
                inputSchema: z.toJSONSchema(spec.inputSchema, { target: 'draft-2020-12', io: 'input' })
            });
        }
        return { tools };
    }

    /**
     * Creates and configures an MCP server with the configured tools.
     * @returns {McpServer}
     */
    createServer() {
        const instructions = (this.config?.mcp?.instructions || '').trim();
        this.mcpServer = new McpServer(
            { name: 'rag-qdrant-mcp', version: '1.0.0' },
            instructions ? { instructions } : undefined
        );

        const registrations = this.buildToolRegistrations();

        for (const entry of this.catalog.getCatalog()) {
            if (entry.requiresImages && !this.images) continue;
            const meta = this.catalog.resolveMeta(entry.name, this.config?.mcp);
            if (!meta || meta.enabled === false) continue;
            const spec = registrations[entry.name];
            if (!spec) continue;
            this.mcpServer.registerTool(
                entry.name,
                {
                    description: meta.description,
                    inputSchema: spec.inputSchema
                },
                spec.handler
            );
        }

        const promptRegistrations = this.buildPromptRegistrations();

        for (const entry of this.promptCatalog.getCatalog()) {
            const meta = this.promptCatalog.resolveMeta(entry.name, this.config?.mcp);
            if (!meta || meta.enabled === false) continue;
            const spec = promptRegistrations[entry.name];
            if (!spec) continue;
            this.mcpServer.registerPrompt(
                entry.name,
                {
                    description: meta.description,
                    ...(spec.argsSchema ? { argsSchema: spec.argsSchema } : {})
                },
                spec.handler
            );
        }

        return this.mcpServer;
    }
}

export { McpService };
