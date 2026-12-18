import { AiError } from './errors.ts';
import { PROFILES, type Profile, type ProfileId } from './profiles.ts';

// Money in the AI core is whole micro-USD (AI-D4): integers hash and add exactly, and a month of a
// generous budget stays far below 2^53.

/**
 * Tokens added per input item on top of its bytes: special tokens and per-message framing. Every
 * tokenizer OpenRouter's EU providers use (byte-level BPE, SentencePiece) emits at most one token
 * per byte of text, so bytes plus this margin bound the prompt tokens of a request (AI-D4).
 */
export const TOKENS_PER_ITEM = 16;

/**
 * The most a request can cost: every byte of the body sent counted as a prompt token (the body
 * includes the model, the routing and, for completions, the output schema, so it bounds the text),
 * plus `max_tokens` of answer, at the profile's maximum prices, which OpenRouter also enforces as
 * `provider.max_price`. Rounded up.
 */
export function worstCaseMicroUsd(profile: Profile, bodyBytes: number, items: number): number {
  const promptTokens = bodyBytes + items * TOKENS_PER_ITEM;
  const completionTokens = profile.kind === 'completion' ? profile.maxTokens : 0;
  const scaled = promptTokens * profile.maxPrice.prompt + completionTokens * profile.maxPrice.completion;
  if (!Number.isSafeInteger(scaled)) throw new AiError('invalid_request', 'request too large to price');
  return Math.ceil(scaled / 1_000_000);
}

/**
 * The reservation a request of `bodyBytes` with `items` texts or messages would take under a
 * profile (AI-D4), for a check before asking: an evaluation compares it with what is left of the
 * month. The reservation itself still decides.
 */
export function maxReservationMicroUsd(profileId: ProfileId, bodyBytes: number, items: number): number {
  return worstCaseMicroUsd(PROFILES[profileId], bodyBytes, items);
}

/**
 * `usage.cost` (USD, a JSON float) as whole micro-USD, rounded up so the budget never undercounts.
 * The float is first rounded to nano-USD, which removes binary noise such as 0.000123 * 1e6 =
 * 122.99999999999999 without hiding a real fraction of a micro-USD. Null when absent or not a
 * non-negative finite number.
 */
export function microUsdFromUsd(cost: unknown): number | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return null;
  const micro = Math.ceil(Math.round(cost * 1e9) / 1_000);
  return Number.isSafeInteger(micro) ? micro : null;
}

/** USD per million tokens, from whole micro-USD per million tokens: the unit of `provider.max_price`. */
export function usdPerMillion(microUsd: number): number {
  return microUsd / 1_000_000;
}

/** The first instant of the UTC calendar month of `at`, the budget's period (as OpenRouter's guardrail budgets). */
export function monthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}