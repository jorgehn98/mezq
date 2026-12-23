import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { now } from '../../kernel/clock.ts';
import { schemaDb } from '../../kernel/db.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { reserve, settle, type Settlement } from './calls.ts';
import { microUsdFromUsd, worstCaseMicroUsd } from './cost.ts';
import { AiError } from './errors.ts';
import { known, openRouterClient, routeProblem, routing, type Fetch, type Operation } from './openrouter.ts';
import { PROFILES, profileHash, type CompletionProfile, type CompletionProfileId, type EmbeddingProfileId, type Profile } from './profiles.ts';
import type { Restorer } from './pseudonymize.ts';

/** Most texts per embeddings request. */
export const MAX_EMBED_BATCH = 64;

/**
 * The gateway's retry and route-lookup settings unless AiOptions says otherwise. Evaluations derive
 * from them how long a generation can stay in flight (EVL-D8: ATTEMPT_IN_FLIGHT_MS, RECONCILE_AFTER_MS).
 */
export const GATEWAY_DEFAULTS = { attempts: 3, retryDelayMs: 1_000, lookupAttempts: 5, lookupDelayMs: 500, lookupTimeoutMs: 10_000 } as const;

export interface AiOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  /** OpenRouter key of the deployment, governed by the Guardrail of guardrail.json (AI-D7). */
  apiKey: string;
  /** Carries every request; the URL is always OPENROUTER_BASE_URL. Tests pass the fake's. */
  fetch?: Fetch;
  /** Per request, instead of the profile's timeout; past it the attempt's outcome is unknown. */
  timeoutMs?: number;
  /** Attempts per call, the first included, 1 to 10 (AI-D5). Default 3. */
  attempts?: number;
  /** Wait before the second attempt, doubled for each next one. Default 1 s. */
  retryDelayMs?: number;
  /** Tries of the generation lookup that verifies the route, the wait between them and each try's timeout. Default 5, 500 ms and 10 s. */
  lookupAttempts?: number;
  lookupDelayMs?: number;
  lookupTimeoutMs?: number;
}

export interface EmbedRequest {
  /** The organization the text belongs to, or null for the platform (the regulatory corpus). */
  organizationId: string | null;
  profile: EmbeddingProfileId;
  /** Chunks being indexed or a search query: models with input types embed them differently. */
  purpose: 'document' | 'query';
  texts: readonly string[];
  /** Who asks, as an identifier (`documents.index`). */
  consumer: string;
  /** A job's signal: once aborted no attempt starts, and the one in flight is cut. */
  signal?: AbortSignal;
}

export interface Embedding {
  /** The ai.calls row of the attempt that produced the vectors. */
  callId: string;
  profileId: string;
  profileHash: string;
  /** One per text, in the order of the request. */
  vectors: number[][];
}

export interface Message {
  role: 'system' | 'user';
  content: string;
}

export interface CompleteRequest<T> {
  organizationId: string | null;
  profile: CompletionProfileId;
  consumer: string;
  /** The version of the prompt template, recorded with the call (decision 0006). */
  promptVersion: string;
  messages: readonly Message[];
  /** JSON Schema of the answer, sent as a strict `response_format`. */
  output: { name: string; schema: Record<string, unknown> };
  /**
   * Validates the parsed answer and returns it typed; it throws (or rejects) when the answer does not
   * match. Providers do not all enforce a schema exactly, so the caller always checks. It is awaited
   * before the attempt is settled, so a late rejection never leaves a call `succeeded`. With a
   * `restorer`, what it returns must be built of plain objects, arrays and primitives (a zod parse
   * of JSON is): those are the strings the terms go back into. Any other object (a Date, a Map, a
   * class instance) refuses the answer as `schema_mismatch` rather than leave markers in it unseen.
   */
  parse: (value: unknown) => T | Promise<T>;
  /**
   * Puts the organization's terms back in the answer (EVL-D7): built from the texts sent, which
   * reach this call already protected, so the messages are sent as they are. It applies to the text
   * leaves of the value `parse` returned, after it validated what the model wrote, markers included.
   */
  restorer?: Pick<Restorer, 'reverse'>;
  /**
   * The ai.calls `request_id` of every attempt of this call, so the caller knows which rows are
   * its own (an evaluation's run). A UUID; without it one is generated. A request id already used
   * by another call is refused (unique with the attempt) before anything is sent.
   */
  requestId?: string;
}

export interface Completion<T> {
  callId: string;
  profileId: string;
  profileHash: string;
  value: T;
  /**
   * The same value as the model wrote it, markers included: what to compare with the texts that were
   * sent. Restoring loses the difference between a term and the same name typed by the model (EVL-D5).
   */
  written: T;
}

export interface Ai {
  embed(request: EmbedRequest): Promise<Embedding>;
  complete<T>(request: CompleteRequest<T>): Promise<Completion<T>>;
}

type Interpreted<T> = { ok: true; value: T; outputHash: string } | { ok: false; code: string };

interface CallSpec {
  /** The logical call's request id, or null to generate one. */
  requestId: string | null;
  organizationId: string | null;
  profile: Profile;
  consumer: string;
  promptVersion: string | null;
  items: number;
  operation: Operation;
  body: string;
  /**
   * Whether an attempt whose outcome is unknown is retried (AI-D5): embeddings are idempotent and
   * cheap, so yes; a generation is not repeated blindly.
   */
  retryUnknown: boolean;
  signal?: AbortSignal;
}

const CONSUMER = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const PROMPT_VERSION = /^[a-z0-9][a-z0-9._-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

/**
 * The AI gateway (decision 0006): the only code that talks to OpenRouter. Each call reserves its
 * worst case against the month's budget, sends a request pinned to the profile's route, verifies
 * the route the answer came from and settles the attempt in ai.calls with its cost.
 */
export function createAi(options: AiOptions): Ai {
  const db = schemaDb<AiDB>(options.pool, 'ai');
  const client = openRouterClient({
    apiKey: options.apiKey,
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    lookupAttempts: options.lookupAttempts ?? GATEWAY_DEFAULTS.lookupAttempts,
    lookupDelayMs: options.lookupDelayMs ?? GATEWAY_DEFAULTS.lookupDelayMs,
    lookupTimeoutMs: options.lookupTimeoutMs ?? GATEWAY_DEFAULTS.lookupTimeoutMs,
  });
  const attempts = options.attempts ?? GATEWAY_DEFAULTS.attempts;
  // ai.calls.attempt is 1 to 10: a setting outside that would only fail once a call is under way.
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new AiError('invalid_request', 'attempts is a whole number from 1 to 10');
  const retryDelayMs = options.retryDelayMs ?? GATEWAY_DEFAULTS.retryDelayMs;

  async function run<T>(spec: CallSpec, interpret: (body: Record<string, unknown>) => Promise<Interpreted<T>>) {
    if (!CONSUMER.test(spec.consumer)) throw new AiError('invalid_request', 'consumer is a lowercase dotted identifier');
    const requestId = spec.requestId ?? randomUUID();
    const inputBytes = Buffer.byteLength(spec.body, 'utf8');
    const reservedMicroUsd = worstCaseMicroUsd(spec.profile, inputBytes, spec.items);
    let last: AiError | null = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      spec.signal?.throwIfAborted();
      // An abort during the wait ends the call with the signal's own reason.
      if (attempt > 1) await sleep(retryDelayMs * 2 ** (attempt - 2), undefined, spec.signal ? { signal: spec.signal } : undefined).catch(() => spec.signal?.throwIfAborted());
      const callId = randomUUID();
      // Throws budget_exhausted before anything leaves.
      await reserve(db, {
        id: callId,
        requestId,
        attempt,
        organizationId: spec.organizationId,
        profile: spec.profile,
        consumer: spec.consumer,
        promptVersion: spec.promptVersion,
        inputHash: sha256Hex(spec.body),
        inputItems: spec.items,
        inputBytes,
        reservedMicroUsd,
        createdAt: now(),
      });
      const started = performance.now();
      const outcome = await client.send(spec.operation, spec.body, options.timeoutMs ?? spec.profile.timeoutMs, spec.signal);
      // Settles the attempt's row, exactly one; when that fails the outcome is not recorded, which
      // the caller learns with the row's id instead of the result (AI-D3).
      const finish = async (s: Omit<Settlement, 'latencyMs' | 'finishedAt'>) => {
        try {
          await settle(db, spec.organizationId, callId, { ...s, latencyMs: performance.now() - started, finishedAt: now() });
        } catch (error) {
          // The database's error code only: its message can quote values.
          const code = (error as { code?: unknown } | null)?.code;
          const pg = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? ` (pg ${code})` : '';
          throw new AiError('record_failed', `the attempt could not be settled${pg}`, callId);
        }
      };

      if (outcome.kind === 'not_sent') {
        await finish({ status: 'failed', errorCode: outcome.code, costMicroUsd: 0 });
        last = new AiError('unavailable', outcome.code, callId);
        continue;
      }
      if (outcome.kind === 'refused') {
        await finish({ status: 'failed', errorCode: outcome.code, costMicroUsd: 0 });
        throw new AiError('refused', outcome.code, callId);
      }
      if (outcome.kind === 'unknown') {
        // The reservation stays counted: the attempt may have run and been charged.
        await finish({ status: 'outcome_unknown', errorCode: outcome.code, costMicroUsd: null });
        if (!spec.retryUnknown) throw new AiError('outcome_unknown', outcome.code, callId);
        last = new AiError('unavailable', outcome.code, callId);
        continue;
      }

      const generation = await client.generation(outcome.id, spec.operation);
      const usage = isObject(outcome.body.usage) ? outcome.body.usage : {};
      const route = {
        generationId: outcome.id,
        provider: known(generation?.provider ?? null, spec.profile.acceptedProviders),
        model: known(generation?.model ?? outcome.model, spec.profile.acceptedModels),
        dataRegion: known(generation?.region ?? null, ['europe']),
        promptTokens: count(usage.prompt_tokens),
        completionTokens: count(usage.completion_tokens),
        // Charged even when the answer is discarded; without a figure, the worst case.
        costMicroUsd: microUsdFromUsd(usage.cost) ?? microUsdFromUsd(generation?.totalCost) ?? reservedMicroUsd,
      };
      const problem = routeProblem(spec.profile, outcome.model, generation);
      if (problem !== null) {
        await finish({ status: 'rejected_route', errorCode: problem, ...route });
        throw new AiError('rejected_route', problem, callId);
      }
      const result = await interpret(outcome.body);
      if (!result.ok) {
        await finish({ status: 'failed', errorCode: result.code, ...route });
        throw new AiError('invalid_output', result.code, callId);
      }
      await finish({ status: 'succeeded', errorCode: null, outputHash: result.outputHash, ...route });
      return { callId, value: result.value };
    }
    // An attempt cut by the signal ends the call with the signal's reason, not as unavailable.
    spec.signal?.throwIfAborted();
    throw last as AiError;
  }

  return {
    async embed(request) {
      const profile = PROFILES[request.profile];
      const { texts } = request;
      if (texts.length === 0 || texts.length > MAX_EMBED_BATCH || texts.some((t) => typeof t !== 'string' || t.trim() === '')) {
        throw new AiError('invalid_request', `between 1 and ${MAX_EMBED_BATCH} non-blank texts`);
      }
      const body = JSON.stringify({
        model: profile.model,
        input: texts,
        dimensions: profile.dimensions,
        ...(profile.inputTypes === null ? {} : { input_type: (profile.inputTypes as Record<string, string>)[request.purpose] }),
        provider: routing(profile),
      });
      const { callId, value } = await run(
        { requestId: null, organizationId: request.organizationId, profile, consumer: request.consumer, promptVersion: null, items: texts.length, operation: 'embeddings', body, retryUnknown: true, signal: request.signal },
        (answer) => Promise.resolve(vectorsOf(answer, texts.length, profile.dimensions)),
      );
      return { callId, profileId: profile.id, profileHash: profileHash(profile), vectors: value };
    },

    async complete<T>(request: CompleteRequest<T>) {
      const profile: CompletionProfile = PROFILES[request.profile];
      if (!PROMPT_VERSION.test(request.promptVersion)) throw new AiError('invalid_request', 'promptVersion is a lowercase version identifier');
      if (request.messages.length === 0) throw new AiError('invalid_request', 'at least one message');
      if (request.requestId !== undefined && !UUID.test(request.requestId)) throw new AiError('invalid_request', 'requestId is a lowercase UUID');
      const body = JSON.stringify({
        model: profile.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        ...(profile.temperatureMilli === undefined ? {} : { temperature: profile.temperatureMilli / 1000 }),
        ...(profile.reasoningEffort === undefined ? {} : { reasoning: { effort: profile.reasoningEffort } }),
        max_tokens: profile.maxTokens,
        response_format: { type: 'json_schema', json_schema: { name: request.output.name, strict: true, schema: request.output.schema } },
        provider: routing(profile),
      });
      const { callId, value: answer } = await run(
        {
          requestId: request.requestId ?? null,
          organizationId: request.organizationId,
          profile,
          consumer: request.consumer,
          promptVersion: request.promptVersion,
          items: request.messages.length,
          operation: 'completions',
          body,
          retryUnknown: false,
        },
        (body) => outputOf(body, request.parse, request.restorer),
      );
      return { callId, profileId: profile.id, profileHash: profileHash(profile), ...answer };
    },
  };
}

/** The vectors of an embeddings answer, in request order, each exactly `dimensions` long. */
function vectorsOf(answer: Record<string, unknown>, expected: number, dimensions: number): Interpreted<number[][]> {
  const data = answer.data;
  if (!Array.isArray(data) || data.length !== expected) return { ok: false, code: 'invalid_vectors' };
  const vectors: (number[] | undefined)[] = new Array<number[] | undefined>(expected).fill(undefined);
  for (const item of data) {
    if (!isObject(item) || !Number.isInteger(item.index)) return { ok: false, code: 'invalid_vectors' };
    const index = item.index as number;
    const embedding = item.embedding;
    if (index < 0 || index >= expected || vectors[index] !== undefined) return { ok: false, code: 'invalid_vectors' };
    if (!Array.isArray(embedding) || embedding.length !== dimensions || !embedding.every((x) => typeof x === 'number' && Number.isFinite(x))) {
      return { ok: false, code: 'invalid_vectors' };
    }
    vectors[index] = embedding as number[];
  }
  const complete = vectors as number[][];
  return { ok: true, value: complete, outputHash: sha256Hex(JSON.stringify(complete)) };
}

/**
 * Every string of a validated JSON value through `reverse`: object values and array items, never keys.
 * Numbers, booleans and null stay as they are; any object that is not plain throws (see `parse`).
 */
function restoreLeaves(value: unknown, reverse: (text: string) => string): unknown {
  if (typeof value === 'string') return reverse(value);
  if (Array.isArray(value)) return value.map((item) => restoreLeaves(item, reverse));
  if (isObject(value)) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('only plain objects and arrays are restored');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreLeaves(item, reverse)]));
  }
  return value;
}

/**
 * The parsed, validated and restored answer of a completion; anything short of a finished JSON
 * answer is refused. The order matters (EVL-D7): the schema is checked on what the model wrote,
 * markers included, and the terms go back into the parsed strings, so a term with `"` or `\` never
 * breaks the JSON. The output hash is the raw answer's.
 */
async function outputOf<T>(answer: Record<string, unknown>, parse: (value: unknown) => T | Promise<T>, restorer?: Pick<Restorer, 'reverse'>): Promise<Interpreted<{ value: T; written: T }>> {
  const choice: unknown = Array.isArray(answer.choices) ? answer.choices[0] : undefined;
  if (!isObject(choice) || !isObject(choice.message) || typeof choice.message.content !== 'string') return { ok: false, code: 'invalid_output' };
  // `length` means max_tokens cut the answer: never parse a partial one.
  if (choice.finish_reason !== 'stop') return { ok: false, code: 'truncated_output' };
  const raw = choice.message.content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
  try {
    // Awaited here, so a validator's rejection is caught like a throw; its message, which may quote
    // the answer, is dropped.
    const written = await parse(parsed);
    const value = (restorer ? restoreLeaves(written, (text) => restorer.reverse(text)) : written) as T;
    return { ok: true, value: { value, written }, outputHash: sha256Hex(raw) };
  } catch {
    return { ok: false, code: 'schema_mismatch' };
  }
}