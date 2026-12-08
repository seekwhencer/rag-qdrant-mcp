import { describe, it, expect, beforeEach, vi } from 'vitest';

const axiosMock = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('axios', () => ({ default: axiosMock }));

import {
    VisionService,
    buildAnalysisPrompt,
    parseAnalysis,
    tableToMarkdown
} from '../src/Services/VisionService.js';

const BASE = 'http://vision:11434';

function openaiResponse(content) {
    return { status: 200, data: { choices: [{ message: { content } }] } };
}

function ollamaResponse(content) {
    return { status: 200, data: { message: { content } } };
}

function makeService(overrides = {}) {
    return new VisionService({
        api: 'openai',
        url: BASE,
        model: 'llava-v1.6',
        key: 'secret-key',
        ...overrides
    });
}

describe('VisionService', () => {
    beforeEach(() => {
        axiosMock.post.mockReset();
    });

    describe('describeStructured (openai)', () => {
        it('posts to /chat/completions with response_format json_object', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            const result = await makeService().describeStructured('data:image/png;base64,AAA');

            expect(result).toBe('{"description":"ok"}');
            const [url, body] = axiosMock.post.mock.calls[0];
            expect(url).toBe(`${BASE}/chat/completions`);
            expect(body.model).toBe('llava-v1.6');
            expect(body.response_format).toEqual({ type: 'json_object' });
            expect(body.temperature).toBe(0);
            expect(body.max_tokens).toBe(1024);
        });

        it('sends text + image content parts like describe()', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService().describeStructured('data:image/png;base64,AAA', {
                context: { path: 'report.pdf', page: 3, caption: 'Tabelle 1' }
            });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.messages).toEqual([
                {
                    role: 'user',
                    content: [
                        {
                            type: 'text',
                            text: expect.stringContaining('Kontext: Datei "report.pdf", Seite 3, Caption "Tabelle 1".')
                        },
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }
                    ]
                }
            ]);
        });

        it('sends the Bearer key as Authorization header, timeout and abort signal', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            const svc = makeService({ analysisTimeoutSec: 30 });
            const controller = new AbortController();
            await svc.describeStructured('img.png', { signal: controller.signal });

            const [, , opts] = axiosMock.post.mock.calls[0];
            expect(opts.headers).toEqual({ Authorization: 'Bearer secret-key' });
            expect(opts.timeout).toBe(30 * 1000);
            expect(opts.signal).toBe(controller.signal);
        });

        it('sends no Authorization header without a key', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService({ key: '' }).describeStructured('img.png');

            expect(axiosMock.post.mock.calls[0][2].headers).toEqual({});
        });
    });

    describe('describeStructured (ollama)', () => {
        it('posts to /api/chat with format json, stream false and num_predict', async () => {
            axiosMock.post.mockResolvedValue(ollamaResponse('{"description":"ok"}'));
            const svc = makeService({ api: 'ollama', analysisMaxTokens: 512 });
            const result = await svc.describeStructured('data:image/png;base64,AAA');

            expect(result).toBe('{"description":"ok"}');
            const [url, body] = axiosMock.post.mock.calls[0];
            expect(url).toBe(`${BASE}/api/chat`);
            expect(body.model).toBe('llava-v1.6');
            expect(body.format).toBe('json');
            expect(body.stream).toBe(false);
            expect(body.options).toEqual({ temperature: 0, num_predict: 512 });
            expect(body.messages[0].images).toEqual(['AAA']);
        });
    });

    describe('describeStructured (detail-level)', () => {
        it('standard schickt den Basis-Prompt ohne Zusatz und ungeändertes max_tokens', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService().describeStructured('img.png', { detail: 'standard' });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.max_tokens).toBe(1024);
            expect(body.messages[0].content[0].text).not.toContain('Detailgrad');
        });

        it('detailed: hängt den Prompt-Zusatz an und nutzt analysisMaxTokensDetailed (Default 2048)', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService().describeStructured('img.png', { detail: 'detailed' });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.max_tokens).toBe(2048);
            expect(body.messages[0].content[0].text).toContain('Detailgrad: AUSFÜHRLICH');
        });

        it('exhaustive: nutzt analysisMaxTokensExhaustive (Default 4096) und den Maximal-Zusatz', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService().describeStructured('img.png', { detail: 'exhaustive' });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.max_tokens).toBe(4096);
            expect(body.messages[0].content[0].text).toContain('Detailgrad: SEHR AUSFÜHRLICH');
        });

        it('detailed/exhaustive nutzen ihre eigenen konfigurierten Max-Token-Felder', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            const svc = makeService({ analysisMaxTokens: 500, analysisMaxTokensDetailed: 1500, analysisMaxTokensExhaustive: 6000 });

            await svc.describeStructured('img.png', { detail: 'detailed' });
            expect(axiosMock.post.mock.calls[0][1].max_tokens).toBe(1500);

            await svc.describeStructured('img.png', { detail: 'exhaustive' });
            expect(axiosMock.post.mock.calls[1][1].max_tokens).toBe(6000);

            await svc.describeStructured('img.png');
            expect(axiosMock.post.mock.calls[2][1].max_tokens).toBe(500);
        });

        it('unbekannter Detailgrad fällt auf standard zurück', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService().describeStructured('img.png', { detail: 'ultra' });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.max_tokens).toBe(1024);
            expect(body.messages[0].content[0].text).not.toContain('Detailgrad');
        });

        it('ollama: nutzt das konfigurierte Exhaustive-Limit und hängt den Zusatz an den Prompt', async () => {
            axiosMock.post.mockResolvedValue(ollamaResponse('{"description":"ok"}'));
            const svc = makeService({ api: 'ollama', analysisMaxTokens: 512, analysisMaxTokensExhaustive: 1024 });
            await svc.describeStructured('img.png', { detail: 'exhaustive' });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.options.num_predict).toBe(1024);
            expect(body.messages[0].content).toContain('Detailgrad: SEHR AUSFÜHRLICH');
        });
    });

    describe('prompt rendering', () => {
        it('renders the context line from the context', () => {
            const prompt = buildAnalysisPrompt({
                context: { path: 'report.pdf', page: 3, caption: 'Tabelle 1' }
            });

            expect(prompt).toContain('Kontext: Datei "report.pdf", Seite 3, Caption "Tabelle 1".');
            expect(prompt).toContain('"is_table"');
            expect(prompt).toContain('Regeln:');
        });

        it('omits the context when includeContext=false', () => {
            const prompt = buildAnalysisPrompt({
                includeContext: false,
                context: { path: 'report.pdf', page: 3, caption: 'Tabelle 1' }
            });

            expect(prompt).not.toContain('Kontext:');
            expect(prompt).not.toContain('report.pdf');
            expect(prompt).toContain('"is_table"');
            expect(prompt).toContain('Regeln:');
        });

        it('uses the tables[] variant for multipleTables', () => {
            const prompt = buildAnalysisPrompt({ multipleTables: true });

            expect(prompt).toContain('"tables"');
            expect(prompt).not.toContain('Nur eine Tabelle pro Bild');
        });

        it('honors a prompt override with placeholders', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('{"description":"ok"}'));
            await makeService({ analysisPrompt: 'Custom: {path}' }).describeStructured('img.png', {
                context: { path: 'f.pdf' }
            });

            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.messages[0].content[0].text).toBe('Custom: f.pdf');
        });
    });

    describe('parseAnalysis', () => {
        it('parses valid JSON', () => {
            const result = parseAnalysis(JSON.stringify({
                description: 'Eine Tabelle.',
                is_table: true,
                table: { title: null, headers: ['A', 'B'], rows: [['1', '2']] }
            }));

            expect(result.description).toBe('Eine Tabelle.');
            expect(result.is_table).toBe(true);
            expect(result.table.rows).toEqual([['1', '2']]);
        });

        it('throws on invalid JSON', () => {
            expect(() => parseAnalysis('not json at all')).toThrow();
        });

        it('throws on schema violations', () => {
            expect(() => parseAnalysis(JSON.stringify({ description: '', is_table: false }))).toThrow();
            expect(() => parseAnalysis(JSON.stringify({ description: 'x' }))).toThrow();
            expect(() => parseAnalysis(JSON.stringify({ description: 'x', is_table: 'yes' }))).toThrow();
        });

        it('requires tables[] when multipleTables=true', () => {
            const result = parseAnalysis(
                JSON.stringify({ description: 'x', is_table: true, tables: [] }),
                { multipleTables: true }
            );
            expect(result.tables).toEqual([]);
            expect(() => parseAnalysis(
                JSON.stringify({ description: 'x', is_table: true }),
                { multipleTables: true }
            )).toThrow();
        });

        it('normalizes a table given as array-of-arrays (first row = headers)', () => {
            const result = parseAnalysis(JSON.stringify({
                description: 'x',
                is_table: true,
                table: [['H1', 'H2'], ['a', 'b'], ['c', 'd']]
            }));

            expect(result.table).toEqual({
                title: null,
                headers: ['H1', 'H2'],
                rows: [['a', 'b'], ['c', 'd']]
            });
        });
    });

    describe('tableToMarkdown', () => {
        it('renders headers, separator and rows', () => {
            expect(tableToMarkdown({ headers: ['H1', 'H2'], rows: [['a', 'b'], ['c', 'd']] }))
                .toBe('| H1 | H2 |\n|---|---|\n| a | b |\n| c | d |');
        });

        it('escapes pipes and newlines in cells', () => {
            expect(tableToMarkdown({ headers: ['A|B'], rows: [['x\ny']] }))
                .toBe('| A\\|B |\n|---|\n| x y |');
        });

        it('returns an empty string without headers', () => {
            expect(tableToMarkdown(null)).toBe('');
            expect(tableToMarkdown({ headers: [], rows: [['a']] })).toBe('');
        });
    });

    describe('describe (backward compatibility)', () => {
        it('still sends the plain prompt and returns the text', async () => {
            axiosMock.post.mockResolvedValue(openaiResponse('a cat'));
            const result = await makeService().describe('img.png', 'What is this?');

            expect(result).toBe('a cat');
            const [, body] = axiosMock.post.mock.calls[0];
            expect(body.messages[0].content[0]).toEqual({ type: 'text', text: 'What is this?' });
            expect(body.response_format).toBeUndefined();
        });
    });
});