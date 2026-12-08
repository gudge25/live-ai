import { fetchWithTimeout, FetchTimeoutError } from '../http.js';
import type { Logger } from '../logger.js';

export interface SummaryOptions {
  apiKey: string;
  model: string;
  systemPrompt: string;
  timeoutMs: number;
}

/** Resolves to the summary text, or `undefined` if the call failed for any reason. */
export type SummaryClient = (transcriptText: string, log: Logger) => Promise<string | undefined>;

const ENDPOINT = 'https://llm-gateway.assemblyai.com/v1/chat/completions';
const MODELS_ENDPOINT = 'https://llm-gateway.assemblyai.com/v1/models';
const TEMPERATURE = 0.3;
const ERROR_BODY_MAX = 500;

/**
 * Some models (e.g. claude-haiku-5-5) reject `temperature` with a 400. The public models list
 * names the parameters each model accepts; look it up once. If the lookup fails, leave
 * temperature out: every model accepts a request without it.
 */
async function supportsTemperature(model: string, timeoutMs: number): Promise<boolean> {
  try {
    const { res, text } = await fetchWithTimeout(MODELS_ENDPOINT, { method: 'GET' }, timeoutMs);
    if (!res.ok) return false;
    const data = (JSON.parse(text) as { data?: { id?: string; supported_parameters?: string[] }[] }).data;
    return data?.find((m) => m.id === model)?.supported_parameters?.includes('temperature') ?? false;
  } catch {
    return false;
  }
}

/** Factory that binds the API key and model settings; the key never leaves the server. */
export function summaryClientFactory(o: SummaryOptions): SummaryClient {
  let temperatureOk: Promise<boolean> | undefined;
  return async (transcriptText, log) => {
    temperatureOk ??= supportsTemperature(o.model, o.timeoutMs);
    const withTemperature = await temperatureOk;
    let res: Response;
    let text: string;
    try {
      ({ res, text } = await fetchWithTimeout(
        ENDPOINT,
        {
          method: 'POST',
          headers: { authorization: o.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: o.model,
            messages: [
              { role: 'system', content: o.systemPrompt },
              { role: 'user', content: transcriptText },
            ],
            ...(withTemperature ? { temperature: TEMPERATURE } : {}),
            max_tokens: 200,
          }),
        },
        o.timeoutMs,
      ));
    } catch (e) {
      if (e instanceof FetchTimeoutError) {
        log.warn({ timeoutMs: o.timeoutMs }, 'AAI LLM Gateway: summary request timed out');
      } else {
        log.warn({ err: e }, 'AAI LLM Gateway: summary request errored');
      }
      return undefined;
    }
    if (!res.ok) {
      log.warn({ status: res.status, body: text.slice(0, ERROR_BODY_MAX) }, 'AAI LLM Gateway: summary request failed');
      return undefined;
    }
    let content: unknown;
    try {
      content = (JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    } catch (e) {
      log.warn({ err: e }, 'AAI LLM Gateway: summary response was not valid JSON');
      return undefined;
    }
    if (typeof content !== 'string' || !content) {
      log.warn({}, 'AAI LLM Gateway: summary response missing content');
      return undefined;
    }
    return content;
  };
}
