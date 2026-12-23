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

// Metadata OpenRouter returns is external input (AI-D2). An answer id goes into a URL only in the
// documented format: `gen-…` (the pattern GET /generation declares, at most 128 characters) or the
// `embd-…` of the embeddings example. Provider, model and region are compared as received but stored
// in clear only when the profile accepts them (`known`): anything else could be any text at all.
const GENERATION_ID = /^(gen|embd)-[0-9A-Za-z-]{1,123}$/;
export const UNKNOWN = 'unknown';

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** `value` when it is one of `accepted`, `unknown` otherwise, null when absent: what a row may hold. */
export function known(value: string | null, accepted: readonly string[]): string | null {
  if (value === null) return null;
  return accepted.includes(value) ? value : UNKNOWN;
}

/**
 * What became of one attempt, as far as the client can tell (AI-D5):
 * - `not_sent`: it never reached OpenRouter (the connection did not open, DNS) or OpenRouter turned it away
 *   with 429 before routing it; nothing ran and nothing was charged.
 * - `refused`: OpenRouter answered with another 4xx, or with 503 (no provider meets the routing
 *   requirements): it reached no provider.
 * - `unknown`: it was sent and no usable answer came back (timeout, 408, 5xx, a body that is not JSON
 *   or carries an error): it may have run and been charged.
 * - `answered`: a 200 with a JSON body that names its generation (`unknown` when not in OpenRouter's
 *   format) and model.
 */
export type Outcome =
  | { kind: 'not_sent'; code: 'rate_limited' | 'connect_failed' }
  | { kind: 'refused'; code: string }
  | { kind: 'unknown'; code: 'timeout' | 'request_timeout' | 'network' | 'server_error' | 'invalid_response' }
  | { kind: 'answered'; body: Record<string, unknown>; id: string; model: string };

// Errors undici raises before any byte of the request is written.
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const failedConnecting = (error: unknown) => (error as { syscall?: unknown } | null)?.syscall === 'connect';

/**
 * Whether the connection never opened, so nothing of the request left: undici's codes above, or an
 * error of the connect syscall. A host with several addresses fails with an AggregateError of one
 * error per address and a code of its own (ETIMEDOUT), which alone could also be an open
 * connection's: every one of its errors must be the connect's.
 */
function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  // Asked first: its own code says nothing of the errors inside.
  if (cause instanceof AggregateError) return cause.errors.length > 0 && cause.errors.every(failedConnecting);
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return (typeof code === 'string' && CONNECT_ERRORS.has(code)) || failedConnecting(cause);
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
  /** POSTs `payload` (already serialized: its bytes are what ai.calls hashes); `signal` cuts it like its timeout. */
  send(operation: Operation, payload: string, timeoutMs: number, signal?: AbortSignal): Promise<Outcome>;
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

  function request(path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const deadline = AbortSignal.timeout(timeoutMs);
    // A redirect would carry the request, and the key, to another URL: refuse it.
    return options.fetch(`${OPENROUTER_BASE_URL}${path}`, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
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
    return { provider: text(data.provider_name), model: text(data.model), region: text(data.data_region), totalCost: data.total_cost };
  }

  return {
    async send(operation, payload, timeoutMs, signal) {
      let response: Response;
      try {
        response = await request(PATHS[operation], { method: 'POST', headers, body: payload }, timeoutMs, signal);
      } catch (error) {
        if (isTimeout(error)) return { kind: 'unknown', code: 'timeout' };
        return neverConnected(error) ? { kind: 'not_sent', code: 'connect_failed' } : { kind: 'unknown', code: 'network' };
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
      return { kind: 'answered', body, id: GENERATION_ID.test(body.id) ? body.id : UNKNOWN, model: body.model };
    },

    async generation(id, operation) {
      // An id that is not in OpenRouter's format never goes into a URL.
      if (id === UNKNOWN) return null;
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