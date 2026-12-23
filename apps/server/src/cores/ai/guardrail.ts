import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

/** The Guardrail the deployment's key must be governed by: guardrail.json, versioned with the profiles. */
export interface GuardrailSpec {
  /** The canonical slug, which the API answers with, of each model the profiles send. */
  canonical_slugs: Record<string, string>;
  fields: Record<string, unknown>;
}

export function loadGuardrailSpec(): GuardrailSpec {
  return JSON.parse(readFileSync(new URL('./guardrail.json', import.meta.url), 'utf8')) as GuardrailSpec;
}

/** Arrays the API may return in any order: compared as sets. */
const SETS = new Set(['allowed_data_regions', 'allowed_providers', 'allowed_models']);

function normalized(field: string, value: unknown): unknown {
  return SETS.has(field) && Array.isArray(value) ? [...(value as unknown[])].map(String).sort() : value;
}

/**
 * The names of the Guardrail fields that differ from the spec (never their values, which the
 * caller may print): each spec field must match exactly, and the monthly budget must be set.
 */
export function guardrailDrift(spec: GuardrailSpec, live: Record<string, unknown>): string[] {
  const drift = Object.entries(spec.fields)
    .filter(([field, expected]) => !isDeepStrictEqual(normalized(field, live[field]), normalized(field, expected)))
    .map(([field]) => field);
  const limit = live.limit_usd;
  if (typeof limit !== 'number' || !(limit > 0)) drift.push('limit_usd');
  return drift;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether the key whose hash is `keyHash` (OpenRouter's stable id of a key) is assigned to the
 * Guardrail, reading every page of its key assignments: `page(offset)` returns one page of
 * `GET /guardrails/{id}/assignments/keys`, at most 100 assignments each.
 */
export async function keyAssigned(keyHash: string, page: (offset: number) => Promise<unknown>): Promise<boolean> {
  for (let offset = 0; ; ) {
    const body = await page(offset);
    const data = isObject(body) && Array.isArray(body.data) ? (body.data as unknown[]) : [];
    if (data.some((a) => isObject(a) && a.key_hash === keyHash)) return true;
    offset += data.length;
    const total = isObject(body) && typeof body.total_count === 'number' ? body.total_count : 0;
    if (data.length === 0 || offset >= total) return false;
  }
}
