import { describe, it, expect, beforeEach, vi } from 'vitest';

const axiosMock = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('axios', () => ({ default: axiosMock }));

import { LlmStatusService } from '../src/Services/LlmStatusService.js';

const BASE = 'http://llm:8080/v1';

function makeConfig(group, llm = {}) {
    const listeners = new Map();
    return {
        [group]: {
            api: 'openai',
            url: BASE,
            model: 'loaded',
            key: 'secret-key',
            statusPollIntervalSec: 30,
            ...llm
        },
        on: (event, fn) => { listeners.set(event, fn); },
        off: (event) => { listeners.delete(event); },
        emit: (event, payload) => { listeners.get(event)?.(payload); }
    };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function okResponse(data) {
    return { status: 200, data };
}

describe('LlmStatusService', () => {
    beforeEach(() => {
        axiosMock.get.mockReset();
        axiosMock.get.mockImplementation(() =>
            Promise.resolve(okResponse({ data: [{ id: 'loaded' }, { id: 'unsloth/gemma-3-27b-it-GGUF' }] }))
        );
    });

    it('polls the /models endpoint and aggregates the result', async () => {
        const svc = new LlmStatusService({ config: makeConfig('chat'), group: 'chat' });
        const status = await svc.poll();

        expect(axiosMock.get).toHaveBeenCalledTimes(1);
        expect(axiosMock.get.mock.calls[0][0]).toBe(`${BASE}/models`);
        expect(status.configured).toBe(true);
        expect(status.reachable).toBe(true);
        expect(status.api).toBe('openai');
        expect(status.url).toBe(BASE);
        expect(status.model).toBe('loaded');
        expect(status.modelFound).toBe(true);
        expect(status.checkedAt).toBeTruthy();
        expect(status.endpoints.models.ok).toBe(true);
    });

    it('sends the Bearer key as Authorization header when configured', async () => {
        const svc = new LlmStatusService({ config: makeConfig('chat'), group: 'chat' });
        await svc.poll();
        expect(axiosMock.get.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer secret-key' });
    });

    it('sends no Authorization header without a key', async () => {
        const svc = new LlmStatusService({ config: makeConfig('vision', { key: '' }), group: 'vision' });
        await svc.poll();
        expect(axiosMock.get.mock.calls[0][1].headers).toEqual({});
    });

    it('polls /api/tags for the ollama backend', async () => {
        axiosMock.get.mockImplementation(() =>
            Promise.resolve(okResponse({ models: [{ name: 'llama3.1:latest' }, { name: 'other:latest' }] }))
        );
        const svc = new LlmStatusService({
            config: makeConfig('chat', { api: 'ollama', model: 'llama3.1' }),
            group: 'chat'
        });
        const status = await svc.poll();

        expect(axiosMock.get.mock.calls[0][0]).toBe(`${BASE}/api/tags`);
        expect(status.reachable).toBe(true);
        expect(status.modelFound).toBe(true);
    });

    it('reports modelFound=false when the model is missing from the list', async () => {
        axiosMock.get.mockImplementation(() =>
            Promise.resolve(okResponse({ data: [{ id: 'some-other-model' }] }))
        );
        const svc = new LlmStatusService({ config: makeConfig('chat'), group: 'chat' });
        const status = await svc.poll();

        expect(status.reachable).toBe(true);
        expect(status.modelFound).toBe(false);
    });

    it('marks the instance unreachable and modelFound=null when /models fails', async () => {
        axiosMock.get.mockRejectedValue({
            response: { status: 503, data: { detail: 'Models not yet loaded' } },
            message: 'Request failed with status code 503'
        });
        const svc = new LlmStatusService({ config: makeConfig('chat'), group: 'chat' });
        const status = await svc.poll();

        expect(status.reachable).toBe(false);
        expect(status.modelFound).toBeNull();
        expect(status.endpoints.models.ok).toBe(false);
        expect(status.endpoints.models.error).toBe('Models not yet loaded');
    });

    it('does not poll when no URL is configured', async () => {
        const svc = new LlmStatusService({ config: makeConfig('chat', { url: '' }), group: 'chat' });
        svc.start();
        await flush();
        expect(axiosMock.get).not.toHaveBeenCalled();
        expect(svc.getStatus().configured).toBe(false);
        svc.stop();
    });

    it('polls immediately on start and on the configured interval', async () => {
        vi.useFakeTimers();
        try {
            const svc = new LlmStatusService({ config: makeConfig('chat', { statusPollIntervalSec: 30 }), group: 'chat' });
            svc.start();
            await vi.advanceTimersByTimeAsync(0);
            expect(axiosMock.get).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(30 * 1000);
            expect(axiosMock.get).toHaveBeenCalledTimes(2);
            svc.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('restarts polling when the group config changes', async () => {
        const config = makeConfig('vision');
        const svc = new LlmStatusService({ config, group: 'vision' });
        svc.start();
        await flush();
        expect(axiosMock.get).toHaveBeenCalledTimes(1);

        config.vision.url = 'http://other:9999';
        config.emit('change', { changed: ['vision'] });
        await flush();
        expect(axiosMock.get).toHaveBeenCalledTimes(2);
        expect(svc.getStatus().url).toBe('http://other:9999');
        svc.stop();
    });

    it('ignores config changes of other groups', async () => {
        const config = makeConfig('chat');
        const svc = new LlmStatusService({ config, group: 'chat' });
        svc.start();
        await flush();
        expect(axiosMock.get).toHaveBeenCalledTimes(1);

        config.emit('change', { changed: ['vision'] });
        await flush();
        expect(axiosMock.get).toHaveBeenCalledTimes(1);
        svc.stop();
    });

    it('stop() clears the timer and the config listener', async () => {
        vi.useFakeTimers();
        try {
            const config = makeConfig('chat');
            const svc = new LlmStatusService({ config, group: 'chat' });
            svc.start();
            await vi.advanceTimersByTimeAsync(0);
            expect(axiosMock.get).toHaveBeenCalledTimes(1);

            svc.stop();
            await vi.advanceTimersByTimeAsync(60 * 1000);
            expect(axiosMock.get).toHaveBeenCalledTimes(1);

            config.emit('change', { changed: ['chat'] });
            await vi.advanceTimersByTimeAsync(0);
            expect(axiosMock.get).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
