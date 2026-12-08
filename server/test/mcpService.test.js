import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const registered = vi.hoisted(() => ({}));
const registeredPrompts = vi.hoisted(() => ({}));

vi.mock('@modelcontextprotocol/server', () => ({
    McpServer: vi.fn().mockImplementation(() => ({
        registerTool: vi.fn((name, config, handler) => {
            registered[name] = { config, handler };
        }),
        registerPrompt: vi.fn((name, config, handler) => {
            registeredPrompts[name] = { config, handler };
        })
    }))
}));

import { McpServer } from '@modelcontextprotocol/server';
import { McpService } from '../src/Services/McpService.js';

const makeService = () => new McpService({
    search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
    logger: { log: () => {}, error: () => {} }
});

const makeImages = (rows = [], resolved = null) => ({
    list: vi.fn().mockResolvedValue(rows),
    resolveByHash: vi.fn().mockResolvedValue(resolved)
});

const makeServiceWithImages = (images) => new McpService({
    search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
    images,
    logger: { log: () => {}, error: () => {} }
});

const makeServiceWithInstructions = (instructions) => new McpService({
    search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
    logger: { log: () => {}, error: () => {} },
    config: { mcp: { instructions } }
});

const makeAnalysisStore = (overrides = {}) => ({
    findByHash: vi.fn().mockResolvedValue(null),
    listStatuses: vi.fn().mockResolvedValue(new Map()),
    ...overrides
});

const makeServiceWithAnalysis = (images, imageAnalysisStore, qdrant = {}) => new McpService({
    search: { qdrant: { listCollections: vi.fn(), collection: 'docs', client: { retrieve: vi.fn().mockResolvedValue([]), ...qdrant } }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
    images,
    imageAnalysisStore,
    logger: { log: () => {}, error: () => {} }
});

describe('McpService', () => {
    beforeEach(() => {
        Object.keys(registered).forEach((k) => delete registered[k]);
        Object.keys(registeredPrompts).forEach((k) => delete registeredPrompts[k]);
    });

    it('registers all tools with English catalog default descriptions when no config is set', () => {
        const svc = makeServiceWithImages(makeImages());
        svc.createServer();
        expect(registered.ask.config.description).toBe('Answer a question based on the documents indexed in Qdrant (RAG). Uses vector search in Qdrant + LLM answer.');
        expect(registered.search.config.description).toBe('Search the documents indexed in Qdrant using vector search. Returns raw hits without LLM.');
        expect(registered.get_collections.config.description).toBe('List all Qdrant collections with name, point count and vector configuration.');
        expect(registered.list_images.config.description).toBe('List all images extracted from a file (hash, page, caption, size). Call this first to learn available image hashes for get_image.');
        expect(registered.get_image.config.description).toBe('Return an extracted image as an image resource, identified by hash (from list_images). The image is shown to the user; vision models see it when include_image=true.');
    });

    it('does not register list_images or get_image when images is missing', () => {
        const svc = makeService();
        svc.createServer();
        expect(registered.list_images).toBeUndefined();
        expect(registered.get_image).toBeUndefined();
    });

    it('does not register a tool disabled via mcp.tools.<tool>.enabled=false', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            images: makeImages(),
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { tools: { ask: { enabled: false }, list_images: { enabled: false } } } }
        });
        svc.createServer();
        expect(registered.ask).toBeUndefined();
        expect(registered.list_images).toBeUndefined();
        expect(registered.search).toBeDefined();
        expect(registered.get_collections).toBeDefined();
        expect(registered.get_image).toBeDefined();
    });

    it('uses the configured description override for a tool', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { tools: { ask: { description: 'Custom ask description' } } } }
        });
        svc.createServer();
        expect(registered.ask.config.description).toBe('Custom ask description');
    });

    it('falls back to the catalog default description when the configured description is empty', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { tools: { ask: { description: '' }, search: { description: '   ' } } } }
        });
        svc.createServer();
        expect(registered.ask.config.description).toBe('Answer a question based on the documents indexed in Qdrant (RAG). Uses vector search in Qdrant + LLM answer.');
        expect(registered.search.config.description).toBe('Search the documents indexed in Qdrant using vector search. Returns raw hits without LLM.');
    });

    it('registers all tools when no config is provided at all', () => {
        const svc = makeService();
        svc.createServer();
        expect(Object.keys(registered).sort()).toEqual(['ask', 'get_collections', 'search']);
        const svcWithImages = makeServiceWithImages(makeImages());
        svcWithImages.createServer();
        expect(Object.keys(registered).sort()).toEqual(['ask', 'get_collections', 'get_image', 'get_image_analysis', 'list_images', 'search']);
    });

    it('registers ask, search and get_collections', () => {
        const svc = makeService();
        svc.createServer();
        expect(Object.keys(registered).sort()).toEqual(['ask', 'get_collections', 'search']);
    });

    it('search tool passes optional source/heading/page to searchAndReturnChunks', async () => {
        const svc = makeService();
        svc.search.searchAndReturnChunks.mockResolvedValue([
            { text: 't', score: 0.9, metadata: { path: 'a.md' } }
        ]);
        svc.createServer();

        const res = await registered.search.handler({ question: 'q', source: 'a.md', heading: 'H1', page: 3 });

        expect(svc.search.searchAndReturnChunks).toHaveBeenCalledWith('q', { source: 'a.md', heading: 'H1', page: 3 });
        expect(res.isError).toBeUndefined();
        expect(JSON.parse(res.content[0].text)[0].text).toBe('t');
    });

    it('search tool calls searchAndReturnChunks with empty options when no filters given', async () => {
        const svc = makeService();
        svc.search.searchAndReturnChunks.mockResolvedValue([]);
        svc.createServer();

        const res = await registered.search.handler({ question: 'q' });

        expect(svc.search.searchAndReturnChunks).toHaveBeenCalledWith('q', {});
        expect(res.isError).toBe(false);
        expect(res.content[0].text).toContain('Keine Ergebnisse');
    });

    it('get_collections returns formatted collection rows', async () => {
        const svc = makeService();
        svc.search.qdrant.listCollections.mockResolvedValue([
            {
                name: 'research',
                points_count: 42,
                config: { params: { vectors: { size: 384, distance: 'Cosine' } } }
            }
        ]);
        svc.createServer();

        const res = await registered.get_collections.handler({});
        expect(res.isError).toBeUndefined();
        expect(JSON.parse(res.content[0].text)).toEqual([
            { name: 'research', points: 42, distance: 'Cosine' }
        ]);
    });

    it('get_collections reads distance from named vectors', async () => {
        const svc = makeService();
        svc.search.qdrant.listCollections.mockResolvedValue([
            {
                name: 'multi',
                points_count: 7,
                config: { params: { vectors: { main: { size: 8, distance: 'Dot' } } } }
            }
        ]);
        svc.createServer();

        const res = await registered.get_collections.handler({});
        expect(JSON.parse(res.content[0].text)[0].distance).toBe('Dot');
    });

    it('get_collections returns a friendly message for an empty list', async () => {
        const svc = makeService();
        svc.search.qdrant.listCollections.mockResolvedValue([]);
        svc.createServer();

        const res = await registered.get_collections.handler({});
        expect(res.isError).toBe(false);
        expect(res.content[0].text).toBe('Keine Collections gefunden. Qdrant ist leer.');
    });

    it('get_collections returns isError when Qdrant fails', async () => {
        const svc = makeService();
        svc.search.qdrant.listCollections.mockRejectedValue(new Error('ECONNREFUSED'));
        svc.createServer();

        const res = await registered.get_collections.handler({});
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('ECONNREFUSED');
    });

    it('registers all 6 tools when images is injected', () => {
        const svc = makeServiceWithImages(makeImages());
        svc.createServer();
        expect(Object.keys(registered).sort()).toEqual(['ask', 'get_collections', 'get_image', 'get_image_analysis', 'list_images', 'search']);
    });

    it('list_images returns formatted rows with hash, page, size and caption', async () => {
        const images = makeImages([
            { hash: 'h1', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 48000, width: 1043, height: 199, page: 1, caption: 'Abb. 1' }
        ]);
        const svc = makeServiceWithImages(images);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(images.list).toHaveBeenCalledWith('a.md');
        expect(res.isError).not.toBe(true);
        expect(res.content[0].text).toContain('h1');
        expect(res.content[0].text).toContain('S. 1');
        expect(res.content[0].text).toContain('1043x199');
        expect(res.content[0].text).toContain('47 KB');
        expect(res.content[0].text).toContain('Abb. 1');
    });

    it('list_images returns a friendly message for an empty list', async () => {
        const images = makeImages([]);
        const svc = makeServiceWithImages(images);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(res.isError).toBe(false);
        expect(res.content[0].text).toContain('Keine Bilder für');
    });

    it('get_image returns a text block plus an image block (exact VUI shape)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'mcp-img-'));
        const file = join(dir, 'image_1.png');
        const buf = Buffer.from('fake-png-bytes');
        writeFileSync(file, buf);
        try {
            const images = makeImages([], {
                absPath: file, name: 'image_1.png', mimeType: 'image/png', size: 13, width: 10, height: 5, page: 2, caption: null
            });
            const svc = makeServiceWithImages(images);
            svc.createServer();

            const res = await registered.get_image.handler({ hash: 'h1' });

            expect(images.resolveByHash).toHaveBeenCalledWith('h1');
            expect(res.isError).toBeUndefined();
            expect(res.content[0].type).toBe('text');
            expect(res.content[1]).toEqual({ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('get_image returns isError for an unknown hash', async () => {
        const images = makeImages([], null);
        const svc = makeServiceWithImages(images);
        svc.createServer();

        const res = await registered.get_image.handler({ hash: 'nope' });

        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('nicht gefunden');
    });

    it('registers hallo_welt with the catalog default description and no argsSchema', () => {
        const svc = makeService();
        svc.createServer();
        expect(registeredPrompts.hallo_welt).toBeDefined();
        expect(registeredPrompts.hallo_welt.config.description).toBe('Test prompt that returns a fixed "Hallo Welt!" message.');
        expect('argsSchema' in registeredPrompts.hallo_welt.config).toBe(false);
    });

    it('does not register a prompt disabled via mcp.prompts.<prompt>.enabled=false', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { prompts: { hallo_welt: { enabled: false } } } }
        });
        svc.createServer();
        expect(registeredPrompts.hallo_welt).toBeUndefined();
    });

    it('uses the configured description override for a prompt', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { prompts: { hallo_welt: { description: 'Custom greeting' } } } }
        });
        svc.createServer();
        expect(registeredPrompts.hallo_welt.config.description).toBe('Custom greeting');
    });

    it('hallo_welt handler returns a user message with "Hallo Welt!"', async () => {
        const svc = makeService();
        svc.createServer();
        const res = await registeredPrompts.hallo_welt.handler({});
        expect(res.messages).toHaveLength(1);
        expect(res.messages[0].role).toBe('user');
        expect(res.messages[0].content.type).toBe('text');
        expect(res.messages[0].content.text).toBe('Hallo Welt!');
    });

    it('get_image returns isError (no throw) when the file is missing', async () => {
        const images = makeImages([], {
            absPath: join(tmpdir(), 'does-not-exist-xyz.png'), name: 'image_1.png', mimeType: 'image/png', size: 13, width: 10, height: 5, page: 2, caption: null
        });
        const svc = makeServiceWithImages(images);
        svc.createServer();

        const res = await registered.get_image.handler({ hash: 'h1' });

        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('nicht gelesen');
    });
});

describe('McpService instructions', () => {
    beforeEach(() => {
        Object.keys(registered).forEach((k) => delete registered[k]);
        Object.keys(registeredPrompts).forEach((k) => delete registeredPrompts[k]);
        McpServer.mockClear();
    });

    it('invokes new McpServer with { name, version } as first arg and { instructions } as second arg', () => {
        const svc = makeServiceWithInstructions('Test');
        svc.createServer();
        expect(McpServer.mock.calls[0][0]).toEqual({ name: 'rag-qdrant-mcp', version: '1.0.0' });
        expect(McpServer.mock.calls[0][1]).toEqual({ instructions: 'Test' });
    });

    it('trims the instructions before passing them through', () => {
        const svc = makeServiceWithInstructions('  Test  ');
        svc.createServer();
        expect(McpServer.mock.calls[0][1].instructions).toBe('Test');
    });

    it('omits instructions when no config is set', () => {
        const svc = makeService();
        svc.createServer();
        expect(McpServer.mock.calls[0][0]).toEqual({ name: 'rag-qdrant-mcp', version: '1.0.0' });
        expect('instructions' in McpServer.mock.calls[0][0]).toBe(false);
        expect(McpServer.mock.calls[0][1]).toBeUndefined();
    });

    it('omits instructions when the configured value is empty', () => {
        const svc = makeServiceWithInstructions('');
        svc.createServer();
        expect('instructions' in McpServer.mock.calls[0][0]).toBe(false);
        expect(McpServer.mock.calls[0][1]).toBeUndefined();
    });

    it('omits instructions when the configured value is whitespace-only', () => {
        const svc = makeServiceWithInstructions('   ');
        svc.createServer();
        expect('instructions' in McpServer.mock.calls[0][0]).toBe(false);
        expect(McpServer.mock.calls[0][1]).toBeUndefined();
    });

    it('passes the exact instructions value through (no normalization beyond trim)', () => {
        const svc = makeServiceWithInstructions('# X');
        svc.createServer();
        expect(McpServer.mock.calls[0][1].instructions).toBe('# X');
    });
});

describe('McpService buildToolsPreview', () => {
    it('returns the tools/list payload for the current config', () => {
        const svc = makeServiceWithImages(makeImages());
        const preview = svc.buildToolsPreview();
        expect(preview.tools.map((t) => t.name)).toEqual(['ask', 'search', 'get_collections', 'list_images', 'get_image', 'get_image_analysis']);
        expect(preview.tools[0].description).toBe('Answer a question based on the documents indexed in Qdrant (RAG). Uses vector search in Qdrant + LLM answer.');
    });

    it('excludes tools requiring images when images is missing', () => {
        const svc = makeService();
        const preview = svc.buildToolsPreview();
        expect(preview.tools.map((t) => t.name)).toEqual(['ask', 'search', 'get_collections']);
    });

    it('resolves the draft tools config (enabled + custom description) instead of the saved config', () => {
        const svc = makeServiceWithImages(makeImages());
        const preview = svc.buildToolsPreview({
            ask: { enabled: true, description: 'Custom ask description' },
            search: { enabled: false, description: '' },
            get_collections: { enabled: true, description: '  ' },
        });
        expect(preview.tools.map((t) => t.name)).toEqual(['ask', 'get_collections', 'list_images', 'get_image', 'get_image_analysis']);
        expect(preview.tools.find((t) => t.name === 'ask').description).toBe('Custom ask description');
        // whitespace-only description falls back to the catalog default
        expect(preview.tools.find((t) => t.name === 'get_collections').description).toBe('List all Qdrant collections with name, point count and vector configuration.');
    });

    it('applies the same enabled filter to the saved config via toolsConfig=null', () => {
        const svc = new McpService({
            search: { qdrant: { listCollections: vi.fn() }, searchAndReturnChunks: vi.fn().mockResolvedValue([]) },
            images: makeImages(),
            logger: { log: () => {}, error: () => {} },
            config: { mcp: { tools: { ask: { enabled: false } } } }
        });
        const preview = svc.buildToolsPreview();
        expect(preview.tools.map((t) => t.name)).toEqual(['search', 'get_collections', 'list_images', 'get_image', 'get_image_analysis']);
    });

    it('returns JSON Schema inputSchema matching the wire format', () => {
        const svc = makeService();
        const preview = svc.buildToolsPreview();
        const ask = preview.tools.find((t) => t.name === 'ask');
        expect(ask.inputSchema.type).toBe('object');
        expect(ask.inputSchema.properties.question.type).toBe('string');
        expect(ask.inputSchema.required).toEqual(['question']);
        const getCollections = preview.tools.find((t) => t.name === 'get_collections');
        expect(getCollections.inputSchema.type).toBe('object');
        expect(getCollections.inputSchema.properties).toEqual({});
    });
});

describe('McpService get_image_analysis', () => {
    beforeEach(() => {
        Object.keys(registered).forEach((k) => delete registered[k]);
    });

    it('get_image_analysis returns a text-JSON with description, table and linked_text_chunks', async () => {
        const analysis = {
            hash: 'h1',
            status: 'done',
            description: 'Eine Tabelle mit Umsätzen.',
            isTable: true,
            tableJson: { title: 'Q1', headers: ['Spalte'], rows: [['1']] },
            linkedTextIds: ['uuid-1'],
            model: 'llama3.2-vision'
        };
        const store = makeAnalysisStore({ findByHash: vi.fn().mockResolvedValue(analysis) });
        const retrieve = vi.fn().mockResolvedValue([
            { id: 'uuid-1', payload: { text: 'Absatztext.', path: 'docs/a.pdf', page_numbers: [2] } }
        ]);
        const svc = makeServiceWithAnalysis(makeImages(), store, { retrieve });
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(store.findByHash).toHaveBeenCalledWith('h1');
        expect(retrieve).toHaveBeenCalledWith('docs', { ids: ['uuid-1'], with_payload: true, with_vector: false });
        expect(res.isError).toBeUndefined();
        const payload = JSON.parse(res.content[0].text);
        expect(payload.hash).toBe('h1');
        expect(payload.description).toBe('Eine Tabelle mit Umsätzen.');
        expect(payload.isTable).toBe(true);
        expect(payload.table).toEqual({ title: 'Q1', headers: ['Spalte'], rows: [['1']] });
        expect(payload.model).toBe('llama3.2-vision');
        expect(payload.linked_text_chunks).toEqual([{ path: 'docs/a.pdf', page: 2, text: 'Absatztext.' }]);
    });

    it('get_image_analysis returns isError for an unknown hash', async () => {
        const store = makeAnalysisStore();
        const svc = makeServiceWithAnalysis(makeImages(), store);
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'nope' });

        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('nicht gefunden');
    });

    it('get_image_analysis reports a not-done status without JSON payload', async () => {
        const store = makeAnalysisStore({
            findByHash: vi.fn().mockResolvedValue({ hash: 'h1', status: 'pending', description: null, error: null })
        });
        const svc = makeServiceWithAnalysis(makeImages(), store);
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(res.isError).toBe(false);
        expect(res.content[0].text).toContain('pending');
    });

    it('get_image_analysis includes the error message for a failed analysis', async () => {
        const store = makeAnalysisStore({
            findByHash: vi.fn().mockResolvedValue({ hash: 'h1', status: 'error', description: null, error: 'Vision-Call fehlgeschlagen' })
        });
        const svc = makeServiceWithAnalysis(makeImages(), store);
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(res.isError).toBe(false);
        expect(res.content[0].text).toContain('error');
        expect(res.content[0].text).toContain('Vision-Call fehlgeschlagen');
    });

    it('get_image_analysis returns an empty linked_text_chunks list without a retrieve call when linked_text_ids is empty', async () => {
        const store = makeAnalysisStore({
            findByHash: vi.fn().mockResolvedValue({ hash: 'h1', status: 'done', description: 'x', isTable: false, tableJson: null, linkedTextIds: [], model: null })
        });
        const retrieve = vi.fn();
        const svc = makeServiceWithAnalysis(makeImages(), store, { retrieve });
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(retrieve).not.toHaveBeenCalled();
        const payload = JSON.parse(res.content[0].text);
        expect(payload.linked_text_chunks).toEqual([]);
    });

    it('get_image_analysis skips orphaned chunk ids and degrades gracefully on retrieve errors', async () => {
        const store = makeAnalysisStore({
            findByHash: vi.fn().mockResolvedValue({ hash: 'h1', status: 'done', description: 'x', isTable: false, tableJson: null, linkedTextIds: ['uuid-1', 'uuid-2'], model: null })
        });
        const retrieve = vi.fn().mockRejectedValue(new Error('qdrant down'));
        const svc = makeServiceWithAnalysis(makeImages(), store, { retrieve });
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(res.isError).toBeUndefined();
        const payload = JSON.parse(res.content[0].text);
        expect(payload.linked_text_chunks).toEqual([]);
    });

    it('get_image_analysis returns isError when no imageAnalysisStore is injected', async () => {
        const svc = makeServiceWithImages(makeImages());
        svc.createServer();

        const res = await registered.get_image_analysis.handler({ hash: 'h1' });

        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('nicht verfügbar');
    });
});

describe('McpService list_images analysis status', () => {
    beforeEach(() => {
        Object.keys(registered).forEach((k) => delete registered[k]);
    });

    it('list_images appends the analysis status per image', async () => {
        const images = makeImages([
            { hash: 'h1', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 48000, width: 100, height: 50, page: 1, caption: null },
            { hash: 'h2', name: 'image_2.png', mimeType: 'image/png', sizeBytes: 24000, width: 80, height: 40, page: 2, caption: null }
        ]);
        const store = makeAnalysisStore({
            listStatuses: vi.fn().mockResolvedValue(new Map([['h1', 'done'], ['h2', 'error']]))
        });
        const svc = makeServiceWithAnalysis(images, store);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(store.listStatuses).toHaveBeenCalledWith(['h1', 'h2']);
        expect(res.isError).not.toBe(true);
        expect(res.content[0].text).toContain('Analyse: done');
        expect(res.content[0].text).toContain('Analyse: error');
    });

    it('list_images marks images without an analysis row as none', async () => {
        const images = makeImages([
            { hash: 'h1', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 48000, width: 100, height: 50, page: 1, caption: null }
        ]);
        const store = makeAnalysisStore({ listStatuses: vi.fn().mockResolvedValue(new Map()) });
        const svc = makeServiceWithAnalysis(images, store);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(res.content[0].text).toContain('Analyse: none');
    });

    it('list_images keeps the old shape when no imageAnalysisStore is injected', async () => {
        const images = makeImages([
            { hash: 'h1', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 48000, width: 100, height: 50, page: 1, caption: null }
        ]);
        const svc = makeServiceWithImages(images);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(res.content[0].text).not.toContain('Analyse:');
    });

    it('list_images degrades gracefully when listStatuses fails', async () => {
        const images = makeImages([
            { hash: 'h1', name: 'image_1.png', mimeType: 'image/png', sizeBytes: 48000, width: 100, height: 50, page: 1, caption: null }
        ]);
        const store = makeAnalysisStore({ listStatuses: vi.fn().mockRejectedValue(new Error('db down')) });
        const svc = makeServiceWithAnalysis(images, store);
        svc.createServer();

        const res = await registered.list_images.handler({ source: 'a.md' });

        expect(res.isError).not.toBe(true);
        expect(res.content[0].text).not.toContain('Analyse:');
    });
});
