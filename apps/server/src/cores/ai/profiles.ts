import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

// Profiles are code (AI-D1): each one fixes the model, the provider endpoint it is pinned to, the
// parameters, the maximum prices and what the answer may report. Changing any of that is a
// controlled change (decision 0006): it ships as a new profile id, never as an edit, because
// ai.profiles keeps the hash each id had and refuses another.
//
// Every number is an integer (the hash is JCS, AUD-D1): prices are whole micro-USD per million
// tokens and the temperature is in thousandths.

/** Maximum prices in whole micro-USD per million tokens; also sent as `provider.max_price`. */
export interface MaxPrice {
  prompt: number;
  completion: number;
}

interface ProfileBase {
  id: string;
  /** The model id sent to OpenRouter. */
  model: string;
  /**
   * `provider.only`: the regional endpoint tag (`amazon-bedrock/eu-west-1`). On eu.openrouter.ai a
   * bare slug would also stay in the EU (in-region routing), but the tag pins one endpoint.
   */
  endpoint: string;
  /** `provider_name` values the generation record may report for this profile. */
  acceptedProviders: readonly string[];
  /** Model ids the response and the generation record may report (OpenRouter may answer with a dated id). */
  acceptedModels: readonly string[];
  maxPrice: MaxPrice;
  /** Per request: past it the attempt's outcome is unknown (AI-D5). */
  timeoutMs: number;
}

export interface EmbeddingProfile extends ProfileBase {
  kind: 'embedding';
  /** Sent as `dimensions`; every vector of the answer must have exactly this length. */
  dimensions: number;
  /** `input_type` per purpose, for models that distinguish them (Cohere); null sends none. */
  inputTypes: { document: string; query: string } | null;
}

export interface CompletionProfile extends ProfileBase {
  kind: 'completion';
  /** Temperature in thousandths (0 = deterministic as far as the provider allows). */
  temperatureMilli: number;
  /** `max_tokens`: the longest answer, and with it the worst case the budget reserves. */
  maxTokens: number;
}

export type Profile = EmbeddingProfile | CompletionProfile;

/**
 * The profiles of this deployment. One embedding and one generation model, chosen by benchmark in
 * E4 (decision 0006); these are the starting candidates. Endpoints, provider names and prices come
 * from openrouter.ai/business/eu and the stage E2 verification (2026-12-17) and are confirmed live by
 * `pnpm ai:smoke` before the first real use.
 */
export const PROFILES = {
  'embedding-titan-v2-1024': {
    id: 'embedding-titan-v2-1024',
    kind: 'embedding',
    model: 'amazon/titan-embed-text-v2',
    endpoint: 'amazon-bedrock/eu-west-1',
    acceptedProviders: ['Amazon Bedrock'],
    acceptedModels: ['amazon/titan-embed-text-v2'],
    // List price $0.02 per million tokens; the cap leaves room for the EU endpoint's surcharge.
    maxPrice: { prompt: 100_000, completion: 0 },
    timeoutMs: 60_000,
    dimensions: 1024,
    inputTypes: null,
  },
  'completion-sonnet-5-5': {
    id: 'completion-sonnet-5-5',
    kind: 'completion',
    model: 'anthropic/claude-sonnet-5.5',
    // The EU endpoint listed for this model on openrouter.ai/anthropic/claude-sonnet-5.5 (2026-12-17).
    endpoint: 'amazon-bedrock/eu-west-1',
    acceptedProviders: ['Amazon Bedrock'],
    acceptedModels: ['anthropic/claude-sonnet-5.5'],
    // EU prices on 2026-12-17: $2.20 input and $11.00 output per million tokens.
    maxPrice: { prompt: 2_200_000, completion: 11_000_000 },
    timeoutMs: 180_000,
    temperatureMilli: 0,
    maxTokens: 8_192,
  },
} as const satisfies Record<string, Profile>;

export type ProfileId = keyof typeof PROFILES;
export type EmbeddingProfileId = { [K in ProfileId]: (typeof PROFILES)[K]['kind'] extends 'embedding' ? K : never }[ProfileId];
export type CompletionProfileId = { [K in ProfileId]: (typeof PROFILES)[K]['kind'] extends 'completion' ? K : never }[ProfileId];

/** SHA-256 of the profile's JCS form: what ai.profiles records for its id. */
export function profileHash(profile: Profile): string {
  return sha256Hex(canonicalJson(profile));
}