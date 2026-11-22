import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { readFile } from 'node:fs/promises';
import { noopLogger } from '../Utils/logger.js';

/**
 * MCP service that registers tools for asking questions and searching.
 */
class McpService {
    /**
     * @param {object} params - Service dependencies
     * @param {Search} params.search - Search service
     * @param {ImageStore} [params.images] - ImageStore (optional; aktiviert list_images/get_image)
     * @param {Logger} [params.logger] - Logger instance
     */
    constructor({ search, images, logger }) {
        this.search = search;
        this.images = images;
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
     * Creates and configures an MCP server with the ask and search tools.
     * @returns {McpServer}
     */
    createServer() {
        this.mcpServer = new McpServer({
            name: 'rag-qdrant-mcp',
            version: '1.0.0'
        });

        this.mcpServer.registerTool(
            'ask',
            {
                description: 'Beantwortet eine Frage auf Basis der in Qdrant indexierten Dokumente (RAG). Nutzt Vektorsuche in Qdrant + LLM-Antwort.',
                inputSchema: z.object({
                    question: z.string().describe('Die Frage, die beantwortet werden soll')
                })
            },
            async ({ question }) => {
                const answer = await this.search.searchAndAnswer(question);
                if (answer === undefined) {
                    return {
                        content: [{ type: 'text', text: 'Keine Antwort gefunden. Vielleicht ist das Thema noch nicht indexiert.' }],
                        isError: false
                    };
                }
                return { content: [{ type: 'text', text: answer }] };
            }
        );

        this.mcpServer.registerTool(
            'search',
            {
                description: 'Durchsucht die in Qdrant indexierten Dokumente mit Vektorsuche. Gibt rohe Treffer ohne LLM zurück.',
                inputSchema: z.object({
                    question: z.string().describe('Die Suchanfrage'),
                    source: z.string().optional().describe('Nur Treffer aus dieser Datei (Pfad).'),
                    heading: z.string().optional().describe('Nur Treffer mit dieser Überschrift.'),
                    page: z.number().int().positive().optional().describe('Nur Treffer von dieser Seite.')
                })
            },
            async ({ question, source, heading, page }) => {
                const chunks = await this.search.searchAndReturnChunks(question, { source, heading, page });
                if (chunks.length === 0) {
                    return {
                        content: [{ type: 'text', text: 'Keine Ergebnisse gefunden. Vielleicht ist das Thema noch nicht indexiert.' }],
                        isError: false
                    };
                }
                return { content: [{ type: 'text', text: JSON.stringify(chunks, null, 2) }] };
            }
        );

        this.mcpServer.registerTool(
            'get_collections',
            {
                description: 'Listet alle Qdrant-Collections mit Name, Punktanzahl und Vektor-Konfiguration.',
                inputSchema: z.object({})
            },
            async () => {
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
        );

        if (this.images) {
            this.mcpServer.registerTool(
                'list_images',
                {
                    description: 'Listet alle aus einer Datei extrahierten Bilder (Hash, Seite, Caption, Größe). Vorher aufrufen, um verfügbare Bild-Hashes für get_image zu erfahren.',
                    inputSchema: z.object({
                        source: z.string().describe('Datei-Pfad (relativ, wie in den Search-Ergebnissen).')
                    })
                },
                async ({ source }) => {
                    const rows = await this.images.list(source);
                    if (!rows.length) {
                        return { content: [{ type: 'text', text: `Keine Bilder für '${source}'.` }], isError: false };
                    }
                    const lines = rows.map((r) =>
                        `- ${r.hash} · S. ${r.page ?? '?'} · ${r.width}x${r.height} · ${Math.round((r.sizeBytes || 0) / 1024)} KB${r.caption ? ` · ${r.caption}` : ''}`);
                    return {
                        content: [{ type: 'text', text: `Bilder für ${source}:\n${lines.join('\n')}\n\nAufruf: get_image(hash='<hash>')` }]
                    };
                }
            );

            this.mcpServer.registerTool(
                'get_image',
                {
                    description: 'Liefert ein extrahiertes Bild als Bild-Resource, identifiziert per Hash (aus list_images). Das Bild wird dem Nutzer angezeigt; Vision-Modelle sehen es bei include_image=true.',
                    inputSchema: z.object({
                        hash: z.string().describe('Bild-Hash (64 Zeichen, aus list_images).')
                    })
                },
                async ({ hash }) => {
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
            );
        }

        return this.mcpServer;
    }
}

export { McpService };
