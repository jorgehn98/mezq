import { describe, expect, it } from 'vitest';
import { guardrailDrift, keyAssigned, loadGuardrailSpec } from './guardrail.ts';
import { PROFILES } from './profiles.ts';

const spec = loadGuardrailSpec();
const live = (): Record<string, unknown> => ({ ...structuredClone(spec.fields), limit_usd: 100, id: 'g-1', name: 'mezq' });

describe('the Guardrail spec (AI-D7)', () => {
  it('allows every profile, so a new profile cannot ship without the Guardrail that admits it', () => {
    const fields = spec.fields as { allowed_models: string[]; allowed_providers: string[] };
    for (const profile of Object.values(PROFILES)) {
      expect(fields.allowed_models).toContain(spec.canonical_slugs[profile.model]);
      expect(fields.allowed_providers).toContain(profile.endpoint.split('/')[0]);
    }
  });

  it('keeps prompts in the EU with zero data retention and no safety retention', () => {
    expect(spec.fields).toMatchObject({
      allowed_data_regions: ['europe'],
      enforce_zdr_anthropic: true,
      enforce_zdr_google: true,
      enforce_zdr_openai: true,
      enforce_zdr_other: true,
      allow_safety_retention_google: false,
      allow_safety_retention_openai: false,
      allow_safety_retention_other: false,
    });
  });
});

describe('guardrailDrift', () => {
  it('accepts a live Guardrail that matches, whatever the order of its lists', () => {
    const matching = live();
    matching.allowed_providers = [...(matching.allowed_providers as string[])].reverse();
    expect(guardrailDrift(spec, matching)).toEqual([]);
  });

  it('accepts the Guardrail as the API answers it: allowed_models by canonical slug (AI-D7)', () => {
    // Written out from the API reference (GET /guardrails/{id}), not from the spec.
    const answered = {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'mezq',
      allowed_data_regions: ['europe'],
      allowed_providers: ['amazon-bedrock', 'azure', 'mistral'],
      allowed_models: ['anthropic/claude-sonnet-5.5-20260928', 'amazon/titan-embed-text-v2-20261026'],
      enforce_zdr_anthropic: true,
      enforce_zdr_google: true,
      enforce_zdr_openai: true,
      enforce_zdr_other: true,
      enforce_zdr_xai: true,
      allow_safety_retention_google: false,
      allow_safety_retention_openai: false,
      allow_safety_retention_other: false,
      allow_provisional_providers: false,
      reset_interval: 'monthly',
      limit_usd: 100,
    };
    expect(guardrailDrift(spec, answered)).toEqual([]);
    expect(guardrailDrift(spec, { ...answered, allowed_models: [...answered.allowed_models, 'openai/gpt-6.2-sol-20260901'] })).toEqual(['allowed_models']);
  });

  it('names every field that differs and a missing monthly limit, never their values', () => {
    const drifted: Record<string, unknown> = { ...live(), allowed_data_regions: ['europe', 'global'], allow_safety_retention_other: true, limit_usd: null };
    delete drifted.enforce_zdr_xai;
    expect(guardrailDrift(spec, drifted)).toEqual(['allowed_data_regions', 'enforce_zdr_xai', 'allow_safety_retention_other', 'limit_usd']);
  });
});
describe('keyAssigned', () => {
  const hash = (n: number) => n.toString(16).padStart(64, '0');
  // 230 assignments in pages of at most 100, the deployment key the last one.
  const pages = (offset: number) => {
    const data = Array.from({ length: Math.min(100, 230 - offset) }, (_, i) => ({ id: `a-${offset + i}`, key_hash: hash(offset + i + 1) }));
    return Promise.resolve({ data, total_count: 230 });
  };

  it('finds the key by its hash on any page', async () => {
    expect(await keyAssigned(hash(230), pages)).toBe(true);
  });

  it('answers no once every page has been read', async () => {
    const asked: number[] = [];
    expect(await keyAssigned(hash(999), (offset) => (asked.push(offset), pages(offset)))).toBe(false);
    expect(asked).toEqual([0, 100, 200]);
  });
});
