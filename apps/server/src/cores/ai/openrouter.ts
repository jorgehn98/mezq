import { setTimeout as sleep } from 'node:timers/promises';
import { usdPerMillion } from './cost.ts';
import type { Profile } from './profiles.ts';

/**
 * The only place requests go (decision 0006): OpenRouter's EU in-region domain. It is a constant on
 * purpose: no setting, environment variable or test can point the gateway elsewhere. Tests swap the
 * `fetch` that carries the request, never the URL.
 */
export const OPENROUTER_BASE_URL = 'https://eu.openrouter.ai/api/v1';

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** The two operations, named as the generation record's `api_type` names them. */
export type Operation = 'embeddings' | 'completions';

const PATHS: Record<Operation, string> = { embeddings: '/embeddings', completions: '/chat/completions' };

/**
 * The `provider` object of every request (AI-D2): pinned to the profile's endpoint, no fallback to
 * another provider, zero data retention, no provider that stores or trains on data, only providers
 * that honour every parameter sent (so `dimensions` or a JSON schema is never silently dropped), and
 * no endpoint above the profile's prices.
 */
export function routing(profile: Profile) {
  return {
    only: [profile.endpoint],
    allow_fallbacks: false,
    zdr: true,
    data_collection: 'deny',
    require_parameters: true,
    max_price: { prompt: usdPerMillion(profile.maxPrice.prompt), completion: usdPerMillion(profile.maxPrice.completion) },
  } as const;
}

// Metadata OpenRouter returns is external input: before it reaches a URL or a row it must look like
// what it names (AI-D3). Anything else is stored as INVALID and never matches a profile.
const GENERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/;
const REGION = /^[a-z]{1,16}$/;
export const INVALID = 'invalid';

function checked(value: unknown, pattern: RegExp): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && pattern.test(value) ? value : INVALID;
}

/**
 * What became of one attempt, as far as the client can tell (AI-D5):
 * - `not_sent`: it never reached OpenRouter (connection refused, DNS) or OpenRouter turned it away
 *   with 429 before routing it; nothing ran and nothing was charged.
 * - `refused`: OpenRouter answered with another 4xx, or with 503 (no provider meets the routing
 *   requirements): it reached no provider.
 * - `unknown`: it was sent and no usable answer came back (timeout, 408, 5xx, a body that is not JSON
 *   or carries an error): it may have run and been charged.
 * - `answered`: a 200 with a JSON body that names its generation and model, both checked.
 */
export type Outcome =
  | { kind: 'not_sent'; code: 'rate_limited' | 'connect_failed' }
  | { kind: 'refused'; code: string }
  | { kind: 'unknown'; code: 'timeout' | 'request_timeout' | 'network' | 'server_error' | 'invalid_response' }
  | { kind: 'answered'; body: Record<string, unknown>; id: string; model: string };

// Errors undici raises before any byte of the request is written.
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function causeCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isTimeout = (error: unknown) => (error as Error | null)?.name === 'TimeoutError';

/** Releases the body of an answer that is not read, so its connection goes back to the pool. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export interface Client {
  /** POSTs `payload` (already serialized: its bytes are what ai.calls hashes). */
  send(operation: Operation, payload: string, timeoutMs: number): Promise<Outcome>;
  /** The generation record of `id`, once it names its provider and region; null if it never does. */
  generation(id: string, operation: Operation): Promise<Generation | null>;
}

export interface Generation {
  provider: string | null;
  model: string | null;
  region: string | null;
  /** `total_cost` in USD, as a float. */
  totalCost: unknown;
}

export interface ClientOptions {
  apiKey: string;
  fetch: Fetch;
  /** Tries of the generation lookup, which can trail the answer by a moment, the wait between them and each try's timeout. */
  lookupAttempts: number;
  lookupDelayMs: number;
  lookupTimeoutMs: number;
}

export function openRouterClient(options: ClientOptions): Client {
  const headers = { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' };

  function request(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    // A redirect would carry the request, and the key, to another URL: refuse it.
    return options.fetch(`${OPENROUTER_BASE_URL}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  }

  async function lookup(id: string, operation: Operation): Promise<Generation | null> {
    const response = await request(`/generation?id=${encodeURIComponent(id)}`, { method: 'GET', headers }, options.lookupTimeoutMs);
    if (response.status !== 200) {
      await discard(response);
      return null;
    }
    const body: unknown = await response.json();
    const data = isObject(body) && isObject(body.data) ? body.data : null;
    // Another generation's record, or another operation's, is no evidence for this answer.
    if (data === null || data.id !== id || data.api_type !== operation) return null;
    // Provider and region are filled in after the record appears: until then, not yet available.
    if (data.provider_name == null || data.data_region == null) return null;
    return {
      provider: checked(data.provider_name, PROVIDER),
      model: checked(data.model, MODEL),
      region: checked(data.data_region, REGION),
      totalCost: data.total_cost,
    };
  }

  return {
    async send(operation, payload, timeoutMs) {
      let response: Response;
      try {
        response = await request(PATHS[operation], { method: 'POST', headers, body: payload }, timeoutMs);
      } catch (error) {
        if (isTimeout(error)) return { kind: 'unknown', code: 'timeout' };
        const code = causeCode(error);
        return code !== undefined && CONNECT_ERRORS.has(code) ? { kind: 'not_sent', code: 'connect_failed' } : { kind: 'unknown', code: 'network' };
      }
      // Status codes of docs/api_reference/errors-and-debugging (AI-D5).
      if (response.status !== 200) {
        await discard(response);
        if (response.status === 429) return { kind: 'not_sent', code: 'rate_limited' };
        if (response.status === 503) return { kind: 'refused', code: 'no_route' };
        if (response.status === 408) return { kind: 'unknown', code: 'request_timeout' };
        if (response.status >= 400 && response.status < 500) return { kind: 'refused', code: `http_${response.status}` };
        return { kind: 'unknown', code: 'server_error' };
      }
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        return { kind: 'unknown', code: isTimeout(error) ? 'timeout' : 'network' };
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { kind: 'unknown', code: 'invalid_response' };
      }
      // A provider error after the headers went out arrives as a 200 whose body is an error.
      if (!isObject(body) || 'error' in body || typeof body.id !== 'string' || typeof body.model !== 'string') {
        return { kind: 'unknown', code: 'invalid_response' };
      }
      return { kind: 'answered', body, id: checked(body.id, GENERATION_ID) as string, model: checked(body.model, MODEL) as string };
    },

    async generation(id, operation) {
      // An id that does not look like one never goes into a URL.
      if (id === INVALID) return null;
      for (let attempt = 1; attempt <= options.lookupAttempts; attempt++) {
        if (attempt > 1) await sleep(options.lookupDelayMs * (attempt - 1));
        try {
          const found = await lookup(id, operation);
          if (found !== null) return found;
        } catch {
          // A timeout or a broken body counts as a record not yet there.
        }
      }
      return null;
    },
  };
}

/**
 * Why an answer cannot be used (AI-D2), or null when its route is the profile's: the model in the
 * answer and in the generation record are accepted ids, the provider is an accepted one and the
 * request went through the EU region.
 */
export function routeProblem(profile: Profile, answeredModel: string, generation: Generation | null): string | null {
  if (generation === null) return 'route_unverified';
  if (generation.region !== 'europe') return 'region_not_accepted';
  if (generation.provider === null || !profile.acceptedProviders.includes(generation.provider)) return 'provider_not_accepted';
  if (!profile.acceptedModels.includes(answeredModel) || generation.model === null || !profile.acceptedModels.includes(generation.model)) {
    return 'model_not_accepted';
  }
  return null;
}