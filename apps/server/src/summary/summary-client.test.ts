import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../logger.js';
import { summaryClientFactory } from './summary-client.js';

const opts = { apiKey: 'aai-key-123', model: 'qwen3.5-4b-32k-fast', systemPrompt: 'Summarize briefly.', timeoutMs: 5000 };

function fakeLog() {
  const warn = vi.fn();
  return { log: { warn } as unknown as Logger, warn };
}

const MODELS_URL = 'https://llm-gateway.assemblyai.com/v1/models';
const modelsResponse = (params: string[]) =>
  new Response(JSON.stringify({ data: [{ id: 'qwen3.5-4b-32k-fast', supported_parameters: params }] }), { status: 200 });

/** Answers the models lookup with a model that accepts temperature, and everything else with `impl`. */
const fetchMockOf = (impl: (url: string, init?: RequestInit) => Promise<Response>, params = ['max_tokens', 'temperature']) =>
  vi.fn(async (url: string, init?: RequestInit) => (url === MODELS_URL ? modelsResponse(params) : impl(url, init)));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('summaryClientFactory', () => {
  it('sends the raw API key (no Bearer prefix) and returns the completion text', async () => {
    const fetchMock = fetchMockOf(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Short summary.' } }] }), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log } = fakeLog();

    const summary = await client('Agent: hi\nCaller: hello', log);

    expect(summary).toBe('Short summary.');
    const [url, init] = fetchMock.mock.calls.find(([u]) => u !== MODELS_URL)!;
    expect(url).toBe('https://llm-gateway.assemblyai.com/v1/chat/completions');
    expect(init!.headers).toMatchObject({ authorization: 'aai-key-123' });
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({
      model: 'qwen3.5-4b-32k-fast',
      messages: [
        { role: 'system', content: 'Summarize briefly.' },
        { role: 'user', content: 'Agent: hi\nCaller: hello' },
      ],
      temperature: 0.3,
      max_tokens: 200,
    });
  });

  it('omits temperature when the model does not list it as supported', async () => {
    const fetchMock = fetchMockOf(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }), ['max_tokens']);
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { log } = fakeLog();

    await summaryClientFactory(opts)('text', log);

    const [, init] = fetchMock.mock.calls.find(([u]) => u !== MODELS_URL)!;
    expect(JSON.parse(init!.body as string)).not.toHaveProperty('temperature');
  });

  it('omits temperature when the models lookup fails, and looks the model up only once', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === MODELS_URL ? new Response('boom', { status: 500 }) : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log } = fakeLog();

    await client('a', log);
    await client('b', log);

    const chat = fetchMock.mock.calls.filter(([u]) => u !== MODELS_URL);
    expect(chat).toHaveLength(2);
    expect(JSON.parse(chat[0]![1]!.body as string)).not.toHaveProperty('temperature');
    expect(fetchMock.mock.calls.filter(([u]) => u === MODELS_URL)).toHaveLength(1);
  });

  it('returns undefined and logs a warning on a non-2xx response', async () => {
    globalThis.fetch = fetchMockOf(async () => new Response(JSON.stringify({ message: 'nope' }), { status: 400 })) as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();

    expect(await client('text', log)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ status: 400, body: expect.stringContaining('nope') }), expect.any(String));
  });

  it('returns undefined and logs a warning on timeout', async () => {
    globalThis.fetch = fetchMockOf(async () => {
      throw new DOMException('aborted', 'TimeoutError');
    }) as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();

    expect(await client('text', log)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 5000 }), expect.stringMatching(/timed out/));
  });

  it('returns undefined and logs a warning on a network error', async () => {
    globalThis.fetch = fetchMockOf(async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();

    expect(await client('text', log)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringMatching(/errored/));
  });

  it('returns undefined and logs a warning when the response has no content', async () => {
    globalThis.fetch = fetchMockOf(async () => new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 })) as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();

    expect(await client('text', log)).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
