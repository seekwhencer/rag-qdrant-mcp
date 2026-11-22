import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const registered = vi.hoisted(() => ({}));

vi.mock('@modelcontextprotocol/server', () => ({
    McpServer: vi.fn().mockImplementation(() => ({
        registerTool: vi.fn((name, config, handler) => {
            registered[name] = { config, handler };
        })
    }))
}));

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

describe('McpService', () => {
    beforeEach(() => {
        Object.keys(registered).forEach((k) => delete registered[k]);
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

    it('registers all 5 tools when images is injected', () => {
        const svc = makeServiceWithImages(makeImages());
        svc.createServer();
        expect(Object.keys(registered).sort()).toEqual(['ask', 'get_collections', 'get_image', 'list_images', 'search']);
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
