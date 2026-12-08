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

  it('omits temperature while the models lookup fails, warns, and retries after the backoff', async () => {
    vi.useFakeTimers();
    let modelsUp = false;
    const chatResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url !== MODELS_URL) return chatResponse();
      if (!modelsUp) return new Response('boom', { status: 500 });
      return modelsResponse(['max_tokens', 'temperature']);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();
    const bodyOf = (i: number) => JSON.parse(fetchMock.mock.calls.filter(([u]) => u !== MODELS_URL)[i]![1]!.body as string);
    const lookups = () => fetchMock.mock.calls.filter(([u]) => u === MODELS_URL).length;

    await client('a', log);
    await client('b', log); // inside the backoff: no new lookup
    expect(lookups()).toBe(1);
    expect(bodyOf(0)).not.toHaveProperty('temperature');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ status: 500 }), expect.stringMatching(/models lookup failed/));

    modelsUp = true;
    vi.advanceTimersByTime(61_000);
    await client('c', log);
    expect(lookups()).toBe(2);
    expect(bodyOf(2)).toMatchObject({ temperature: 0.3 });

    await client('d', log); // definitive answer is cached
    expect(lookups()).toBe(2);
    vi.useRealTimers();
  });

  it('does not log the error body, which could echo the transcript', async () => {
    globalThis.fetch = fetchMockOf(
      async () => new Response(JSON.stringify({ error: { message: 'bad param' }, echo: 'secret transcript' }), { status: 400 }),
    ) as unknown as typeof fetch;
    const { log, warn } = fakeLog();

    await summaryClientFactory(opts)('text', log);

    expect(warn).toHaveBeenCalledWith({ status: 400, message: 'bad param' }, expect.any(String));
  });

  it('returns undefined and logs a warning on a non-2xx response', async () => {
    globalThis.fetch = fetchMockOf(async () => new Response(JSON.stringify({ message: 'nope' }), { status: 400 })) as unknown as typeof fetch;
    const client = summaryClientFactory(opts);
    const { log, warn } = fakeLog();

    expect(await client('text', log)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ status: 400, message: 'nope' }), expect.any(String));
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
