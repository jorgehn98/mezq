import { describe, expect, it } from 'vitest';
import { guardrailDrift, loadGuardrailSpec } from './guardrail.ts';
import { PROFILES } from './profiles.ts';

const spec = loadGuardrailSpec();
const live = (): Record<string, unknown> => ({ ...structuredClone(spec.fields), limit_usd: 100, id: 'g-1', name: 'mezq' });

describe('the Guardrail spec (AI-D7)', () => {
  it('allows every profile, so a new profile cannot ship without the Guardrail that admits it', () => {
    const fields = spec.fields as { allowed_models: string[]; allowed_providers: string[] };
    for (const profile of Object.values(PROFILES)) {
      expect(fields.allowed_models).toContain(profile.model);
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

  it('names every field that differs and a missing monthly limit, never their values', () => {
    const drifted: Record<string, unknown> = { ...live(), allowed_data_regions: ['europe', 'global'], allow_safety_retention_other: true, limit_usd: null };
    delete drifted.enforce_zdr_xai;
    expect(guardrailDrift(spec, drifted)).toEqual(['allowed_data_regions', 'enforce_zdr_xai', 'allow_safety_retention_other', 'limit_usd']);
  });
});