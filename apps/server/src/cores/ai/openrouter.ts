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

/**
 * What became of one attempt, as far as the client can tell (AI-D5):
 * - `not_sent`: it never reached OpenRouter (connection refused, DNS) or OpenRouter turned it away
 *   with 429 before routing it; nothing ran and nothing was charged.
 * - `refused`: OpenRouter answered with another 4xx: no eligible route, no credit, a bad parameter.
 * - `unknown`: it was sent and no usable answer came back (timeout, 5xx, a body that is not JSON or
 *   lacks the generation id): it may have run and been charged.
 * - `answered`: a 200 with a JSON body that names its generation.
 */
export type Outcome =
  | { kind: 'not_sent'; code: 'rate_limited' | 'connect_failed' }
  | { kind: 'refused'; code: string }
  | { kind: 'unknown'; code: 'timeout' | 'network' | 'server_error' | 'invalid_response' }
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

export interface Client {
  /** POSTs `body` (already serialized: its bytes are what ai.calls hashes) to `path`. */
  send(path: '/embeddings' | '/chat/completions', body: string): Promise<Outcome>;
  /** The generation record OpenRouter keeps for `id`: the provider, model and region that served it. */
  generation(id: string): Promise<Generation | null>;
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
  timeoutMs: number;
  /** Tries of the generation lookup, which can trail the answer by a moment. */
  lookupAttempts: number;
  lookupDelayMs: number;
}

export function openRouterClient(options: ClientOptions): Client {
  const headers = { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' };

  async function request(path: string, init: RequestInit): Promise<Response> {
    // A redirect would carry the request, and the key, to another URL: refuse it.
    return options.fetch(`${OPENROUTER_BASE_URL}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs) });
  }

  return {
    async send(path, payload) {
      let response: Response;
      let text: string;
      try {
        response = await request(path, { method: 'POST', headers, body: payload });
      } catch (error) {
        if ((error as Error | null)?.name === 'TimeoutError') return { kind: 'unknown', code: 'timeout' };
        const code = causeCode(error);
        return code !== undefined && CONNECT_ERRORS.has(code) ? { kind: 'not_sent', code: 'connect_failed' } : { kind: 'unknown', code: 'network' };
      }
      try {
        text = await response.text();
      } catch (error) {
        return { kind: 'unknown', code: (error as Error | null)?.name === 'TimeoutError' ? 'timeout' : 'network' };
      }
      if (response.status === 429) return { kind: 'not_sent', code: 'rate_limited' };
      if (response.status >= 400 && response.status < 500) return { kind: 'refused', code: `http_${response.status}` };
      if (response.status !== 200) return { kind: 'unknown', code: 'server_error' };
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
      return { kind: 'answered', body, id: body.id, model: body.model };
    },

    async generation(id) {
      for (let attempt = 1; attempt <= options.lookupAttempts; attempt++) {
        if (attempt > 1) await sleep(options.lookupDelayMs * (attempt - 1));
        try {
          const response = await request(`/generation?id=${encodeURIComponent(id)}`, { method: 'GET', headers });
          if (response.status !== 200) continue;
          const body: unknown = await response.json();
          const data = isObject(body) && isObject(body.data) ? body.data : null;
          if (data === null) continue;
          const text = (value: unknown) => (typeof value === 'string' ? value : null);
          return { provider: text(data.provider_name), model: text(data.model), region: text(data.data_region), totalCost: data.total_cost };
        } catch {
          // Retried like a missing record; the call is rejected if the route never shows.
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