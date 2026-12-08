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
const ERROR_MESSAGE_MAX = 200;
/** After a failed models lookup, wait this long before asking again. */
const LOOKUP_RETRY_MS = 60_000;

/**
 * Some models (e.g. claude-haiku-5-5) reject `temperature` with a 400. The public models list
 * names the parameters each model accepts. Resolves to true/false when the list answers
 * definitively (a model missing from the list counts as "not supported"), or `undefined` when
 * the lookup itself failed, so the caller can retry later.
 */
async function supportsTemperature(model: string, timeoutMs: number, log: Logger): Promise<boolean | undefined> {
  try {
    const { res, text } = await fetchWithTimeout(MODELS_ENDPOINT, { method: 'GET' }, timeoutMs);
    if (!res.ok) {
      log.warn({ status: res.status }, 'AAI LLM Gateway: models lookup failed, omitting temperature for now');
      return undefined;
    }
    const data = (JSON.parse(text) as { data?: { id?: string; supported_parameters?: string[] }[] }).data;
    return data?.find((m) => m.id === model)?.supported_parameters?.includes('temperature') ?? false;
  } catch (e) {
    log.warn({ err: e }, 'AAI LLM Gateway: models lookup errored, omitting temperature for now');
    return undefined;
  }
}

/**
 * Only the gateway's error `message` is logged, never the whole body: a body could echo request
 * content, and the request contains the call transcript.
 */
function errorMessage(body: string): string | undefined {
  try {
    const j = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } | string };
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message);
    return typeof m === 'string' ? m.slice(0, ERROR_MESSAGE_MAX) : undefined;
  } catch {
    return undefined;
  }
}

/** Factory that binds the API key and model settings; the key never leaves the server. */
export function summaryClientFactory(o: SummaryOptions): SummaryClient {
  let known: boolean | undefined; // definitive lookup result, cached for the life of the process
  let retryAt = 0; // earliest time to repeat a failed lookup
  return async (transcriptText, log) => {
    if (known === undefined && Date.now() >= retryAt) {
      known = await supportsTemperature(o.model, o.timeoutMs, log);
      if (known === undefined) retryAt = Date.now() + LOOKUP_RETRY_MS;
    }
    const withTemperature = known === true;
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
      log.warn({ status: res.status, message: errorMessage(text) }, 'AAI LLM Gateway: summary request failed');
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
